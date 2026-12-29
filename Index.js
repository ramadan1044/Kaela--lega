import "dotenv/config";

import OpenAI from "openai";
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

import { createReadStream } from "node:fs";
import { writeFile, mkdir, readFile, rm } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const PREFIX = "!";
const TEMP_DIR = "./tmp";
const TTS_VOICE = process.env.TTS_VOICE || "id-ID-GadisNeural";
const ACTIVE_LISTEN_WINDOW_MS = 15000;
const MIN_PCM_BYTES = 32000; // ~0,17 detik pada 48 kHz stereo 16-bit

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
    model: "openai/gpt-oss-20b",
    messages: history,
    max_completion_tokens: 300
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

async function synthesizeEdgeTts(text, outputMp3Path) {
  const tts = new MsEdgeTTS();

  try {
    await tts.setMetadata(
      TTS_VOICE,
      OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3
    );

    const { audioStream } = tts.toStream(text);
    const chunks = [];

    await new Promise((resolve, reject) => {
      let settled = false;

      const finish = () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };

      const fail = (error) => {
        if (!settled) {
          settled = true;
          reject(error);
        }
      };

      audioStream.on("data", (chunk) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      audioStream.once("end", finish);
      audioStream.once("close", finish);
      audioStream.once("error", fail);
    });

    const audioBuffer = Buffer.concat(chunks);

    if (audioBuffer.length === 0) {
      throw new Error("Audio TTS kosong.");
    }

    await writeFile(outputMp3Path, audioBuffer);
  } finally {
    if (typeof tts.close === "function") {
      tts.close();
    }
  }
}

async function speakInVoice(guildState, text) {
  const speechText = sanitizeForSpeech(text);
  if (!speechText) return;

  await mkdir(TEMP_DIR, { recursive: true });

  const fileId = `tts-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const mp3Path = `${TEMP_DIR}/${fileId}.mp3`;
  const pcmOutPath = `${TEMP_DIR}/${fileId}.pcm`;

  let pcmStream = null;

  try {
    console.log("[TTS] Membuat audio suara...");
    await synthesizeEdgeTts(speechText, mp3Path);

    // Konversi MP3 TTS ke PCM 48 kHz stereo sesuai format native Discord
    await execFileAsync("ffmpeg", [
      "-y",
      "-i", mp3Path,
      "-f", "s16le",
      "-ar", "48000",
      "-ac", "2",
      pcmOutPath
    ]);

    pcmStream = createReadStream(pcmOutPath);

    const resource = createAudioResource(pcmStream, {
      inputType: StreamType.Raw
    });

    const { player } = guildState;

    await new Promise((resolve, reject) => {
      const onStateChange = (oldState, newState) => {
        if (newState.status === AudioPlayerStatus.Playing) {
          console.log("[PLAYER] Kaela mulai berbicara di voice channel...");
        }

        if (
          oldState.status !== AudioPlayerStatus.Idle &&
          newState.status === AudioPlayerStatus.Idle
        ) {
          console.log("[PLAYER] Kaela selesai berbicara.");
          cleanup();
          resolve();
        }
      };

      const onError = (error) => {
        cleanup();
        reject(error);
      };

      const cleanup = () => {
        player.off("stateChange", onStateChange);
        player.off("error", onError);
      };

      player.on("stateChange", onStateChange);
      player.once("error", onError);
      player.play(resource);
    });
  } finally {
    if (pcmStream) {
      pcmStream.destroy();
    }

    await rm(mp3Path, { force: true });
    await rm(pcmOutPath, { force: true });
  }
}

async function transcribePcm(pcmBuffer, userId, guildState) {
  await mkdir(TEMP_DIR, { recursive: true });

  const fileId = `${userId}-${Date.now()}`;
  const rawPath = `${TEMP_DIR}/${fileId}.pcm`;
  const wavPath = `${TEMP_DIR}/${fileId}.wav`;
  const outputBase = `${TEMP_DIR}/${fileId}`;

  try {
    await writeFile(rawPath, pcmBuffer);

    // Ubah PCM Discord menjadi WAV 16 kHz mono
    await execFileAsync("ffmpeg", [
      "-y",
      "-f", "s16le",
      "-ar", "48000",
      "-ac", "2",
      "-i", rawPath,
      "-ar", "16000",
      "-ac", "1",
      "-c:a", "pcm_s16le",
      wavPath
    ]);

    // Jalankan Whisper lokal dengan prompt agar lebih akurat menangkap "Kaela"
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

    const transcript = (await readFile(`${outputBase}.txt`, "utf8")).trim();

    if (!transcript) {
      console.log("[WHISPER] Tidak ada ucapan yang dikenali.");
      return;
    }

    console.log(`[WHISPER] (${userId}): ${transcript}`);

    // Jika saat STT selesai Kaela sedang menjawab pengguna lain, lewati
    if (guildState.isSpeaking) {
      console.log("[KAELA] Sedang berbicara, ucapan dilewati.");
      return;
    }

    const parsed = parseVoiceCommand(transcript, userId, guildState);

    if (!parsed.triggered) {
      console.log("[WAKE] Tidak menyebut 'Kaela', diabaikan.");
      return;
    }

    guildState.isSpeaking = true;

    try {
      if (parsed.wakeOnly) {
        const ackText = "Iya, ada apa?";
        console.log(`[KAELA] ${ackText}`);
        await speakInVoice(guildState, ackText);
        return;
      }

      console.log(`[KAELA] Memahami pertanyaan: "${parsed.prompt}"`);

      const reply = await askKaela(userId, parsed.prompt);

      if (!reply) return;

      console.log(`[KAELA] ${reply}`);
      await speakInVoice(guildState, reply);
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
    console.error("[WHISPER] Kesalahan:", error);
  } finally {
    await rm(rawPath, { force: true });
    await rm(wavPath, { force: true });
    await rm(`${outputBase}.txt`, { force: true });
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
  console.log(`Voice TTS: ${TTS_VOICE}`);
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
          console.log(`[VOICE] Pengguna mulai berbicara: ${userId}`);

          const audioStream = connection.receiver.subscribe(userId, {
            end: {
              behavior: EndBehaviorType.AfterSilence,
              duration: 1000
            }
          });

          const decoder = new prism.opus.Decoder({
            rate: 48000,
            channels: 2,
            frameSize: 960
          });

          const pcmChunks = [];

          audioStream.on("error", (error) => {
            console.error("[AUDIO STREAM] Kesalahan:", error);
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

          decoder.once("end", async () => {
            guildState.activeRecordings.delete(userId);

            const pcmBuffer = Buffer.concat(pcmChunks);
            console.log(`[PCM] Audio terkumpul: ${pcmBuffer.length} byte`);

            if (pcmBuffer.length < MIN_PCM_BYTES) {
              console.log("[PCM] Audio terlalu pendek, dilewati.");
              return;
            }

            // Batasi antrean maksimal 3 agar CPU (mis. Termux) tidak menumpuk
            if (guildState.sttQueue.length >= 3) {
              guildState.sttQueue.shift();
            }

            guildState.sttQueue.push({ pcmBuffer, userId });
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
