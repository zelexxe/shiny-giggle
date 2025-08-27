import { execSync } from "child_process";
import fs from "fs";
import path from "path";
["discord.js", "@google/generative-ai", "node-fetch"].forEach(pkg => {
  try { require.resolve(pkg) } catch { execSync(`npm install ${pkg}`, { stdio: "inherit" }) }
});
import { Client, GatewayIntentBits, REST, Routes, AttachmentBuilder } from "discord.js";
import { GoogleGenerativeAI } from "@google/generative-ai";
import fetch from "node-fetch";

const token = process.env.token;
const API = process.env.Gemini;
const HF_KEY = process.env.HF_KEY;

if (!token || !API || !HF_KEY) {
  console.error("❌ لازم تحط متغيرات البيئة token و Gemini و HF_KEY");
  process.exit(1);
}

const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent] });
const genAI = new GoogleGenerativeAI(API);
const model = genAI.getGenerativeModel({ model: "gemini-1.5-flash" });
const systemInstruction = `انت بوت ديسكورد بترد باللهجة المصرية. Gemini بيرد نص فقط. الصور تتولد من Stable Diffusion. دمج النص مع الصورة في رسالة واحدة.`;

const userSessions = new Map();
function trimHistory(history, maxPairs = 5) {
  const maxLen = maxPairs * 2;
  if (history.length > maxLen) history.splice(0, history.length - maxLen);
}

const ROOMS_FILE = path.join(process.cwd(), "aiRooms.json");
let aiRooms = new Set();
function loadRooms() {
  try { if (fs.existsSync(ROOMS_FILE)) aiRooms = new Set(JSON.parse(fs.readFileSync(ROOMS_FILE, "utf-8"))); } catch {}
}
function saveRooms() {
  try { fs.writeFileSync(ROOMS_FILE, JSON.stringify([...aiRooms], null, 2)); } catch {}
}
loadRooms();

async function sendAsFileOrText(target, content) {
  if (!content) content = "⚠️ مفيش رد.";
  if (content.length < 1900) {
    if (target.reply) return target.reply(content);
    return target.editReply(content);
  } else {
    fs.writeFileSync("response.txt", content);
    const file = new AttachmentBuilder("response.txt");
    if (target.reply) await target.reply({ content: "📄 الرد كبير اتحول لملف:", files: [file] });
    else await target.editReply({ content: "📄 الرد كبير اتحول لملف:", files: [file] });
    fs.unlinkSync("response.txt");
  }
}

async function askGeminiWithMemory(userId, channelId, prompt, retries = 2) {
  try {
    const key = `${channelId}:${userId}`;
    if (!userSessions.has(key)) userSessions.set(key, []);
    const history = userSessions.get(key);
    const result = await model.generateContent([systemInstruction, ...history, `User: ${prompt}`]);
    if (!result || !result.response) return "❌ مفيش رد من Gemini.";
    const reply = result.response.text();
    history.push(`User: ${prompt}`);
    history.push(`Bot: ${reply}`);
    trimHistory(history);
    return reply;
  } catch (e) {
    if (e.message?.includes("429")) return "⚠️ الحد اليومي من Gemini خلص.";
    if (retries > 0) return await askGeminiWithMemory(userId, channelId, prompt, retries - 1);
    return `❌ خطأ: ${e.message || e}`;
  }
}

async function isImageRequest(prompt) {
  try {
    const res = await model.generateContent([`هل المستخدم يطلب صورة فعلية؟ رد فقط: نعم أو لا.`, `المستخدم: ${prompt}`]);
    const reply = res.response.text().toLowerCase();
    return reply.includes("نعم");
  } catch { return false; }
}

async function generateImage(prompt) {
  const res = await fetch("https://api-inference.huggingface.co/models/stabilityai/stable-diffusion-2", {
    method: "POST",
    headers: { Authorization: `Bearer ${HF_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ inputs: prompt })
  });
  if (!res.ok) throw new Error("فشل إنشاء الصورة");
  const buffer = await res.arrayBuffer();
  const filename = `output_${Date.now()}.png";
  fs.writeFileSync(filename, Buffer.from(buffer));
  return filename;
}

const commands = [
  { name: "ask", description: "اسأل Gemini", options: [{ name: "question", description: "اكتب سؤالك", type: 3, required: false }, { name: "image", description: "ارفع صورة", type: 11, required: false }] },
  { name: "room", description: "اختار روم يتكلم مع Gemini", options: [{ name: "channel", description: "اختار الروم", type: 7, required: true }] },
  { name: "the-rooms", description: "شوف الرومات المختارة" },
  { name: "delete-room", description: "امسح روم من استخدام Gemini", options: [{ name: "channel", description: "اختار الروم", type: 7, required: true }] }
];

client.once("ready", async () => {
  console.log(`✅ Logged in as ${client.user.tag}`);
  const rest = new REST({ version: "10" }).setToken(token);
  for (const guild of client.guilds.cache.values()) {
    await rest.put(Routes.applicationGuildCommands(client.user.id, guild.id), { body: commands });
  }
});

client.on("interactionCreate", async interaction => {
  if (!interaction.isChatInputCommand()) return;
  if (interaction.commandName === "ask") {
    const q = interaction.options.getString("question") || "";
    const img = interaction.options.getAttachment("image");
    let prompt = q;
    if (img) prompt += `\n(الصورة: ${img.url})`;
    const reply = await askGeminiWithMemory(interaction.user.id, interaction.channel.id, prompt);
    await sendAsFileOrText(interaction, reply);
  }
  if (interaction.commandName === "room") {
    const channel = interaction.options.getChannel("channel");
    aiRooms.add(channel.id); saveRooms();
    await interaction.reply(`✅ تم تفعيل Gemini في روم: ${channel.name}`);
  }
  if (interaction.commandName === "the-rooms") {
    if (aiRooms.size === 0) return interaction.reply("مافيش رومات مفعلة");
    const list = [...aiRooms].map(id => `<#${id}>`).join("\n");
    await interaction.reply(`📌 الرومات المفعلة:\n${list}`);
  }
  if (interaction.commandName === "delete-room") {
    const channel = interaction.options.getChannel("channel");
    aiRooms.delete(channel.id); saveRooms();
    await interaction.reply(`🗑️ تم تعطيل Gemini في روم: ${channel.name}`);
  }
});

client.on("messageCreate", async message => {
  if (message.author.bot) return;
  if (aiRooms.has(message.channel.id)) {
    const prompt = message.attachments.size > 0
      ? message.content + "\n(الصور: " + [...message.attachments.values()].map(a => a.url).join(", ") + ")"
      : message.content;
    if (await isImageRequest(prompt)) {
      const waitingMsg = await message.reply("⏳ انتظر قليلاً… جاري إنشاء الصورة");
      try {
        const geminiReply = await askGeminiWithMemory(message.author.id, message.channel.id, prompt);
        const imgPath = await generateImage(prompt);
        await waitingMsg.edit({ content: geminiReply, files: [imgPath] });
        fs.unlinkSync(imgPath);
      } catch (e) {
        await waitingMsg.edit("❌ حصل خطأ أثناء إنشاء الصورة.");
      }
    } else {
      const reply = await askGeminiWithMemory(message.author.id, message.channel.id, prompt);
      if (reply) await sendAsFileOrText(message, reply);
    }
  }
});

client.login(token);
