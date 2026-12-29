import "dotenv/config";

import OpenAI, { toFile } from "openai";
import { MsEdgeTTS, OUTPUT_FORMAT } from "msedge-tts";

import {
  Client,
  Events,
  GatewayIntentBits
} from "discord.js";

import {
  joinVoiceChannel,
  getVoiceConnection,
  entersState,
  VoiceConnectionStatus,
  EndBehaviorType,
  createAudioPlayer,
  createAudioResource,
  AudioPlayerStatus,
  NoSubscriberBehavior,
  StreamType
} from "@discordjs/voice";

import prism from "prism-media";

import { writeFile, mkdir, readFile, rm } from "node:fs/promises";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

const PREFIX = "!";
const TEMP_DIR = "./tmp";
const STT_PROVIDER = (process.env.STT_PROVIDER || "groq").toLowerCase(); // "groq" | "local"
const GROQ_STT_MODEL = process.env.GROQ_STT_MODEL || "whisper-large-v3-turbo";
const GROQ_LLM_MODEL = process.env.GROQ_MODEL || "llama-3.3-70b-versatile";
const TTS_VOICE = process.env.TTS_VOICE || "id-ID-GadisNeural";

const SILENCE_DURATION_MS = 700;
const ACTIVE_LISTEN_WINDOW_MS = 15000;
const MIN_PCM_BYTES = 64000; // ~0,33 detik pada 48 kHz stereo 16-bit
const MIN_RMS = Number(process.env.MIN_RMS || 250);
const MAX_QUEUE_SIZE = 2;
const MAX_JOB_AGE_MS = 5000;

// Variasi ejaan nama "Kaela" yang umum muncul di hasil transkripsi Whisper
const WAKE_WORD_REGEX = /\b(kaela+h?|kaella+h?|kaila+h?|kailla+h?|kayla+h?|keila+h?|keyla+h?|kela|kyla+h?|caila+h?|cayla+h?|kae\s+la+h?|kai\s+la+h?|kay\s+la+h?|kaya\s*lah)\b/i;
const GREETING_ONLY_REGEX = /^((halo|hai|hei|hey|eh|oi|woi|permisi|tes|test|ya|iya|kak|mbak|dek)[\s,.:;!?-]*)*$/i;

const groq = new OpenAI({
  apiKey: process.env.GROQ_API_KEY,
  baseURL: "https://api.groq.com/openai/v1"
});

const conversations = new Map();
const voiceSessions = new Map();

const execFileAsync = promisify(execFile);

function sanitizeForSpeech(text) {
  return text
    .replace(/https?:\/\/\S+/g, "")
    .replace(/[*_`#~>]/g, "")
    .replace(/\p{Extended_Pictographic}/gu, "")
    .replace(/\r?\n+/g, ". ")
    .replace(/\s+/g, " ")
    .trim();
}

// Konversi cepat PCM Discord (48 kHz stereo 16-bit) -> WAV (16 kHz mono 16-bit) langsung di JS + hitung volume RMS
function pcm48kStereoToWav16kMono(pcmBuffer) {
  const bytesPerGroup = 12; // 3 frame stereo (48 kHz / 3 = 16 kHz)
  const outputSamples = Math.floor(pcmBuffer.length / bytesPerGroup);
  const dataLength = outputSamples * 2;
  const wavBuffer = Buffer.allocUnsafe(44 + dataLength);

  // Header WAV standar (44 byte)
  wavBuffer.write("RIFF", 0);
  wavBuffer.writeUInt32LE(36 + dataLength, 4);
  wavBuffer.write("WAVE", 8);
  wavBuffer.write("fmt ", 12);
  wavBuffer.writeUInt32LE(16, 16); // PCM chunk size
  wavBuffer.writeUInt16LE(1, 20); // PCM format
  wavBuffer.writeUInt16LE(1, 22); // Mono
  wavBuffer.writeUInt32LE(16000, 24); // Sample rate 16 kHz
  wavBuffer.writeUInt32LE(32000, 28); // Byte rate (16000 * 1 * 2)
  wavBuffer.writeUInt16LE(2, 32); // Block align
  wavBuffer.writeUInt16LE(16, 34); // Bits per sample
  wavBuffer.write("data", 36);
  wavBuffer.writeUInt32LE(dataLength, 40);

  let sumSquares = 0;

  for (let i = 0; i < outputSamples; i++) {
    const offset = i * bytesPerGroup;
    const avg = Math.round(
      (pcmBuffer.readInt16LE(offset) +
        pcmBuffer.readInt16LE(offset + 2) +
        pcmBuffer.readInt16LE(offset + 4) +
        pcmBuffer.readInt16LE(offset + 6) +
        pcmBuffer.readInt16LE(offset + 8) +
        pcmBuffer.readInt16LE(offset + 10)) / 6
    );

    const clamped = Math.max(-32768, Math.min(32767, avg));
    wavBuffer.writeInt16LE(clamped, 44 + i * 2);
    sumSquares += clamped * clamped;
  }

  const rms = outputSamples > 0 ? Math.sqrt(sumSquares / outputSamples) : 0;

  return { wavBuffer, rms };
}

function parseVoiceCommand(rawTranscript, userId, guildState) {
  // Hapus tag artefak Whisper seperti [BLANK_AUDIO] atau (musik)
  const cleaned = rawTranscript
    .replace(/\[.*?\]|\(.*?\)/g, "")
    .trim();

  if (!cleaned) {
    return { triggered: false };
  }

  const hasWakeWord = WAKE_WORD_REGEX.test(cleaned);
  const expiresAt = guildState.pendingWakeUsers.get(userId) || 0;
  const isWaitingFollowUp = Date.now() < expiresAt;

  if (hasWakeWord) {
    const withoutWakeWord = cleaned
      .replace(new RegExp(WAKE_WORD_REGEX.source, "ig"), "")
      .replace(/\s+([,.:;!?])/g, "$1")
      .replace(/^[\s,.:;!?-]+/, "")
      .replace(/\s+/g, " ")
      .trim();

    // Jika hanya memanggil "Kaela" / "Halo Kaela" tanpa pertanyaan
    if (!withoutWakeWord || GREETING_ONLY_REGEX.test(withoutWakeWord)) {
      guildState.pendingWakeUsers.set(
        userId,
        Date.now() + ACTIVE_LISTEN_WINDOW_MS
      );
      return { triggered: true, wakeOnly: true, prompt: "" };
    }

    // Jika langsung menyebut nama "Kaela" beserta pertanyaannya
    guildState.pendingWakeUsers.delete(userId);
    return { triggered: true, wakeOnly: false, prompt: withoutWakeWord };
  }

  // Jika pengguna baru saja memanggil "Kaela", tangkap kalimat berikutnya
  if (isWaitingFollowUp) {
    guildState.pendingWakeUsers.delete(userId);
    return { triggered: true, wakeOnly: false, prompt: cleaned };
  }

  return { triggered: false };
}

async function askKaela(userId, transcript) {
  if (!conversations.has(userId)) {
    conversations.set(userId, [
      {
        role: "system",
        content: `Kamu adalah Kaela, asisten suara AI dan teman bicara Hiro di voice channel Discord.
Kamu mendengar ucapan pengguna secara langsung dan selalu menjawab melalui suara.
Berbicaralah dalam bahasa Indonesia secara alami, hangat, santai, dan bersahabat.
Jawab dengan ringkas dan jelas (usahakan 1 sampai 3 kalimat) agar enak didengar saat diucapkan.
Jangan gunakan emoji, simbol markdown (seperti bintang, pagar, atau daftar poin), maupun tautan.
Pahami maksud lawan bicara berdasarkan konteks percakapan.
Jika transkripsi kurang jelas, gunakan konteks untuk memahami kemungkinan maksudnya tanpa mengarang fakta.`
      }
    ]);
  }

  const history = conversations.get(userId);

  history.push({
    role: "user",
    content: transcript
  });

  const completion = await groq.chat.completions.create({
    model: GROQ_LLM_MODEL,
    messages: history,
    max_completion_tokens: 200,
    temperature: 0.7
  });

  const reply = completion.choices[0].message.content?.trim() || "";

  history.push({
    role: "assistant",
    content: reply
  });

  // Simpan maksimal 12 pesan percakapan selain instruksi sistem
  if (history.length > 13) {
    history.splice(1, history.length - 13);
  }

  return reply;
}

// Streaming Edge TTS -> pipe ffmpeg -> langsung ke Discord AudioPlayer (tanpa simpan file)
async function speakInVoice(guildState, text) {
  const speechText = sanitizeForSpeech(text);
  if (!speechText) return;

  const t0 = Date.now();
  const tts = new MsEdgeTTS();

  await tts.setMetadata(
    TTS_VOICE,
    OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3
  );

  const ffmpeg = spawn(
    "ffmpeg",
    [
      "-loglevel", "error",
      "-f", "mp3",
      "-i", "pipe:0",
      "-f", "s16le",
      "-ar", "48000",
      "-ac", "2",
      "pipe:1"
    ],
    { stdio: ["pipe", "pipe", "pipe"] }
  );

  let ffmpegStderr = "";
  ffmpeg.stderr.on("data", (chunk) => {
    ffmpegStderr += chunk.toString();
  });

  ffmpeg.stdin.on("error", () => {
    // Abaikan EPIPE jika stream dihentikan lebih awal
  });

  const { audioStream } = tts.toStream(speechText);
  audioStream.pipe(ffmpeg.stdin);

  const resource = createAudioResource(ffmpeg.stdout, {
    inputType: StreamType.Raw
  });

  const { player } = guildState;

  try {
    await new Promise((resolve, reject) => {
      let settled = false;
      let startedPlaying = false;

      const finish = () => {
        if (!settled) {
          settled = true;
          cleanup();
          resolve();
        }
      };

      const fail = (error) => {
        if (!settled) {
          settled = true;
          cleanup();
          reject(error);
        }
      };

      const onStateChange = (oldState, newState) => {
        if (newState.status === AudioPlayerStatus.Playing && !startedPlaying) {
          startedPlaying = true;
          console.log(`[PLAYER] Mulai berbicara (${Date.now() - t0}ms sejak TTS dimulai).`);
        }

        if (
          oldState.status !== AudioPlayerStatus.Idle &&
          newState.status === AudioPlayerStatus.Idle
        ) {
          console.log("[PLAYER] Selesai berbicara.");
          finish();
        }
      };

      const onPlayerError = (error) => fail(error);
      const onTtsError = (error) => fail(error);
      const onFfmpegError = (error) => fail(error);
      const onFfmpegClose = (code) => {
        if (code !== 0 && !startedPlaying) {
          fail(new Error(`ffmpeg keluar dengan kode ${code}: ${ffmpegStderr.trim()}`));
        }
      };

      const cleanup = () => {
        player.off("stateChange", onStateChange);
        player.off("error", onPlayerError);
        audioStream.off("error", onTtsError);
        ffmpeg.off("error", onFfmpegError);
        ffmpeg.off("close", onFfmpegClose);
      };

      player.on("stateChange", onStateChange);
      player.once("error", onPlayerError);
      audioStream.once("error", onTtsError);
      ffmpeg.once("error", onFfmpegError);
      ffmpeg.once("close", onFfmpegClose);

      player.play(resource);
    });
  } finally {
    if (typeof tts.close === "function") {
      tts.close();
    }

    if (!ffmpeg.killed && ffmpeg.exitCode === null) {
      ffmpeg.kill("SIGKILL");
    }
  }
}

async function transcribeWithGroq(wavBuffer) {
  const response = await groq.audio.transcriptions.create({
    file: await toFile(wavBuffer, "audio.wav", { type: "audio/wav" }),
    model: GROQ_STT_MODEL,
    language: "id",
    prompt: "Halo Kaela, Hiro.",
    response_format: "json",
    temperature: 0
  });

  if (typeof response === "string") {
    return response.trim();
  }

  return (response.text || "").trim();
}

async function transcribeWithLocalWhisper(wavBuffer, userId) {
  await mkdir(TEMP_DIR, { recursive: true });

  const fileId = `${userId}-${Date.now()}`;
  const wavPath = `${TEMP_DIR}/${fileId}.wav`;
  const outputBase = `${TEMP_DIR}/${fileId}`;

  try {
    await writeFile(wavPath, wavBuffer);

    await execFileAsync(
      "./whisper.cpp/build/bin/whisper-cli",
      [
        "-m", "./whisper.cpp/models/ggml-base.bin",
        "-f", wavPath,
        "-l", "id",
        "--prompt", "Halo Kaela, Hiro.",
        "-otxt",
        "-of", outputBase
      ],
      { maxBuffer: 10 * 1024 * 1024 }
    );

    return (await readFile(`${outputBase}.txt`, "utf8")).trim();
  } finally {
    await rm(wavPath, { force: true });
    await rm(`${outputBase}.txt`, { force: true });
  }
}

async function transcribePcm(pcmBuffer, userId, guildState) {
  const tStart = Date.now();

  try {
    const { wavBuffer, rms } = pcm48kStereoToWav16kMono(pcmBuffer);

    if (rms < MIN_RMS) {
      return; // Suara terlalu pelan / noise mic, abaikan sebelum panggil STT
    }

    const transcript =
      STT_PROVIDER === "local"
        ? await transcribeWithLocalWhisper(wavBuffer, userId)
        : await transcribeWithGroq(wavBuffer);

    const sttMs = Date.now() - tStart;

    if (!transcript) {
      return;
    }

    // Jika saat STT selesai Kaela sedang berbicara, lewati
    if (guildState.isSpeaking) {
      return;
    }

    const parsed = parseVoiceCommand(transcript, userId, guildState);

    if (!parsed.triggered) {
      return; // Obrolan biasa tanpa "Kaela", diabaikan tanpa memenuhi log
    }

    console.log(`[WHISPER ${sttMs}ms] (${userId}): ${transcript}`);

    guildState.isSpeaking = true;
    guildState.sttQueue.length = 0; // Kosongkan antrean lama saat Kaela mulai menjawab

    try {
      if (parsed.wakeOnly) {
        const ackText = "Iya, ada apa?";
        console.log(`[KAELA] ${ackText}`);
        await speakInVoice(guildState, ackText);
        return;
      }

      const tAi = Date.now();
      const reply = await askKaela(userId, parsed.prompt);
      const aiMs = Date.now() - tAi;

      if (!reply) return;

      console.log(`[KAELA AI ${aiMs}ms] ${reply}`);
      await speakInVoice(guildState, reply);
      console.log(`[TIMING] Total respons selesai: ${Date.now() - tStart}ms`);
    } catch (error) {
      console.error("[KAELA AI/TTS] Kesalahan:", error);

      try {
        await speakInVoice(
          guildState,
          "Maaf, Kaela sedang mengalami gangguan sebentar."
        );
      } catch (ttsFallbackError) {
        console.error("[TTS FALLBACK] Kesalahan:", ttsFallbackError);
      }
    } finally {
      guildState.isSpeaking = false;
    }
  } catch (error) {
    console.error(`[STT:${STT_PROVIDER}] Kesalahan:`, error);
  }
}

async function processSttQueue(guildState) {
  if (guildState.isProcessingQueue) return;
  guildState.isProcessingQueue = true;

  try {
    while (guildState.sttQueue.length > 0) {
      const job = guildState.sttQueue.shift();

      if (guildState.isSpeaking) {
        continue;
      }

      // Lewati rekaman yang sudah terlalu lama di antrean agar respons tetap real-time
      if (Date.now() - job.createdAt > MAX_JOB_AGE_MS) {
        continue;
      }

      await transcribePcm(job.pcmBuffer, job.userId, guildState);
    }
  } finally {
    guildState.isProcessingQueue = false;
  }
}

function cleanupGuildSession(guildId) {
  const session = voiceSessions.get(guildId);
  if (!session) return;

  session.sttQueue.length = 0;

  try {
    session.player.stop(true);
  } catch (error) {
    console.error("[PLAYER] Gagal menghentikan player:", error);
  }

  voiceSessions.delete(guildId);
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent
  ]
});

client.once(Events.ClientReady, (bot) => {
  console.log("--------------------------------");
  console.log(`Kaela online: ${bot.user.tag}`);
  console.log("Prefix Command: !");
  console.log(`STT: ${STT_PROVIDER === "local" ? "whisper.cpp (lokal)" : `Groq (${GROQ_STT_MODEL})`}`);
  console.log(`LLM: Groq (${GROQ_LLM_MODEL})`);
  console.log(`TTS: Edge TTS Streaming (${TTS_VOICE})`);
  console.log("Mode: Voice Wake Word ('Kaela') + Jawaban Suara");
  console.log("--------------------------------");
});

client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot) return;
  if (!message.content.startsWith(PREFIX)) return;

  const args = message.content.slice(PREFIX.length).trim().split(/\s+/);
  const command = args.shift()?.toLowerCase();

  try {
    if (command === "ping") {
      await message.reply("Halo Hiro! Kaela sudah online. ❤️");
    }

    else if (command === "join") {
      const channel = message.member?.voice?.channel;

      if (!channel) {
        return message.reply(
          "Hiro harus masuk voice channel dahulu!"
        );
      }

      const existingConnection = getVoiceConnection(
        message.guild.id
      );

      if (existingConnection) {
        return message.reply(
          "Kaela sudah berada di voice channel! ❤️"
        );
      }

      const connection = joinVoiceChannel({
        channelId: channel.id,
        guildId: channel.guild.id,
        adapterCreator: channel.guild.voiceAdapterCreator,
        selfDeaf: false,
        selfMute: false
      });

      const player = createAudioPlayer({
        behaviors: {
          noSubscriber: NoSubscriberBehavior.Pause
        }
      });

      connection.subscribe(player);

      const guildState = {
        connection,
        player,
        isSpeaking: false,
        isProcessingQueue: false,
        sttQueue: [],
        activeRecordings: new Set(),
        pendingWakeUsers: new Map()
      };

      voiceSessions.set(message.guild.id, guildState);

      connection.on(VoiceConnectionStatus.Destroyed, () => {
        cleanupGuildSession(message.guild.id);
      });

      try {
        await entersState(
          connection,
          VoiceConnectionStatus.Ready,
          20000
        );

        connection.receiver.speaking.on("start", (userId) => {
          // Abaikan diri sendiri dan bot lain
          if (userId === client.user?.id) return;
          const member = message.guild.members.cache.get(userId);
          if (member?.user?.bot) return;

          // Jangan rekam saat Kaela sedang berbicara atau user ini sudah direkam
          if (guildState.isSpeaking) return;
          if (guildState.activeRecordings.has(userId)) return;

          guildState.activeRecordings.add(userId);

          const audioStream = connection.receiver.subscribe(userId, {
            end: {
              behavior: EndBehaviorType.AfterSilence,
              duration: SILENCE_DURATION_MS
            }
          });

          const decoder = new prism.opus.Decoder({
            rate: 48000,
            channels: 2,
            frameSize: 960
          });

          const pcmChunks = [];

          audioStream.on("error", (error) => {
            console.warn(`[AUDIO STREAM] Kesalahan (${error.message}), dilewati.`);
            guildState.activeRecordings.delete(userId);
          });

          audioStream.pipe(decoder);

          decoder.on("data", (chunk) => {
            pcmChunks.push(chunk);
          });

          decoder.on("error", (error) => {
            console.warn(`[DECODER] Paket audio tidak valid (${error.message}), dilewati.`);
            guildState.activeRecordings.delete(userId);
            audioStream.destroy();
          });

          decoder.once("end", () => {
            guildState.activeRecordings.delete(userId);

            if (guildState.isSpeaking) return;

            const pcmBuffer = Buffer.concat(pcmChunks);

            if (pcmBuffer.length < MIN_PCM_BYTES) {
              return;
            }

            // Simpan hanya antrean terbaru agar tidak menumpuk delay dari obrolan biasa
            if (guildState.sttQueue.length >= MAX_QUEUE_SIZE) {
              guildState.sttQueue.shift();
            }

            guildState.sttQueue.push({
              pcmBuffer,
              userId,
              createdAt: Date.now()
            });

            processSttQueue(guildState);
          });
        });

        await message.reply(
          "Kaela berhasil masuk voice channel! Sebut nama Kaela untuk mulai bertanya. ❤️"
        );
      } catch (error) {
        cleanupGuildSession(message.guild.id);
        connection.destroy();
        throw error;
      }
    }

    else if (command === "testvoice") {
      const guildState = voiceSessions.get(message.guild.id);

      if (!guildState) {
        return message.reply(
          "Kaela belum masuk voice channel. Ketik `!join` dulu ya!"
        );
      }

      if (guildState.isSpeaking) {
        return message.reply("Kaela sedang berbicara, tunggu sebentar ya.");
      }

      const sampleText =
        args.join(" ").trim() ||
        "Halo Hiro, tes suara berhasil. Kaela siap mendengarkan kamu di voice channel.";

      guildState.isSpeaking = true;

      try {
        await speakInVoice(guildState, sampleText);
      } finally {
        guildState.isSpeaking = false;
      }
    }

    else if (command === "leave") {
      const connection = getVoiceConnection(
        message.guild.id
      );

      if (!connection) {
        return message.reply(
          "Kaela belum berada di voice channel."
        );
      }

      cleanupGuildSession(message.guild.id);
      connection.destroy();

      await message.reply(
        "Kaela sudah keluar dari voice channel. ❤️"
      );
    }

  } catch (error) {
    console.error("Kesalahan command:", error);

    await message.reply(
      "Maaf Hiro, ada kesalahan pada sistem KAELA."
    ).catch(console.error);
  }
});

client.login(process.env.DISCORD_TOKEN);
