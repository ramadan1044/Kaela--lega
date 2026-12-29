import "dotenv/config";

import OpenAI from "openai";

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
  EndBehaviorType
} from "@discordjs/voice";

import prism from "prism-media";

import { writeFile, mkdir, readFile, rm } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const PREFIX = "!";
const groq = new OpenAI({
  apiKey: process.env.GROQ_API_KEY,
  baseURL: "https://api.groq.com/openai/v1"
});

const conversations = new Map();

const execFileAsync = promisify(execFile);

async function askKaela(userId, transcript) {
  if (!conversations.has(userId)) {
    conversations.set(userId, [
      {
        role: "system",
        content: `Kamu adalah Kaela, teman bicara Hiro.
Kamu berbicara dalam bahasa Indonesia secara alami,
hangat, santai, dan bersahabat.
Pahami maksud Hiro berdasarkan konteks percakapan.
Jika transkripsi kurang jelas, gunakan konteks untuk
memahami kemungkinan maksudnya tanpa mengarang fakta.
Jawab seperti teman yang sedang berbicara langsung.`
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
    max_completion_tokens: 500
  });

  const reply = completion.choices[0].message.content;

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


async function transcribePcm(pcmBuffer, userId, textChannel) {
  const tempDir = "./tmp";

  await mkdir(tempDir, { recursive: true });

  const fileId = `${userId}-${Date.now()}`;
  const rawPath = `${tempDir}/${fileId}.pcm`;
  const wavPath = `${tempDir}/${fileId}.wav`;
  const outputBase = `${tempDir}/${fileId}`;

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

    // Jalankan Whisper
    await execFileAsync(
      "./whisper.cpp/build/bin/whisper-cli",
      [
        "-m", "./whisper.cpp/models/ggml-base.bin",
        "-f", wavPath,
        "-l", "id",
        "-otxt",
        "-of", outputBase
      ],
      { maxBuffer: 10 * 1024 * 1024 }
    );

    const transcript = (await readFile(`${outputBase}.txt`, "utf8")).trim();


if (transcript) {
  console.log(`[WHISPER] ${transcript}`);

  try {
    console.log("[KAELA] Sedang memahami ucapan Hiro...");

    const reply = await askKaela(userId, transcript);

    console.log(`[KAELA] ${reply}`);

    await textChannel.send(reply);

  } catch (error) {
    console.error("[KAELA AI] Kesalahan:", error);
    await textChannel.send(
      "Maaf Hiro, Kaela sedang mengalami gangguan saat berpikir. ❤️"
    );
  }

} else {
  console.log("[WHISPER] Tidak ada ucapan yang dikenali.");
}


  } catch (error) {
    console.error("[WHISPER] Kesalahan:", error);
    await textChannel.send("Maaf Hiro, Kaela belum berhasil mengenali ucapanmu.");
  } finally {
    await rm(rawPath, { force: true });
    await rm(wavPath, { force: true });
    await rm(`${outputBase}.txt`, { force: true });
  }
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
  console.log("Sistem Discord siap digunakan.");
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
        selfMute: true
      });

      try {
        await entersState(
          connection,
          VoiceConnectionStatus.Ready,
          20000
        );

connection.receiver.speaking.on("start", (userId) => {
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

  audioStream.pipe(decoder);

  decoder.on("data", (chunk) => {
    pcmChunks.push(chunk);
  });

  decoder.on("error", (error) => {
    console.error("[DECODER] Kesalahan:", error);
  });

  decoder.once("end", async () => {
    const pcmBuffer = Buffer.concat(pcmChunks);

    console.log(`[PCM] Audio terkumpul: ${pcmBuffer.length} byte`);

    if (pcmBuffer.length === 0) {
      console.log("[PCM] Audio kosong, dilewati.");
      return;
    }

    await transcribePcm(
      pcmBuffer,
      userId,
      message.channel
    );
  });
});


        await message.reply(
          "Kaela berhasil masuk voice channel! ❤️"
        );
      } catch (error) {
        connection.destroy();
        throw error;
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
