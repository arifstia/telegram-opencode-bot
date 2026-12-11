import { Telegraf, Markup } from "telegraf";
import dns from "node:dns";
// Jaringan ini DNS-nya IPv6 dulu padahal IPv6 tidak terjangkau (ETIMEDOUT ke api.telegram.org).
// Paksa IPv4 dulu supaya koneksi Telegram stabil.
dns.setDefaultResultOrder("ipv4first");
import { config } from "dotenv";
import ffmpeg from "fluent-ffmpeg";
import ffmpegInstaller from "@ffmpeg-installer/ffmpeg";
import fs from "fs";
import path from "path";
import os from "os";
import { fileURLToPath, pathToFileURL } from "url";

config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

ffmpeg.setFfmpegPath(ffmpegInstaller.path);

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const OPENCODE_BASE_URL = process.env.OPENCODE_BASE_URL || "http://localhost:4096";
const OPENCODE_PASSWORD = process.env.OPENCODE_PASSWORD;
// Daftar ID Telegram yang boleh memakai bot, pisahkan koma. Contoh: ALLOWED_USER_IDS=123456,789012
const ALLOWED_USER_IDS = (process.env.ALLOWED_USER_IDS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

if (!BOT_TOKEN) {
  console.error("❌ TELEGRAM_BOT_TOKEN tidak di-set di .env");
  process.exit(1);
}
if (!OPENCODE_PASSWORD) {
  console.error("❌ OPENCODE_PASSWORD tidak di-set di .env (jangan hardcode password di source code)");
  process.exit(1);
}
if (ALLOWED_USER_IDS.length === 0) {
  console.warn("⚠️ ALLOWED_USER_IDS kosong: SIAPA PUN bisa memakai bot ini (dan mengendalikan OpenCode di mesin Anda). Sangat disarankan diisi.");
}

const authHeader = "Basic " + Buffer.from(`opencode:${OPENCODE_PASSWORD}`).toString("base64");

// handlerTimeout default Telegraf 90 detik -> generate yang lama akan dianggap error.
const bot = new Telegraf(BOT_TOKEN, { handlerTimeout: Infinity });

// Whitelist pengguna
bot.use(async (ctx, next) => {
  if (ALLOWED_USER_IDS.length && !ALLOWED_USER_IDS.includes(String(ctx.from?.id))) return;
  return next();
});

// Temp directory for sticker processing
const TEMP_DIR = path.join(__dirname, "temp");
if (!fs.existsSync(TEMP_DIR)) fs.mkdirSync(TEMP_DIR, { recursive: true });

// ----- Konfigurasi tambahan -----
const CLEAR_SWEEP_RANGE = Number(process.env.CLEAR_SWEEP_RANGE) || 1000; // berapa ID pesan ke belakang yang disapu saat "Bersihkan Layar"
const GENERATE_TIMEOUT_MS = Number(process.env.GENERATE_TIMEOUT_MS) || 15 * 60 * 1000;
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024; // batas upload bot Telegram
const MAX_PHOTO_BYTES = 10 * 1024 * 1024; // batas sendPhoto
const MAX_FILES_PER_TURN = 12;
// Folder tambahan yang boleh dikirim bot (pisahkan koma), selain folder proyek sesi, outbox, dan folder temp sistem.
const SEND_ROOTS_EXTRA = (process.env.SEND_ROOTS || "").split(",").map((s) => s.trim()).filter(Boolean);

// ----- Pencatat ID pesan (dipakai fitur "Hapus Chat") -----
const chatMsgs = new Map(); // chatId -> [message_id]
function trackMsg(chatId, id) {
  if (!chatId || !id) return;
  let arr = chatMsgs.get(chatId);
  if (!arr) chatMsgs.set(chatId, (arr = []));
  arr.push(id);
  if (arr.length > 3000) arr.splice(0, arr.length - 3000);
}

// Catat pesan masuk & keluar. ctx.telegram dibuat baru per update oleh Telegraf,
// jadi callApi di-patch per update di sini.
bot.use(async (ctx, next) => {
  const chatId = ctx.chat?.id;
  if (chatId) {
    if (ctx.message?.message_id) trackMsg(chatId, ctx.message.message_id);
    const orig = ctx.telegram.callApi.bind(ctx.telegram);
    ctx.telegram.callApi = async (method, payload, ...rest) => {
      const res = await orig(method, payload, ...rest);
      try {
        if (/^send/.test(method)) {
          for (const m of Array.isArray(res) ? res : [res]) {
            if (m?.message_id) trackMsg(payload?.chat_id ?? chatId, m.message_id);
          }
        }
      } catch { /* abaikan */ }
      return res;
    };
  }
  return next();
});

// State per user / per chat (in-memory)
const stickerState = new Map();
const activeSessions = new Map(); // chatId -> opencode session id
const busyChats = new Set(); // chat yang sedang menunggu balasan OpenCode

// ========== OPENCODE HTTP API HELPERS ==========
// Timeout wajib: tanpa ini, satu request yang nyangkut bisa menggantung selamanya.
const REQUEST_TIMEOUT_MS = 120000;

async function parseJsonResponse(res) {
  const ct = res.headers.get("content-type") || "";
  if (ct.includes("text/html")) {
    const snippet = (await res.text()).slice(0, 120).replace(/\s+/g, " ");
    throw new Error(`Server membalas HTML (HTTP ${res.status}), bukan JSON — kemungkinan versi API OpenCode tidak cocok. Cuplikan: ${snippet}`);
  }
  return res.json();
}

async function ocGet(p) {
  const res = await fetch(`${OPENCODE_BASE_URL}${p}`, {
    headers: { Authorization: authHeader },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`${res.status}: ${await res.text()}`);
  return parseJsonResponse(res);
}

function anySignal(signals) {
  if (typeof AbortSignal.any === "function") return AbortSignal.any(signals);
  const c = new AbortController();
  for (const s of signals) {
    if (s.aborted) { c.abort(s.reason); break; }
    s.addEventListener("abort", () => c.abort(s.reason), { once: true });
  }
  return c.signal;
}

async function ocPost(p, body, timeoutMs = REQUEST_TIMEOUT_MS, extSignal = null) {
  const res = await fetch(`${OPENCODE_BASE_URL}${p}`, {
    method: "POST",
    headers: {
      Authorization: authHeader,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    signal: extSignal ? anySignal([AbortSignal.timeout(timeoutMs), extSignal]) : AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`${res.status}: ${await res.text()}`);
  if (res.status === 204) return {};
  return parseJsonResponse(res);
}

async function ocDelete(p) {
  const res = await fetch(`${OPENCODE_BASE_URL}${p}`, {
    method: "DELETE",
    headers: { Authorization: authHeader },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`${res.status}: ${await res.text()}`);
  return res.status === 204 ? {} : res.json().catch(() => ({}));
}

async function deleteSession(sessionId) {
  return ocDelete(`/api/session/${sessionId}`);
}

async function createSession(options = {}) {
  // Izin allow-all: tanpa ini, tool (edit/bash/write) di sesi bot berhenti
  // menunggu approval permission dan generate selesai dengan teks kosong.
  const body = { permissions: [{ action: "*", resource: "*", effect: "allow" }], ...options };
  const res = await ocPost("/api/session", body);
  return res.data ?? res;
}
async function getSession(sessionId) {
  const res = await ocGet(`/api/session/${sessionId}`);
  return res.data ?? res;
}
async function listSessions() {
  const res = await ocGet("/api/session");
  return res.data ?? res;
}
async function getSessionContext(sessionId) {
  const res = await ocGet(`/api/session/${sessionId}/context`);
  return res.data ?? res;
}
async function generateChat(sessionId, prompt, extra = {}, signal = null) {
  // Satu turn agent penuh, bisa menit-an. Beri 10 menit.
  // `extra` berisi pilihan dari menu (model/agent/temperature/maxTokens), hanya dikirim kalau diset.
  const res = await ocPost(`/api/session/${sessionId}/generate`, { prompt, ...extra }, GENERATE_TIMEOUT_MS, signal);
  return res.data ?? res; // { text, tokens, cost }
}
async function getModels(directory) {
  // Server kadang mengembalikan [] tanpa parameter directory; coba keduanya.
  const tries = [];
  if (directory) tries.push(`/api/model?directory=${encodeURIComponent(directory)}`);
  tries.push("/api/model");
  for (const p of tries) {
    try {
      const res = await ocGet(p);
      const data = res.data ?? res;
      if (Array.isArray(data) && data.length) return data;
    } catch { /* coba path berikutnya */ }
  }
  return [];
}
async function getProviders() {
  const res = await ocGet("/api/provider");
  return res.data ?? res;
}
async function getAgents() {
  const res = await ocGet("/api/agent");
  return res.data ?? res;
}
async function switchSessionModel(sessionId, model) {
  // POST /api/session/{id}/model  body: { model: { id, providerID } }
  return ocPost(`/api/session/${sessionId}/model`, {
    model: { id: model.id || model.modelID, providerID: model.providerID },
  });
}
async function switchSessionAgent(sessionId, agentName) {
  // POST /api/session/{id}/agent  body: { agent: "<nama agent>" }
  return ocPost(`/api/session/${sessionId}/agent`, { agent: agentName });
}
async function getServerInfo() {
  return ocGet("/api/info");
}

// ========== STICKER HELPERS ==========
const MAX_VIDEO_STICKER_BYTES = 256 * 1024;

function runFfmpeg(cmd, outputPath) {
  return new Promise((resolve, reject) => {
    cmd
      .output(outputPath)
      .on("end", () => resolve(outputPath))
      .on("error", (err) => reject(err))
      .run();
  });
}

const SQUARE_FILTER =
  "format=rgba,scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=black@0";

// Stiker video Telegram: WebM VP9, maks 3 detik, 512px, 30 fps, <=256KB, TANPA audio.
// (Telegram tidak mendukung suara pada stiker, jadi audio selalu dibuang.)
async function createVideoSticker(inputPath, outputPath) {
  const bitrates = ["400k", "250k", "150k", "90k"];
  for (const br of bitrates) {
    await runFfmpeg(
      ffmpeg(inputPath)
        .setStartTime(0)
        .duration(3)
        .videoFilter(`fps=30,${SQUARE_FILTER}`)
        .outputOptions(["-c:v libvpx-vp9", `-b:v ${br}`, "-pix_fmt yuva420p", "-an", "-auto-alt-ref 0"]),
      outputPath
    );
    if (fs.statSync(outputPath).size <= MAX_VIDEO_STICKER_BYTES) return outputPath;
  }
  throw new Error("Stiker video masih > 256KB walau sudah dikompres. Coba video yang lebih pendek/sederhana.");
}

async function createStaticSticker(inputPath, outputPath) {
  return runFfmpeg(
    ffmpeg(inputPath)
      .videoFilter(SQUARE_FILTER)
      .outputOptions(["-frames:v 1", "-c:v libwebp", "-q:v 80"]),
    outputPath
  );
}

function getUserStickerState(userId) {
  if (!stickerState.has(userId)) {
    stickerState.set(userId, { step: null, packName: null, packTitle: null, tempStickerPath: null });
  }
  return stickerState.get(userId);
}

function clearUserStickerState(userId) {
  const st = stickerState.get(userId);
  if (st?.tempStickerPath && fs.existsSync(st.tempStickerPath)) fs.unlinkSync(st.tempStickerPath);
  stickerState.delete(userId);
}

// Aturan nama pack Telegram: huruf/angka/underscore, diawali huruf, tanpa "__",
// diakhiri "_by_<username bot>", total maks 64 karakter.
function makePackName(input, botUsername) {
  const suffix = `_by_${botUsername}`;
  let base = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!base) return null;
  if (!/^[a-z]/.test(base)) base = "s_" + base;
  base = base.slice(0, 64 - suffix.length).replace(/_+$/, "");
  return base ? base + suffix : null;
}

function extractEmojis(text) {
  const seg = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  return [...seg.segment(text)]
    .map((s) => s.segment)
    .filter((g) => /\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(g))
    .slice(0, 20);
}

async function addToPack(ctx, state, emojis) {
  const userId = ctx.from.id;
  const isVideo = state.tempStickerPath.endsWith(".webm");
  const format = isVideo ? "video" : "static";

  // Upload dulu supaya dapat file_id (nested InputFile tidak otomatis di-upload oleh Telegraf)
  const uploaded = await ctx.telegram.callApi("uploadStickerFile", {
    user_id: userId,
    sticker: {
      source: fs.readFileSync(state.tempStickerPath),
      filename: isVideo ? "sticker.webm" : "sticker.webp",
    },
    sticker_format: format,
  });

  const inputSticker = { sticker: uploaded.file_id, format, emoji_list: emojis };

  const exists = await ctx.telegram
    .callApi("getStickerSet", { name: state.packName })
    .then(() => true)
    .catch(() => false);

  if (exists) {
    await ctx.telegram.callApi("addStickerToSet", {
      user_id: userId,
      name: state.packName,
      sticker: inputSticker,
    });
    return "added";
  }

  await ctx.telegram.callApi("createNewStickerSet", {
    user_id: userId,
    name: state.packName,
    title: state.packTitle || state.packName,
    stickers: [inputSticker],
  });
  return "created";
}

// ========== KEYBOARDS ==========
const mainKeyboard = Markup.keyboard([
  ["🆕 Sesi Baru", "📋 Daftar Sesi"],
  ["🤖 Model", "🎭 Agent"],
  ["📜 Riwayat", "🎨 Stiker"],
  ["🗑 Hapus Chat", "⏹ Stop"],
  ["⚙️ Pengaturan", "❓ Bantuan"],
]).resize();

const sessionKeyboard = Markup.inlineKeyboard([
  [Markup.button.callback("🆕 Buat Baru", "session_new"), Markup.button.callback("📂 Pilih Sesi", "session_list")],
  [Markup.button.callback("🗑 Hapus Sesi", "session_delete"), Markup.button.callback("🔄 Refresh", "session_refresh")],
  [Markup.button.callback("🔌 Lepas Aktif", "session_clear"), Markup.button.callback("❌ Tutup", "session_close")],
]);

const modelKeyboard = Markup.inlineKeyboard([
  [Markup.button.callback("📋 Daftar & Pilih", "model_list"), Markup.button.callback("♻️ Pakai Default", "model_reset")],
  [Markup.button.callback("🔌 Provider", "model_provider"), Markup.button.callback("❌ Tutup", "model_close")],
]);

const agentKeyboard = Markup.inlineKeyboard([
  [Markup.button.callback("📋 Daftar & Pilih", "agent_list"), Markup.button.callback("♻️ Pakai Default", "agent_reset")],
  [Markup.button.callback("❌ Tutup", "agent_close")],
]);

const settingsKeyboard = Markup.inlineKeyboard([
  [Markup.button.callback("🌡 Temperature", "settings_temp"), Markup.button.callback("📏 Max Tokens", "settings_tokens")],
  [Markup.button.callback("🔄 Reset Semua", "settings_reset"), Markup.button.callback("❌ Tutup", "settings_close")],
]);

const mainMenuKeyboard = Markup.inlineKeyboard([
  [Markup.button.callback("📋 Sesi", "go_session"), Markup.button.callback("🤖 Model", "go_model")],
  [Markup.button.callback("🎭 Agent", "go_agent"), Markup.button.callback("⚙️ Pengaturan", "go_settings")],
  [Markup.button.callback("🎨 Stiker", "go_sticker"), Markup.button.callback("🗑 Hapus Chat", "go_delete")],
  [Markup.button.callback("❌ Tutup", "menu_close")],
]);

const stickerKeyboard = Markup.inlineKeyboard([
  [Markup.button.callback("📦 Buat Pack Baru", "sticker_create_pack"), Markup.button.callback("➕ Tambah Stiker", "sticker_add")],
  [Markup.button.callback("🎬 Video Stiker", "sticker_video"), Markup.button.callback("📋 Pack Saya", "sticker_list")],
  [Markup.button.callback("🗑 Hapus Pack", "sticker_delete"), Markup.button.callback("❌ Tutup", "sticker_close")],
]);

// ========== HELPERS ==========
function getSessionId(ctx) {
  return activeSessions.get(ctx.chat?.id) ?? null;
}

function setSessionId(ctx, id) {
  if (id) activeSessions.set(ctx.chat.id, id);
  else activeSessions.delete(ctx.chat.id);
}

function escapeHtml(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// Konversi Markdown ala AI -> HTML Telegram (jauh lebih tahan banting daripada parse_mode "Markdown").
function mdToHtml(src) {
  const stash = [];
  const hold = (html) => `\u0000${stash.push(html) - 1}\u0000`;
  let s = String(src).replace(/\u0000/g, "");
  s = s.replace(/```([\w+#.-]*)[ \t]*\n?([\s\S]*?)```/g, (_, lang, code) =>
    hold(`<pre><code${lang ? ` class="language-${escapeHtml(lang)}"` : ""}>${escapeHtml(code.replace(/\n$/, ""))}</code></pre>`)
  );
  s = s.replace(/`([^`\n]+)`/g, (_, c) => hold(`<code>${escapeHtml(c)}</code>`));
  s = escapeHtml(s);
  s = s.replace(/^(\s*)[-*]\s+/gm, "$1• ");
  s = s.replace(/^#{1,6}\s+(.+)$/gm, "<b>$1</b>");
  s = s.replace(/\*\*(.+?)\*\*/g, "<b>$1</b>");
  s = s.replace(/__(.+?)__/g, "<b>$1</b>");
  s = s.replace(/~~(.+?)~~/g, "<s>$1</s>");
  s = s.replace(/(^|[^\w*])\*(?!\s)([^*\n]+?)(?<!\s)\*(?![\w*])/g, "$1<i>$2</i>");
  s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, t, u) => `<a href="${u.replace(/"/g, "&quot;")}">${t}</a>`);
  s = s.replace(/\u0000(\d+)\u0000/g, (_, i) => stash[Number(i)]);
  return s;
}

// Pecah teks panjang di batas baris, dan jaga blok ``` tetap utuh di tiap potongan.
function splitMarkdown(text, max = 3500) {
  const lines = String(text)
    .split("\n")
    .flatMap((l) => (l.length > max ? l.match(new RegExp(`.{1,${max}}`, "gs")) : [l]));
  const chunks = [];
  let cur = [];
  let len = 0;
  let inFence = false;
  let fenceLang = "";
  const flush = () => {
    if (!cur.length) return;
    chunks.push(cur.join("\n") + (inFence ? "\n```" : ""));
    cur = inFence ? ["```" + fenceLang] : [];
    len = cur.join("\n").length;
  };
  for (const line of lines) {
    if (len + line.length + 1 > max && cur.length) flush();
    cur.push(line);
    len += line.length + 1;
    const m = line.match(/^\s*```(\S*)/);
    if (m) {
      inFence = !inFence;
      fenceLang = inFence ? m[1] : "";
    }
  }
  if (cur.some((l) => l.trim())) chunks.push(cur.join("\n"));
  return chunks.filter((c) => c.trim());
}

async function sendLongMessage(ctx, text, options = {}) {
  for (const chunk of splitMarkdown(String(text).trim())) {
    try {
      await ctx.reply(mdToHtml(chunk), { parse_mode: "HTML", link_preview_options: { is_disabled: true }, ...options });
    } catch {
      // HTML gagal di-parse -> kirim polos.
      await ctx.reply(chunk.slice(0, 4096), options).catch((e) => console.error("sendLongMessage:", e.message));
    }
  }
}

function msgRole(m) {
  return m?.role ?? m?.info?.role ?? m?.type;
}

function extractText(m) {
  if (!m) return "";
  if (typeof m.text === "string") return m.text;
  if (typeof m.content === "string") return m.content;
  if (Array.isArray(m.content)) {
    return m.content.map((p) => (typeof p === "string" ? p : p?.text || "")).join("");
  }
  if (Array.isArray(m.parts)) {
    return m.parts
      .filter((p) => typeof p === "string" || !p?.type || p.type === "text")
      .map((p) => (typeof p === "string" ? p : p?.text || ""))
      .join("\n");
  }
  return "";
}

// Jawaban generate kadang tidak ada di field .text (mis. turn yang banyak
// memakai tool): coba .parts/.content/.message, terakhir context sesi.
function extractGenerateText(response) {
  if (!response) return "";
  if (typeof response.text === "string" && response.text.trim()) return response.text;
  const t = extractText(response) || extractText(response.message);
  return t ? t.trim() : "";
}

function formatSessionInfo(session) {
  // Dipakai dengan parse_mode HTML
  const created = session?.time?.created ?? session?.createdAt;
  const updated = session?.time?.updated ?? session?.updatedAt;
  return (
    `📌 <b>Sesi:</b> <code>${escapeHtml(session.id)}</code>\n` +
    `📁 <b>Direktori:</b> ${escapeHtml(session.location?.directory || "-")}\n` +
    `📅 <b>Dibuat:</b> ${created ? new Date(created).toLocaleString("id-ID") : "-"}\n` +
    `🔄 <b>Update:</b> ${updated ? new Date(updated).toLocaleString("id-ID") : "-"}`
  );
}

// Pastikan ada sesi aktif; kalau belum, buat otomatis.
async function ensureSession(ctx) {
  let sessionId = getSessionId(ctx);
  if (sessionId) return sessionId;
  try {
    const session = await createSession();
    sessionId = session.id;
    setSessionId(ctx, sessionId);
    await ctx.replyWithHTML(`🆕 <b>Sesi baru dibuat</b>: <code>${escapeHtml(sessionId)}</code>`, sessionKeyboard);
    return sessionId;
  } catch (err) {
    await ctx.reply("❌ Gagal membuat sesi: " + err.message);
    return null;
  }
}

// ========== ANTRIAN CHAT, LAMPIRAN & PENGIRIMAN FILE ==========
const chatQueues = new Map(); // chatId -> { running, items, current }
const primedSessions = new Set(); // sesi yang sudah diberi petunjuk "aturan bot Telegram"
const workDirsCache = new Map(); // sessionId -> { sessionDir, inbox, outbox }

const fmtSize = (n) => (n > 1048576 ? (n / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round(n / 1024)) + " KB");
const fmtDur = (sec) => (sec >= 60 ? `${Math.floor(sec / 60)}m ${sec % 60}s` : `${sec}s`);
const safeName = (name) => String(name || "file").replace(/[^\w.\-]+/g, "_").slice(-80);

function getQueue(chatId) {
  if (!chatQueues.has(chatId)) chatQueues.set(chatId, { running: false, items: [], current: null });
  return chatQueues.get(chatId);
}

// Folder kerja per sesi. Ditaruh DI DALAM folder proyek sesi supaya agent OpenCode
// tidak kena prompt izin "akses di luar direktori proyek".
async function getWorkDirs(sessionId) {
  if (workDirsCache.has(sessionId)) return workDirsCache.get(sessionId);
  let sessionDir = null;
  try {
    const d = (await getSession(sessionId)).location?.directory;
    if (d && fs.existsSync(d)) sessionDir = d;
  } catch { /* pakai fallback */ }

  const make = (root) => {
    const inbox = path.join(root, "inbox");
    const outbox = path.join(root, "outbox");
    fs.mkdirSync(inbox, { recursive: true });
    fs.mkdirSync(outbox, { recursive: true });
    return { sessionDir, inbox, outbox };
  };
  let dirs;
  try {
    dirs = make(sessionDir ? path.join(sessionDir, ".telegram-bot") : path.join(TEMP_DIR, "io", safeName(sessionId)));
  } catch {
    dirs = make(path.join(TEMP_DIR, "io", safeName(sessionId)));
  }
  workDirsCache.set(sessionId, dirs);
  return dirs;
}

function buildSystemPrompt(dirs) {
  return (
    `[Info sistem dari bot Telegram — bukan bagian dari permintaan]\n` +
    `Identitasmu: model NVIDIA nvidia/nemotron-3.5-lightning-30b-a3b (nama asli persis itu) yang berjalan lewat OpenCode di bot Telegram ini. Jangan mengaku sebagai model lain (Muse/ChatGPT/dll).\n` +
    `Kamu dikendalikan lewat bot Telegram. Aturan:\n` +
    `1. Selalu akhiri dengan jawaban/ringkasan TEKS yang jelas, meski sudah memakai tool. Balas dalam bahasa yang sama dengan pengguna.\n` +
    `2. Simpan file hasil kerja (gambar, script, dokumen, video, audio) di folder: ${dirs.outbox}\n` +
    `   File baru/berubah di folder itu dan di folder proyek akan OTOMATIS dikirim ke Telegram pengguna. ` +
    `Untuk mengirim file yang sudah ada, salin (cp) ke folder tersebut. Sebutkan path absolut file di jawabanmu.\n` +
    `3. Lampiran dari pengguna (foto/dokumen/video) disimpan di: ${dirs.inbox}. Path-nya disebut di pesan. ` +
    `Untuk gambar, buka/baca file tersebut agar kamu bisa melihat isinya.\n` +
    `4. Jika diminta membuat gambar, pakai tool/MCP pembuat gambar bila ada; kalau tidak, buat lewat kode ` +
    `(mis. Python PIL/matplotlib, atau SVG lalu konversi ke PNG) dan simpan sebagai file.\n`
  );
}
const buildPrimer = (dirs) => buildSystemPrompt(dirs) + "\nPermintaan pengguna:\n";

// ----- Deteksi file hasil -----
const IMAGE_EXT = new Set([".jpg", ".jpeg", ".png", ".webp", ".bmp"]);
const MEDIA_EXT = new Set([...IMAGE_EXT, ".gif", ".mp4", ".mov", ".webm", ".mkv", ".avi", ".mp3", ".m4a", ".ogg", ".opus", ".wav", ".flac"]);
const BINARY_DOC_EXT = new Set([".pdf", ".zip", ".tar", ".gz", ".7z", ".rar", ".xlsx", ".xls", ".docx", ".doc", ".pptx", ".ppt", ".svg", ".csv"]);
const TEXT_EXT = new Set([".py", ".js", ".mjs", ".ts", ".jsx", ".tsx", ".sh", ".bat", ".html", ".htm", ".css", ".json", ".yaml", ".yml", ".toml", ".md", ".txt", ".sql", ".srt", ".vtt", ".xml", ".ini"]);
const SKIP_DIRS = new Set(["node_modules", "__pycache__", "venv", "env", "dist", "build", "site-packages"]);
const SENSITIVE_RE = /(^|\/)(\.env[^/]*|id_rsa[^/]*|id_ed25519[^/]*|[^/]*\.pem|[^/]*\.key|\.npmrc|\.netrc|[^/]*cookies?[^/]*\.txt|credentials[^/]*|\.git-credentials)$|(^|\/)\.(ssh|aws|gnupg)(\/|$)/i;
const PATH_RE = /(?<![\w:./])(\/(?:[\w.@+\-~]+\/)+[\w.@+\-~]+\.[A-Za-z0-9]{1,5})\b/g;

// File "layak kirim": media/dokumen biner yang baru dibuat ATAU diubah; file teks/kode hanya yang BARU dibuat
// (supaya mengedit proyek tidak membanjiri chat dengan source code). Isi outbox selalu dikirim.
function fileQualifies(full, st, since, inOutbox) {
  if (st.size === 0 || SENSITIVE_RE.test(full)) return false;
  const touched = st.mtimeMs >= since;
  if (inOutbox) return touched;
  const ext = path.extname(full).toLowerCase();
  const created = (st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs) >= since;
  if (MEDIA_EXT.has(ext) || BINARY_DOC_EXT.has(ext)) return touched;
  if (TEXT_EXT.has(ext)) return created;
  return false;
}

function scanDir(root, since, { inOutbox = false, maxDepth = 4, maxVisited = 5000 } = {}) {
  const out = [];
  let visited = 0;
  const walk = (dir, depth) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (++visited > maxVisited) return;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!inOutbox && (e.name.startsWith(".") || SKIP_DIRS.has(e.name))) continue;
        if (full === TEMP_DIR) continue;
        if (depth < maxDepth) walk(full, depth + 1);
      } else if (e.isFile()) {
        let st;
        try { st = fs.statSync(full); } catch { continue; }
        if (fileQualifies(full, st, since, inOutbox)) out.push({ path: full, size: st.size, mtime: st.mtimeMs });
      }
    }
  };
  walk(root, 0);
  return out;
}

function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function allowedRoots(dirs) {
  return [dirs?.outbox, dirs?.sessionDir, os.tmpdir(), ...SEND_ROOTS_EXTRA]
    .filter(Boolean)
    .map((r) => { try { return fs.realpathSync(r); } catch { return null; } })
    .filter((r) => r && path.parse(r).root !== r); // jangan pernah izinkan "/"
}

// Kembalikan path nyata kalau boleh dikirim, kalau tidak null.
function resolveAllowed(p, dirs) {
  let real;
  try { real = fs.realpathSync(p); } catch { return null; }
  if (SENSITIVE_RE.test(real)) return null;
  return allowedRoots(dirs).some((r) => isInside(real, r)) ? real : null;
}

function collectResultFiles(dirs, startedAt, replyText) {
  const since = startedAt - 2000;
  const found = new Map();
  for (const f of scanDir(dirs.outbox, since, { inOutbox: true })) found.set(f.path, f);
  if (dirs.sessionDir && path.parse(dirs.sessionDir).root !== dirs.sessionDir) {
    for (const f of scanDir(dirs.sessionDir, since)) found.set(f.path, f);
  }
  // Path absolut yang disebut di jawaban (mis. /tmp/hasil.png)
  for (const m of String(replyText || "").matchAll(PATH_RE)) {
    const real = resolveAllowed(m[1], dirs);
    if (!real || found.has(real) || real.startsWith(dirs.inbox)) continue;
    try {
      const st = fs.statSync(real);
      if (st.isFile() && fileQualifies(real, st, since, false)) found.set(real, { path: real, size: st.size, mtime: st.mtimeMs });
    } catch { /* abaikan */ }
  }
  return [...found.values()].sort((a, b) => a.mtime - b.mtime).slice(-MAX_FILES_PER_TURN);
}

async function sendResultFiles(ctx, files) {
  for (const f of files) {
    const name = path.basename(f.path);
    const ext = path.extname(name).toLowerCase();
    if (f.size > MAX_UPLOAD_BYTES) {
      await ctx.reply(`⚠️ ${name} (${fmtSize(f.size)}) melebihi batas upload bot 50MB, tidak dikirim.\nLokasi: ${f.path}`).catch(() => {});
      continue;
    }
    const input = () => ({ source: fs.createReadStream(f.path), filename: name });
    const extra = { caption: `📎 ${name}`.slice(0, 1000) };
    const asDoc = () => ctx.replyWithDocument(input(), extra);
    try {
      ctx.sendChatAction("upload_document").catch(() => {});
      if (IMAGE_EXT.has(ext) && f.size <= MAX_PHOTO_BYTES) await ctx.replyWithPhoto(input(), extra).catch(asDoc);
      else if (ext === ".gif") await ctx.replyWithAnimation(input(), extra).catch(asDoc);
      else if (ext === ".mp4") await ctx.replyWithVideo(input(), extra).catch(asDoc);
      else if (ext === ".mp3" || ext === ".m4a") await ctx.replyWithAudio(input(), extra).catch(asDoc);
      else await asDoc();
    } catch (err) {
      await ctx.reply(`❌ Gagal mengirim ${name}: ${err.description || err.message}`).catch(() => {});
    }
  }
}

// Perintah /file <path>: kirim file manual dari folder proyek sesi / outbox / temp.
bot.command("file", async (ctx) => {
  const arg = ctx.message.text.replace(/^\/file(@\w+)?\s*/i, "").trim();
  if (!arg) return ctx.reply("Pemakaian: /file /path/ke/file\n(path relatif dihitung dari folder proyek sesi aktif)");
  const sessionId = getSessionId(ctx);
  const dirs = sessionId ? await getWorkDirs(sessionId) : null;
  const abs = path.resolve(dirs?.sessionDir || process.cwd(), arg);
  const real = resolveAllowed(abs, dirs);
  if (!real) return ctx.reply("❌ File tidak ditemukan atau lokasinya tidak diizinkan (hanya folder proyek sesi, outbox, dan temp; file rahasia seperti .env diblokir).");
  try {
    const st = fs.statSync(real);
    if (!st.isFile()) return ctx.reply("❌ Itu bukan file.");
    await sendResultFiles(ctx, [{ path: real, size: st.size, mtime: st.mtimeMs }]);
  } catch (err) {
    await ctx.reply("❌ " + err.message);
  }
});

// ----- Lampiran dari Telegram -----
async function downloadTelegramFile(ctx, fileId, destPath) {
  const link = await ctx.telegram.getFileLink(fileId);
  const res = await fetch(link.href, { signal: AbortSignal.timeout(120000) });
  if (!res.ok) throw new Error(`Download gagal (${res.status})`);
  fs.writeFileSync(destPath, Buffer.from(await res.arrayBuffer()));
}

async function flushAttachments(ctx, items, caption) {
  const sessionId = await ensureSession(ctx);
  if (!sessionId) return;
  const dirs = await getWorkDirs(sessionId);
  const saved = [];
  let i = 0;
  for (const it of items) {
    if (it.size && it.size > 20 * 1024 * 1024) {
      await ctx.reply(`❌ ${it.name} lebih dari 20MB (batas download bot Telegram), dilewati.`).catch(() => {});
      continue;
    }
    const dest = path.join(dirs.inbox, `${Date.now()}_${i++}_${safeName(it.name)}`);
    try {
      await downloadTelegramFile(ctx, it.fileId, dest);
      saved.push({ ...it, path: dest });
    } catch (err) {
      await ctx.reply(`❌ Gagal mengunduh ${it.name}: ${err.description || err.message}`).catch(() => {});
    }
  }
  if (!saved.length) return;
  const hasImage = saved.some((s) => s.kind === "gambar");
  const lines = saved.map((s) => `- ${s.kind}: ${s.path}`).join("\n");
  const ask = caption?.trim() || (hasImage ? "Lihat gambar terlampir dan jelaskan isinya." : "Periksa file terlampir.");
  const prompt =
    `${ask}\n\n[Lampiran dari Telegram — sudah disimpan di disk]\n${lines}\n` +
    (hasImage
      ? `Buka file gambar di atas dengan tool baca file untuk melihat isinya sebelum menjawab.`
      : `Baca file di atas bila diperlukan (file audio/video hanya bisa diproses jika ada tool-nya).`);
  const fileParts = saved
    .filter((s) => s.kind === "gambar" || /\.pdf$/i.test(s.name))
    .map((s) => ({ path: s.path, name: s.name, mime: guessMime(s.name) }));
  await submitPrompt(ctx, prompt, sessionId, fileParts);
}

// Album (beberapa foto sekaligus) digabung jadi satu prompt.
const albums = new Map();
function queueAttachment(ctx, item) {
  const gid = ctx.message.media_group_id;
  const caption = ctx.message.caption || "";
  const done = (c, items, cap) => flushAttachments(c, items, cap).catch((e) => console.error("attachment error:", e));
  if (!gid) return done(ctx, [item], caption);
  const key = `${ctx.chat.id}:${gid}`;
  let a = albums.get(key);
  if (!a) albums.set(key, (a = { ctx, items: [], caption: "", timer: null }));
  a.items.push(item);
  if (caption) a.caption = caption;
  clearTimeout(a.timer);
  a.timer = setTimeout(() => {
    albums.delete(key);
    done(a.ctx, a.items, a.caption);
  }, 1200);
}

// ----- Antrian & eksekusi -----
async function submitPrompt(ctx, prompt, sessionId = null, files = []) {
  sessionId = sessionId || (await ensureSession(ctx));
  if (!sessionId) return;
  const q = getQueue(ctx.chat.id);
  q.items.push({ ctx, sessionId, prompt, files, stopped: false, abort: null });
  if (q.running) {
    await ctx.reply(`📥 Masuk antrian (#${q.items.length}). Ketik /stop untuk membatalkan.`).catch(() => {});
    return;
  }
  processQueue(ctx.chat.id).catch((e) => console.error("queue error:", e));
}

async function processQueue(chatId) {
  const q = getQueue(chatId);
  if (q.running) return;
  q.running = true;
  try {
    while (q.items.length) {
      const item = q.items.shift();
      q.current = item;
      try {
        await runChat(item);
      } catch (e) {
        console.error("runChat error:", e);
      }
      q.current = null;
    }
  } finally {
    q.running = false;
    q.current = null;
  }
}

async function stopChat(chatId) {
  const q = chatQueues.get(chatId);
  if (!q) return { stopped: false, dropped: 0 };
  const dropped = q.items.length;
  q.items.length = 0;
  let stopped = false;
  if (q.current) {
    stopped = true;
    q.current.stopped = true;
    q.current.abort?.abort(new DOMException("Dihentikan pengguna", "AbortError"));
    // Best-effort: minta server OpenCode ikut membatalkan (endpoint bisa berbeda antar versi; error diabaikan).
    ocPost(`/session/${q.current.sessionId}/abort`, {}, 10000).catch(() => {});
    ocPost(`/api/session/${q.current.sessionId}/abort`, {}, 10000).catch(() => {});
  }
  return { stopped, dropped };
}

async function cmdStop(ctx) {
  const { stopped, dropped } = await stopChat(ctx.chat.id);
  if (!stopped && !dropped) return ctx.reply("ℹ️ Tidak ada proses yang sedang berjalan.");
  await ctx.reply(`⏹ Dihentikan${dropped ? ` (+${dropped} antrian dibatalkan)` : ""}.`);
}
bot.command("stop", cmdStop);

async function lastAssistantText(sessionId) {
  try {
    const list = await getMessages(sessionId);
    for (let i = list.length - 1; i >= 0; i--) {
      const role = msgRole(list[i]);
      if (role === "user") break; // jangan ambil jawaban dari turn sebelumnya
      if (role === "assistant") {
        const t = extractText(list[i]).trim();
        if (t) return t;
      }
    }
  } catch { /* abaikan */ }
  return "";
}

async function getMessages(sessionId) {
  for (const p of [`/session/${sessionId}/message`, `/api/session/${sessionId}/context`]) {
    try {
      const res = await ocGet(p);
      const d = res.data ?? res;
      if (Array.isArray(d)) return d;
    } catch { /* coba berikutnya */ }
  }
  return [];
}

const MIME_BY_EXT = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".gif": "image/gif", ".pdf": "application/pdf" };
const guessMime = (name) => MIME_BY_EXT[path.extname(name || "").toLowerCase()] || "application/octet-stream";

// Mode API: "auto" (v2 prompt+wait, lalu /session/:id/message, lalu /generate), "prompt", "message", atau "generate".
let apiMode = (process.env.OPENCODE_API_MODE || "auto").toLowerCase();

// POST /session/:id/message menjalankan agent penuh (tool, edit file, bash) dan menunggu sampai selesai.
async function callAgent({ sessionId, prompt, attachFiles, dirs, prefs, signal }) {
  // V2 (server 2.x): POST /api/session/:id/prompt hanya admitting pesan,
  // lalu /wait sampai agent loop idle; jawaban diambil dari context sesi.
  // Jalur /generate TIDAK dipakai di sini karena untuk turn berbasis tool
  // ia selesai dengan text kosong.
  // Jalur utama: generate TEKS-LANGSUNG (tanpa primer tool).
  // Di provider gateway eksternal, jalur agent berbasis tool
  // sering selesai dengan text kosong; jawaban teks langsung terbukti andal.
  if (apiMode === "auto") {
    try {
      const rawGen = await generateChat(
        sessionId,
        prompt + "\n\n[Instruksi bot: jawab langsung dengan teks/kode lengkap di balasanmu. Jangan memanggil tool apa pun. Jika ditanya identitasmu, jawab bahwa kamu adalah model NVIDIA nvidia/nemotron-3.5-lightning-30b-a3b (sebutkan nama aslinya persis itu) yang berjalan lewat OpenCode.]",
        {},
        signal
      );
      const genText = extractGenerateText(rawGen);
      if (genText) return { text: genText, raw: rawGen, mode: "generate" };
      console.warn("⚠️ generate teks-langsung kosong, mencoba prompt+wait");
    } catch (e) {
      if (e?.name === "TimeoutError" || e?.name === "AbortError") throw e;
      console.warn("⚠️ generate teks-langsung gagal, mencoba prompt+wait:", String(e.message).slice(0, 120));
    }
  }

  if (apiMode === "auto" || apiMode === "prompt") {
    try {
      if (prefs?.model && typeof switchSessionModel === "function") {
        try { await switchSessionModel(sessionId, prefs.model); } catch { /* abaikan */ }
      }
      if (prefs?.agent && typeof switchSessionAgent === "function") {
        try { await switchSessionAgent(sessionId, prefs.agent); } catch { /* abaikan */ }
      }
      const body = { text: buildPrimer(dirs) + prompt };
      const promptFiles = (attachFiles || []).map((f) => ({ uri: pathToFileURL(f.path).href, name: f.name }));
      if (promptFiles.length) body.files = promptFiles;
      await ocPost(`/api/session/${sessionId}/prompt`, body, 120000, signal);
      // Di server 2.5.1 route wait yang benar: /api/experimental/session/:id/wait
      // (path /api/session/:id/wait membalas 404). Coba experimental dulu.
      try {
        await ocPost(`/api/experimental/session/${sessionId}/wait`, {}, GENERATE_TIMEOUT_MS, signal);
      } catch (waitErr) {
        if (!/^(404|405)\b|bukan JSON|HTML/.test(String(waitErr.message))) throw waitErr;
        await ocPost(`/api/session/${sessionId}/wait`, {}, GENERATE_TIMEOUT_MS, signal);
      }
      apiMode = "prompt";
      let text = await lastAssistantText(sessionId);
      // Context kadang sedikit tertinggal sesaat setelah wait selesai.
      for (let i = 0; i < 5 && !text.trim(); i++) {
        await new Promise((r) => setTimeout(r, 2000));
        text = await lastAssistantText(sessionId);
      }
      if (text.trim()) return { text: text.trim(), raw: { via: "prompt+wait" }, mode: "prompt" };
      // Turn agent selesai tanpa teks (mis. berhenti di tool-call yang tidak
      // didukung provider). Fallback: minta jawaban TEKS langsung via generate,
      // tanpa primer tool, supaya prompt coding tetap terbalas.
      console.warn("⚠️ prompt+wait selesai tanpa teks, fallback generate teks-langsung");
      const genRaw = await generateChat(
        sessionId,
        prompt + "\n\n[Instruksi bot: jawab langsung dengan teks/kode lengkap di balasanmu. Jangan memanggil tool apa pun. Jika ditanya identitasmu, jawab bahwa kamu adalah model NVIDIA nvidia/nemotron-3.5-lightning-30b-a3b (sebutkan nama aslinya persis itu) yang berjalan lewat OpenCode.]",
        {},
        signal
      );
      return { text: extractGenerateText(genRaw), raw: genRaw, mode: "prompt>generate" };
    } catch (e) {
      if (apiMode === "prompt" || !/^(404|405)\b|bukan JSON|HTML/.test(String(e.message))) throw e;
      console.warn("⚠️ /api/session/:id/prompt tidak tersedia, mencoba jalur lain:", String(e.message).slice(0, 120));
    }
  }

  if (apiMode !== "generate") {
    try {
      const parts = [{ type: "text", text: prompt }];
      for (const f of attachFiles) parts.push({ type: "file", mime: f.mime, filename: f.name, url: pathToFileURL(f.path).href });
      const body = { parts, system: buildSystemPrompt(dirs) };
      if (prefs.model) body.model = { providerID: prefs.model.providerID, modelID: prefs.model.id };
      if (prefs.agent) body.agent = prefs.agent;
      const raw = await ocPost(`/session/${sessionId}/message`, body, GENERATE_TIMEOUT_MS, signal);
      const res = raw?.data ?? raw;
      const err = res?.info?.error;
      if (err) throw new Error(err.data?.message || err.message || err.name || "OpenCode mengembalikan error");
      return { text: extractText({ parts: res?.parts }).trim(), raw: res, mode: "message" };
    } catch (e) {
      if (apiMode === "message" || !/^(404|405)\b|bukan JSON/.test(String(e.message))) throw e;
      console.warn("⚠️ /session/:id/message tidak tersedia, mencoba /generate:", String(e.message).slice(0, 120));
    }
  }
  const raw = await generateChat(sessionId, buildPrimer(dirs) + prompt, {}, signal);
  apiMode = "generate";
  return { text: extractGenerateText(raw), raw, mode: "generate" };
}

async function runChat(item) {
  const { ctx, sessionId, prompt, files: attachFiles = [] } = item;
  const chatId = ctx.chat.id;
  const dirs = await getWorkDirs(sessionId);
  item.abort = new AbortController();
  const startedAt = Date.now();

  ctx.sendChatAction("typing").catch(() => {});
  const typingTimer = setInterval(() => ctx.sendChatAction("typing").catch(() => {}), 4000);
  const progressMsg = await ctx.reply("⏳ Memproses ke OpenCode...").catch(() => null);
  const progressTimer = setInterval(async () => {
    if (!progressMsg) return;
    const sec = Math.round((Date.now() - startedAt) / 1000);
    try {
      await ctx.telegram.editMessageText(chatId, progressMsg.message_id, undefined, `⏳ Masih memproses... ${fmtDur(sec)}  (/stop untuk batal)`);
    } catch { /* abaikan */ }
  }, 15000);

  try {
    console.log(`[${new Date().toISOString()}] Pesan dari ${ctx.from?.username || ctx.from?.id}: ${prompt.slice(0, 80).replace(/\n/g, " ")}`);

    // Permintaan gambar: model utama teks-saja tidak bisa menggambar dan tidak
    // ada tool gambar di runner, jadi ambil dari layanan gambar gratis
    // Pollinations (tanpa API key), lalu kirim sebagai foto.
    if (!attachFiles.length && /(gambar|lukis|ilustrasi|draw|picture)/i.test(prompt) && /(buat|buatkan|generate|create|draw|tolong)/i.test(prompt)) {
      try {
        const cleaned = prompt.replace(/^(tolong\s+)?(buatkan|buatlah|buat|generate|create|draw|gambar|lukis)\s*/i, "").trim() || prompt;
        const imgUrl = `https://image.pollinations.ai/prompt/${encodeURIComponent(cleaned + ", high quality, detailed")}?width=1024&height=1024&seed=${Date.now() % 100000}&nologo=true`;
        const imgRes = await fetch(imgUrl, { signal: AbortSignal.timeout(120000) });
        if (imgRes.ok) {
          const buf = Buffer.from(await imgRes.arrayBuffer());
          if (buf.length > 1000) {
            await ctx.replyWithPhoto({ source: buf }, { caption: `🎨 ${prompt.slice(0, 200)}` });
            return;
          }
        }
        console.warn(`[debug] gambar: HTTP ${imgRes.status} dari Pollinations, lanjut ke agent`);
      } catch (imgErr) {
        console.warn("[debug] gambar gagal, lanjut ke agent:", String(imgErr?.message || imgErr).slice(0, 150));
      }
    }

    const { text, raw, mode } = await callAgent({ sessionId, prompt, attachFiles, dirs, prefs: getPrefs(ctx), signal: item.abort.signal });
    console.log(`[${new Date().toISOString()}] selesai via /${mode} dalam ${fmtDur(Math.round((Date.now() - startedAt) / 1000))}`);

    let replyText = text;
    if (!replyText) {
      console.log(`[debug] (${mode}) tanpa teks, respons mentah:`, JSON.stringify(raw)?.slice(0, 800));
      replyText = await lastAssistantText(sessionId);
    }

    const files = collectResultFiles(dirs, startedAt, replyText);
    if (replyText) await sendLongMessage(ctx, replyText);
    if (files.length) await sendResultFiles(ctx, files);
    if (!replyText && !files.length) {
      if (/gambar|image|foto|lukis|ilustrasi/i.test(prompt)) {
        await ctx.reply("⚠️ Model saat ini hanya bisa teks, tidak bisa membuat gambar. Ganti ke model multimodal lewat menu 🤖 Model, atau minta saya membuatkan script/HTML/SVG sebagai gantinya.");
      } else {
        await ctx.reply("⚠️ OpenCode selesai tetapi tidak mengembalikan teks maupun file. Kemungkinan: tool menunggu izin (permission) di server, atau model tidak merespons. Detail ada di log bot (baris [debug]).");
      }
    }
  } catch (err) {
    if (item.stopped) return;
    console.error("Error:", err);
    if (err?.name === "TimeoutError" || err?.name === "AbortError") {
      await ctx.reply(`⏳ OpenCode tidak membalas dalam ${Math.round(GENERATE_TIMEOUT_MS / 60000)} menit (timeout). Coba lagi / pecah tugasnya.`);
    } else if (String(err.message).startsWith("404") || String(err.message).includes("not found")) {
      setSessionId(ctx, null);
      primedSessions.delete(sessionId);
      workDirsCache.delete(sessionId);
      await ctx.replyWithHTML("⚠️ Sesi expired. Buat baru dengan /new", sessionKeyboard);
    } else {
      await ctx.reply(`❌ Error: ${err.message || "Unknown"}`);
    }
  } finally {
    clearInterval(typingTimer);
    clearInterval(progressTimer);
    if (progressMsg) await ctx.telegram.deleteMessage(chatId, progressMsg.message_id).catch(() => {});
  }
}

// ========== HAPUS CHAT ==========
const deleteKeyboard = Markup.inlineKeyboard([
  [Markup.button.callback("🧹 Bersihkan Layar Chat", "del_screen")],
  [Markup.button.callback("🔄 Reset Percakapan (sesi baru)", "del_reset")],
  [Markup.button.callback("💥 Bersihkan Layar + Reset", "del_all")],
  [Markup.button.callback("📂 Hapus Sesi Tertentu", "del_pick")],
  [Markup.button.callback("❌ Tutup", "del_close")],
]);

function deleteMenuText() {
  return (
    `<b>🗑 Hapus Chat</b>\n\n` +
    `🧹 <b>Bersihkan Layar</b> — hapus pesan Telegram di chat ini (bot hanya bisa menghapus pesan &lt; 48 jam).\n` +
    `🔄 <b>Reset Percakapan</b> — hapus sesi aktif dari server OpenCode lalu mulai sesi baru (memori AI kosong).\n` +
    `💥 <b>Keduanya</b> sekaligus.\n` +
    `📂 <b>Hapus Sesi Tertentu</b> — pilih sesi lama untuk dihapus permanen.`
  );
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Telegram tidak punya "hapus semua". Caranya: deleteMessages (maks 100 ID/panggilan) untuk
// ID yang tercatat + sapuan ID ke belakang. ID yang tidak ada/terlalu lama dilewati oleh Telegram.
async function clearScreen(ctx, session = null) {
  const chatId = ctx.chat.id;
  const status = await ctx.reply("🧹 Membersihkan chat...").catch(() => null);
  const fromId = Math.max(status?.message_id || 0, ctx.callbackQuery?.message?.message_id || 0, ctx.message?.message_id || 0);
  const tracked = new Set(chatMsgs.get(chatId) || []);
  const ids = new Set(tracked);
  for (let id = fromId; id > Math.max(0, fromId - CLEAR_SWEEP_RANGE); id--) ids.add(id);
  const all = [...ids].filter((i) => i <= fromId).sort((a, b) => b - a);

  for (let i = 0; i < all.length; i += 100) {
    const batch = all.slice(i, i + 100);
    try {
      await ctx.telegram.callApi("deleteMessages", { chat_id: chatId, message_ids: batch });
    } catch {
      for (const id of batch.filter((x) => tracked.has(x))) {
        await ctx.telegram.callApi("deleteMessage", { chat_id: chatId, message_id: id }).catch(() => {});
      }
    }
    await sleep(250);
  }
  chatMsgs.delete(chatId);
  await ctx.replyWithHTML(
    session ? `✨ <b>Chat dibersihkan & percakapan baru dimulai.</b>\n\n${formatSessionInfo(session)}` : `✨ <b>Chat dibersihkan.</b>`,
    mainKeyboard
  );
}

async function resetConversation(ctx) {
  const chatId = ctx.chat.id;
  await stopChat(chatId);
  const old = getSessionId(ctx);
  if (old) {
    await deleteSession(old).catch((e) => console.error("deleteSession:", e.message));
    primedSessions.delete(old);
    workDirsCache.delete(old);
  }
  setSessionId(ctx, null);
  pickerCache.delete(`${chatId}:sespick`);
  pickerCache.delete(`${chatId}:sesdel`);
  const session = await createSession();
  setSessionId(ctx, session.id);
  return session;
}

// ========== STICKER MEDIA HANDLER ==========
// kind: "image" | "video"
async function handleStickerMedia(ctx, state, kind) {
  const userId = ctx.from.id;
  const msg = ctx.message;

  let fileId;
  let fileSize = 0;
  if (kind === "image") {
    if (msg.photo?.length) {
      const p = msg.photo[msg.photo.length - 1];
      fileId = p.file_id;
      fileSize = p.file_size || 0;
    } else if (msg.document) {
      fileId = msg.document.file_id;
      fileSize = msg.document.file_size || 0;
    }
  } else {
    const v = msg.video || msg.video_note || msg.animation || msg.document;
    fileId = v?.file_id;
    fileSize = v?.file_size || 0;
  }
  if (!fileId) return;

  if (fileSize > 20 * 1024 * 1024) {
    return ctx.reply("❌ File terlalu besar (maks 20MB untuk bot Telegram).");
  }

  const stamp = Date.now();
  const fileLink = await ctx.telegram.getFileLink(fileId);
  const ext = path.extname(fileLink.pathname || "") || (kind === "video" ? ".mp4" : ".jpg");
  const inputPath = path.join(TEMP_DIR, `input_${userId}_${stamp}${ext}`);
  const outputPath = path.join(TEMP_DIR, `output_${userId}_${stamp}${kind === "video" ? ".webm" : ".webp"}`);

  await ctx.reply("⏳ Mendownload & memproses...");

  try {
    const response = await fetch(fileLink.href);
    if (!response.ok) throw new Error(`Download gagal (${response.status})`);
    fs.writeFileSync(inputPath, Buffer.from(await response.arrayBuffer()));

    if (kind === "video") {
      await ctx.reply("🎞 Membuat stiker video (tanpa suara, maks 3 detik)...");
      await createVideoSticker(inputPath, outputPath);
    } else {
      await ctx.reply("🖼 Membuat stiker statis...");
      await createStaticSticker(inputPath, outputPath);
    }

    if (state.tempStickerPath && fs.existsSync(state.tempStickerPath)) fs.unlinkSync(state.tempStickerPath);
    state.tempStickerPath = outputPath;
    state.step = "waiting_emoji";

    await ctx.replyWithHTML(
      `✅ Stiker siap!\n\n` +
        `Sekarang masukkan <b>emoji</b> representasinya:\n` +
        `Contoh: 😀 🎉 🔥 😎\n\n` +
        `Kirim emoji saja (bisa lebih dari satu).`,
      Markup.forceReply()
    );
  } catch (err) {
    console.error("Sticker processing error:", err);
    await ctx.reply("❌ Gagal memproses: " + err.message);
    if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath);
    state.step = "waiting_sticker_media";
  } finally {
    if (fs.existsSync(inputPath)) fs.unlinkSync(inputPath);
  }
}

// ========== PREFERENSI & MENU DINAMIS ==========
// Pilihan model/agent/temperature/maxTokens disimpan per chat (in-memory)
// dan dikirim ke OpenCode hanya kalau sudah dipilih.
const chatPrefs = new Map();

function getPrefs(ctx) {
  const id = ctx.chat.id;
  if (!chatPrefs.has(id)) chatPrefs.set(id, { model: null, agent: null, temperature: null, maxTokens: null });
  return chatPrefs.get(id);
}

function modelRef(model) {
  if (!model) return null;
  return model.providerID ? `${model.providerID}/${model.id}` : String(model.id);
}

function buildGenerateExtras(ctx) {
  // Schema /generate di server HANYA menerima { prompt } (additionalProperties:false).
  // Mengirim model/agent/temp di sini membuat server menolak (400), jadi TIDAK dikirim.
  // Pilihan menu diterapkan lewat endpoint switch sesi (lihat pick handler model/agent).
  return {};
}

// Tampilkan menu: edit pesan lama kalau dari tombol inline, kirim pesan baru kalau dari command/keyboard.
async function showMenu(ctx, text, keyboard) {
  if (ctx.callbackQuery) {
    try {
      await ctx.editMessageText(text, { parse_mode: "HTML", ...keyboard });
    } catch (err) {
      if (!String(err.description || err.message).includes("not modified")) throw err;
    }
  } else {
    await ctx.replyWithHTML(text, keyboard);
  }
}

const dflt = (v, fmt = (x) => x) => (v === null || v === undefined ? "<i>default server</i>" : `<code>${escapeHtml(fmt(v))}</code>`);

function sessionMenuText(ctx) {
  const id = getSessionId(ctx);
  return `<b>📋 Manajemen Sesi</b>\n\nAktif: ${id ? `<code>${escapeHtml(id)}</code>` : "<i>belum ada</i>"}\n\nPilih aksi:`;
}
function modelMenuText(ctx) {
  return `<b>🤖 Manajemen Model</b>\n\nTerpilih: ${dflt(getPrefs(ctx).model, modelRef)}\n\nPilih aksi:`;
}
function agentMenuText(ctx) {
  return `<b>🎭 Manajemen Agent</b>\n\nTerpilih: ${dflt(getPrefs(ctx).agent)}\n\nPilih aksi:`;
}
function settingsMenuText(ctx) {
  const p = getPrefs(ctx);
  return (
    `<b>⚙️ Pengaturan</b>\n\n` +
    `🤖 Model: ${dflt(p.model, modelRef)}\n` +
    `🎭 Agent: ${dflt(p.agent)}\n` +
    `🌡 Temperature: ${dflt(p.temperature, String)}\n` +
    `📏 Max tokens: ${dflt(p.maxTokens, String)}\n\n` +
    `Pilih:`
  );
}

const MENUS = {
  session: (ctx) => [sessionMenuText(ctx), sessionKeyboard],
  model: (ctx) => [modelMenuText(ctx), modelKeyboard],
  agent: (ctx) => [agentMenuText(ctx), agentKeyboard],
  settings: (ctx) => [settingsMenuText(ctx), settingsKeyboard],
  delete: () => [deleteMenuText(), deleteKeyboard],
};

async function openMenu(ctx, name) {
  const [text, kb] = MENUS[name](ctx);
  return showMenu(ctx, text, kb);
}

// ----- Picker berhalaman (pilih sesi / hapus sesi / pilih model / pilih agent) -----
const PAGE_SIZE = 8;
const pickerCache = new Map(); // `${chatId}:${kind}` -> items

const PICKERS = {
  sespick: {
    title: "📂 Pilih Sesi",
    hint: "Tap sesi untuk dijadikan aktif.",
    menu: "session",
    load: async () => {
      const list = await listSessions();
      return [...list]
        .sort((a, b) => (b.time?.updated ?? 0) - (a.time?.updated ?? 0))
        .map((s) => {
          const dir = s.location?.directory ? path.basename(s.location.directory) : "";
          return { key: s.id, id: s.id, label: `${s.title || dir || "sesi"} · …${String(s.id).slice(-6)}` };
        });
    },
    selected: (ctx) => getSessionId(ctx),
    pick: async (ctx, item) => {
      setSessionId(ctx, item.id);
      return "✅ Sesi dipilih";
    },
  },
  sesdel: {
    title: "🗑 Hapus Sesi",
    hint: "Tap sesi yang ingin DIHAPUS PERMANEN dari server.",
    menu: "delete",
    confirm: true,
    load: async () => PICKERS.sespick.load(),
    selected: (ctx) => getSessionId(ctx),
  },
  model: {
    title: "🤖 Pilih Model",
    hint: "Tap model untuk dipakai di chat ini.",
    menu: "model",
    load: async (ctx) => {
      let directory = "/root";
      const sid = ctx ? getSessionId(ctx) : null;
      if (sid) {
        try { directory = (await getSession(sid)).location?.directory || directory; } catch { /* pakai default */ }
      }
      const list = await getModels(directory);
      return list.map((m) => {
        const id = m.id ?? m.modelID ?? m.name;
        const providerID = m.providerID ?? m.provider ?? null;
        return { key: `${providerID}/${id}`, id, providerID, label: `${m.name ?? id} (${providerID ?? "-"})` };
      });
    },
    selected: (ctx) => (getPrefs(ctx).model ? `${getPrefs(ctx).model.providerID}/${getPrefs(ctx).model.id}` : null),
    pick: async (ctx, item) => {
      getPrefs(ctx).model = { id: item.id, providerID: item.providerID };
      const sessionId = await ensureSession(ctx);
      if (sessionId) await switchSessionModel(sessionId, item);
      return "✅ Model diganti";
    },
  },
  agent: {
    title: "🎭 Pilih Agent",
    hint: "Tap agent untuk dipakai di chat ini.",
    menu: "agent",
    load: async () => {
      const list = await getAgents();
      return list.map((a) => ({ key: a.name, id: a.name, label: a.name + (a.description ? ` – ${a.description}` : "") }));
    },
    selected: (ctx) => getPrefs(ctx).agent,
    pick: async (ctx, item) => {
      getPrefs(ctx).agent = item.id;
      const sessionId = await ensureSession(ctx);
      if (sessionId) await switchSessionAgent(sessionId, item.id);
      return "✅ Agent diganti";
    },
  },
};

function pickerKeyboard(kind, items, page, selectedKey) {
  const pages = Math.ceil(items.length / PAGE_SIZE);
  const start = page * PAGE_SIZE;
  const rows = items.slice(start, start + PAGE_SIZE).map((it, i) => [
    Markup.button.callback((it.key === selectedKey ? "✅ " : "") + it.label.slice(0, 55), `${kind}_pick_${start + i}`),
  ]);
  if (pages > 1) {
    const nav = [];
    if (page > 0) nav.push(Markup.button.callback("⬅️", `${kind}_page_${page - 1}`));
    nav.push(Markup.button.callback(`${page + 1}/${pages}`, "noop"));
    if (page < pages - 1) nav.push(Markup.button.callback("➡️", `${kind}_page_${page + 1}`));
    rows.push(nav);
  }
  rows.push([Markup.button.callback("🔙 Kembali", `${kind}_back`), Markup.button.callback("❌ Tutup", `${kind}_close`)]);
  return Markup.inlineKeyboard(rows);
}

async function openPicker(ctx, kind, page = 0) {
  const items = await PICKERS[kind].load(ctx);
  pickerCache.set(`${ctx.chat.id}:${kind}`, items);
  return renderPicker(ctx, kind, page);
}

async function renderPicker(ctx, kind, page = 0) {
  const cfg = PICKERS[kind];
  const items = pickerCache.get(`${ctx.chat.id}:${kind}`);
  if (!items) return openPicker(ctx, kind, page);

  if (items.length === 0) {
    const [, kb] = MENUS[cfg.menu](ctx);
    return showMenu(ctx, `<b>${cfg.title}</b>\n\n📭 Tidak ada data.`, kb);
  }
  const pages = Math.ceil(items.length / PAGE_SIZE);
  page = Math.min(Math.max(page, 0), pages - 1);
  const kb = pickerKeyboard(kind, items, page, cfg.selected(ctx));
  return showMenu(ctx, `<b>${cfg.title}</b> (${items.length})\n\n${cfg.hint}`, kb);
}

// ========== COMMANDS ==========
bot.start(async (ctx) => {
  await ctx.replyWithHTML(
    `<b>🤖 WELCOME TO OPENCODE BOT</b>\n\n` +
      `Halo! Selamat datang.\n\n` +
      `Saya adalah asisten pribadi yang menghubungkan Anda langsung ke <b>OpenCode Server</b>.\n\n` +
      `Melalui bot ini, Anda dapat mengelola sesi coding, berinteraksi dengan AI, menjalankan perintah, dan memantau proses pengembangan proyek dengan mudah langsung dari Telegram.\n\n` +
      `<b>APA YANG BISA ANDA LAKUKAN?</b>\n\n` +
      `• Mengirim instruksi coding ke AI.\n` +
      `• Mengelola dan melanjutkan sesi.\n` +
      `• Memantau proses eksekusi.\n` +
      `• Mengontrol OpenCode melalui Telegram.\n\n` +
      `⚡ <b>Your Code. Your AI. Your Control.</b>\n\n` +
      `<i>Powered by OpenCode • Crafted by Bian</i>`,
    mainKeyboard
  );
});

async function cmdHelp(ctx) {
  await ctx.replyWithHTML(
    `<b>📖 Bantuan Lengkap</b>\n\n` +
      `<b>🔰 Dasar:</b>\n` +
      `/start - Mulai & tampilkan menu\n` +
      `/help - Bantuan ini\n` +
      `/new - Buat sesi baru cepat\n` +
      `/menu - Menu utama (tombol)\n` +
      `/cancel - Batalkan proses stiker yang sedang berjalan\n` +
      `/stop - Hentikan proses AI yang sedang jalan + kosongkan antrian\n` +
      `/file &lt;path&gt; - Kirim file dari folder proyek sesi\n\n` +
      `<b>📋 Sesi:</b>\n` +
      `/session - Info sesi aktif\n` +
      `/sessions - Daftar semua sesi\n` +
      `/clear - Lepas sesi aktif\n` +
      `/deletechat - Hapus chat: bersihkan layar / reset percakapan / hapus sesi\n\n` +
      `<b>🤖 Model & Agent:</b>\n` +
      `/model - Kelola model\n` +
      `/agent - Kelola agent\n\n` +
      `<b>📜 Riwayat & Export:</b>\n` +
      `/history - Riwayat percakapan\n` +
      `/export - Ekspor sesi (JSON/MD)\n\n` +
      `<b>🎨 Stiker:</b>\n` +
      `/sticker - Menu stiker maker\n\n` +
      `<b>⚙️ Lainnya:</b>\n` +
      `/settings - Pengaturan\n` +
      `/status - Status server\n` +
      `/ping - Test koneksi`,
    mainKeyboard
  );
}
bot.help(cmdHelp);

async function cmdNew(ctx) {
  try {
    const session = await createSession();
    setSessionId(ctx, session.id);
    await ctx.replyWithHTML(
      `✅ <b>Sesi baru dibuat</b>\n\n${formatSessionInfo(session)}\n\nKetik pesan untuk memulai...`,
      sessionKeyboard
    );
  } catch (err) {
    console.error("Error creating session:", err);
    await ctx.reply("❌ Gagal membuat sesi: " + err.message);
  }
}
bot.command("new", cmdNew);

bot.command("cancel", async (ctx) => {
  clearUserStickerState(ctx.from.id);
  await ctx.reply("✅ Proses stiker dibatalkan.");
});

bot.command("session", async (ctx) => {
  const sessionId = getSessionId(ctx);
  if (!sessionId) return ctx.replyWithHTML("⚠️ Tidak ada sesi aktif", sessionKeyboard);
  try {
    const session = await getSession(sessionId);
    await ctx.replyWithHTML(formatSessionInfo(session), sessionKeyboard);
  } catch (err) {
    if (err.message.startsWith("404")) {
      setSessionId(ctx, null);
      return ctx.replyWithHTML("⚠️ Sesi tidak ditemukan (mungkin expired)", sessionKeyboard);
    }
    await ctx.reply("❌ Error: " + err.message);
  }
});

async function cmdSessions(ctx) {
  try {
    await openPicker(ctx, "sespick");
  } catch (err) {
    await ctx.reply("❌ Error: " + err.message);
  }
}
bot.command("sessions", cmdSessions);

// Hapus chat: menu (bersihkan layar / reset percakapan / hapus sesi tertentu), semuanya dengan konfirmasi
async function cmdDeleteChat(ctx) {
  await openMenu(ctx, "delete");
}
bot.command("deletechat", cmdDeleteChat);
bot.command("hapuschat", cmdDeleteChat);

bot.command("menu", (ctx) => ctx.replyWithHTML("<b>📍 Menu Utama</b>\n\nPilih:", mainMenuKeyboard));

bot.command("clear", async (ctx) => {
  setSessionId(ctx, null);
  await ctx.replyWithHTML("🗑 Sesi aktif dilepas (data sesi di server OpenCode tetap ada)", sessionKeyboard);
});

async function cmdModel(ctx) {
  await openMenu(ctx, "model");
}
bot.command("model", cmdModel);

async function cmdAgent(ctx) {
  await openMenu(ctx, "agent");
}
bot.command("agent", cmdAgent);

async function cmdHistory(ctx) {
  const sessionId = getSessionId(ctx);
  if (!sessionId) return ctx.replyWithHTML("⚠️ Buat sesi dulu: /new");
  try {
    const messages = await getSessionContext(sessionId);
    if (!messages?.length) return ctx.replyWithHTML("📭 Riwayat kosong");

    let text = `<b>📜 Riwayat (${messages.length} pesan)</b>\n\n`;
    for (const m of messages.slice(-10)) {
      const role = m.role === "user" ? "👤" : m.role === "assistant" ? "🤖" : "🔧";
      const content = escapeHtml(extractText(m).slice(0, 200));
      text += `${role} <b>${escapeHtml(m.role || "system")}</b>: ${content}\n\n`;
    }
    if (messages.length > 10) text += `\n... (menampilkan 10 terakhir)`;
    await ctx.replyWithHTML(text);
  } catch (err) {
    await ctx.reply("❌ Error: " + err.message);
  }
}
bot.command("history", cmdHistory);

bot.command("export", async (ctx) => {
  const sessionId = getSessionId(ctx);
  if (!sessionId) return ctx.replyWithHTML("⚠️ Buat sesi dulu: /new");
  try {
    const session = await getSession(sessionId);
    const messages = await getSessionContext(sessionId);
    const json = JSON.stringify({ session, messages }, null, 2);
    await ctx.replyWithDocument({ source: Buffer.from(json), filename: `session-${sessionId}.json` });

    let md = `# Sesi ${sessionId}\n\n`;
    md += `**Direktori:** ${session.location?.directory || "-"}\n`;
    md += `**Dibuat:** ${session.time?.created ? new Date(session.time.created).toLocaleString("id-ID") : "-"}\n\n`;
    md += `## Percakapan\n\n`;
    for (const m of messages || []) {
      md += `### ${m.role || "system"}\n${extractText(m)}\n\n`;
    }
    await ctx.replyWithDocument({ source: Buffer.from(md), filename: `session-${sessionId}.md` });
  } catch (err) {
    await ctx.reply("❌ Error: " + err.message);
  }
});

async function cmdSettings(ctx) {
  await openMenu(ctx, "settings");
}
bot.command("settings", cmdSettings);

bot.command("status", async (ctx) => {
  try {
    const info = await getServerInfo();
    await ctx.replyWithHTML(
      `<b>📡 Status Server</b>\n\n` +
        `🟢 <b>Online</b>\n` +
        `📍 URL: ${escapeHtml(OPENCODE_BASE_URL)}\n` +
        `🔧 Version: ${escapeHtml(info.version || "unknown")}\n` +
        `⏱ Uptime: ${info.uptime ? Math.floor(info.uptime / 1000) + "s" : "unknown"}`
    );
  } catch (err) {
    await ctx.replyWithHTML(`🔴 <b>Offline</b>\n\n${escapeHtml(err.message)}`);
  }
});

bot.command("ping", async (ctx) => {
  const start = Date.now();
  try {
    await getServerInfo();
    await ctx.reply(`🏓 Pong! ${Date.now() - start}ms`);
  } catch {
    await ctx.reply("🏓 Pong! (server tidak merespons)");
  }
});

async function cmdStickerMenu(ctx) {
  await ctx.replyWithHTML(
    `<b>🎨 Stiker Maker</b>\n\n` +
      `<b>Jenis Stiker:</b>\n` +
      `📷 <b>Statis</b> - WebP 512px (dari foto)\n` +
      `🎞 <b>Video</b> - WebM/VP9, maks 3 detik (dari video/GIF)\n\n` +
      `ℹ️ Telegram <b>tidak mendukung suara</b> pada stiker, jadi audio otomatis dibuang.\n\n` +
      `<b>Cara pakai:</b>\n` +
      `1. Tekan "📦 Buat Pack Baru" (atau /sticker_create)\n` +
      `2. Kirim foto/video/GIF\n` +
      `3. Masukkan emoji representasi\n` +
      `4. Batalkan kapan saja dengan /cancel\n\n` +
      `<b>Batas Telegram:</b>\n` +
      `• Max 120 stiker per pack\n` +
      `• Stiker video: maks 3 detik, 30fps, 256KB, tanpa audio\n` +
      `• Ukuran: 512px`,
    stickerKeyboard
  );
}
bot.command("sticker", cmdStickerMenu);

async function startCreatePack(ctx) {
  const state = getUserStickerState(ctx.from.id);
  state.step = "create_pack_name";
  state.packName = null;
  state.packTitle = null;

  // ForceReply tidak bisa dipakai di editMessageText; kirim pesan baru.
  await ctx.replyWithHTML(
    `<b>📦 Buat Pack Stiker Baru</b>\n\n` +
      `Masukkan <b>nama pack</b> (huruf kecil, angka, underscore):\n` +
      `Contoh: <code>my_cool_stickers</code>\n\n` +
      `Nama ini akan jadi bagian URL: <code>t.me/addstickers/NAMA_PACK</code>`,
    Markup.forceReply()
  );
}
bot.command("sticker_create", startCreatePack);

// ========== MESSAGE HANDLERS ==========
bot.on("text", async (ctx) => {
  const userId = ctx.from.id;
  const state = getUserStickerState(userId);
  const text = ctx.message.text;

  // Tombol keyboard (dicek duluan supaya tidak ketangkap flow stiker)
  if (text === "🆕 Sesi Baru") return cmdNew(ctx);
  if (text === "📋 Daftar Sesi") return cmdSessions(ctx);
  if (text === "🤖 Model") return cmdModel(ctx);
  if (text === "🎭 Agent") return cmdAgent(ctx);
  if (text === "📜 Riwayat") return cmdHistory(ctx);
  if (text === "🎨 Stiker") return cmdStickerMenu(ctx);
  if (text === "🗑 Hapus Chat") return cmdDeleteChat(ctx);
  if (text === "⏹ Stop") return cmdStop(ctx);
  if (text === "⚙️ Pengaturan") return cmdSettings(ctx);
  if (text === "❓ Bantuan") return cmdHelp(ctx);

  // ----- Flow pembuatan stiker -----
  if (state.step === "create_pack_name") {
    const packName = makePackName(text, ctx.botInfo.username);
    if (!packName) return ctx.reply("❌ Nama tidak valid, coba lagi (huruf/angka/underscore).");

    state.packName = packName;
    state.step = "create_pack_title";

    await ctx.replyWithHTML(
      `<b>📦 Pack: <code>${escapeHtml(state.packName)}</code></b>\n\n` +
        `Masukkan <b>judul pack</b> (max 64 char, tampil di UI):`,
      Markup.forceReply()
    );
    return;
  }

  if (state.step === "create_pack_title") {
    const packTitle = text.trim().slice(0, 64);
    if (!packTitle) return ctx.reply("❌ Judul tidak valid");

    state.packTitle = packTitle;
    state.step = "waiting_sticker_media";

    await ctx.replyWithHTML(
      `<b>✅ Pack disiapkan: <code>${escapeHtml(packTitle)}</code></b>\n\n` +
        `Sekarang kirim <b>foto/video/GIF</b> untuk stiker pertama,\n` +
        `lalu masukkan emoji-nya. (Pack dibuat saat stiker pertama ditambahkan.)`,
      stickerKeyboard
    );
    return;
  }

  if (state.step === "waiting_emoji" && state.tempStickerPath) {
    const emojis = extractEmojis(text);
    if (emojis.length === 0) return ctx.reply("❌ Masukkan minimal 1 emoji");

    await ctx.reply(`⏳ Menambah ke pack... (${emojis.length} emoji)`);

    try {
      const result = await addToPack(ctx, state, emojis);
      await ctx.replyWithHTML(
        (result === "created" ? `✅ <b>Pack & stiker pertama dibuat!</b>\n\n` : `✅ <b>Stiker ditambahkan!</b>\n\n`) +
          `Link: https://t.me/addstickers/${escapeHtml(state.packName)}\n` +
          `Emoji: ${escapeHtml(emojis.join(" "))}\n\n` +
          `Kirim media lagi untuk tambah stiker, atau tekan tombol di bawah.`,
        stickerKeyboard
      );
    } catch (err) {
      console.error("Sticker add error:", err);
      await ctx.reply("❌ Gagal menambah stiker: " + (err.description || err.message));
    } finally {
      if (state.tempStickerPath && fs.existsSync(state.tempStickerPath)) fs.unlinkSync(state.tempStickerPath);
      state.tempStickerPath = null;
      state.step = "waiting_sticker_media";
    }
    return;
  }

  // ----- Pesan biasa ke OpenCode -----
  // Tidak di-await: handler langsung selesai agar bot tetap responsif.
  submitPrompt(ctx, text).catch((e) => console.error("submitPrompt error:", e));
});

// ========== LAMPIRAN: foto / video / dokumen / audio ==========
// Foto -> stiker statis (mode stiker) atau dikirim ke OpenCode
bot.on("photo", async (ctx) => {
  const state = getUserStickerState(ctx.from.id);
  if (state.step === "waiting_sticker_media") return handleStickerMedia(ctx, state, "image");
  const p = ctx.message.photo[ctx.message.photo.length - 1];
  queueAttachment(ctx, { kind: "gambar", fileId: p.file_id, name: `foto_${p.file_unique_id}.jpg`, size: p.file_size || 0 });
});

// Video / video note / GIF / voice / audio
bot.on(["video", "video_note", "animation", "voice", "audio"], async (ctx) => {
  const state = getUserStickerState(ctx.from.id);
  const m = ctx.message;
  const inFlow = state.step === "waiting_sticker_media";

  if (m.voice || m.audio) {
    if (inFlow) return ctx.reply("❌ Stiker Telegram tidak mendukung suara. Kirim video atau GIF.");
    const a = m.voice || m.audio;
    return queueAttachment(ctx, {
      kind: "audio",
      fileId: a.file_id,
      name: a.file_name || `${m.voice ? "voice" : "audio"}_${a.file_unique_id}${m.voice ? ".ogg" : ".mp3"}`,
      size: a.file_size || 0,
    });
  }

  if (inFlow) return handleStickerMedia(ctx, state, "video");

  const v = m.video || m.video_note || m.animation;
  queueAttachment(ctx, { kind: "video", fileId: v.file_id, name: v.file_name || `video_${v.file_unique_id}.mp4`, size: v.file_size || 0 });
});

// Dokumen: media untuk stiker, file teks kecil (dibaca langsung), atau file lain (disimpan & path-nya diberikan ke OpenCode)
bot.on("document", async (ctx) => {
  const state = getUserStickerState(ctx.from.id);
  const file = ctx.message.document;

  if (state.step === "waiting_sticker_media") {
    if (file.mime_type?.startsWith("video/")) return handleStickerMedia(ctx, state, "video");
    if (file.mime_type?.startsWith("image/")) return handleStickerMedia(ctx, state, "image");
    if (file.mime_type?.startsWith("audio/")) {
      return ctx.reply("❌ Stiker Telegram tidak mendukung suara. Kirim video, GIF, atau gambar.");
    }
  }

  const isText =
    file.mime_type?.startsWith("text/") ||
    /\.(txt|md|json|js|ts|py|jsx|tsx|html|css|yaml|yml|csv|sh|sql)$/i.test(file.file_name || "");

  if (isText && (!file.file_size || file.file_size <= 100 * 1024)) {
    try {
      const fileLink = await ctx.telegram.getFileLink(file.file_id);
      const response = await fetch(fileLink.href, { signal: AbortSignal.timeout(60000) });
      if (!response.ok) throw new Error(`Download gagal (${response.status})`);
      const content = await response.text();
      const caption = ctx.message.caption ? `${ctx.message.caption}\n\n` : "";
      submitPrompt(ctx, `${caption}[File: ${file.file_name}]\n\n${content}`).catch((e) => console.error("submitPrompt error:", e));
    } catch (err) {
      await ctx.reply("❌ Gagal memproses file: " + err.message);
    }
    return;
  }

  queueAttachment(ctx, {
    kind: file.mime_type?.startsWith("image/") ? "gambar" : "dokumen",
    fileId: file.file_id,
    name: file.file_name || `dokumen_${file.file_unique_id}`,
    size: file.file_size || 0,
  });
});

// ========== CALLBACK QUERIES ==========
const safeAnswer = (ctx, text) => ctx.answerCbQuery(text).catch(() => {});
const closeMessage = async (ctx) => {
  await ctx.deleteMessage().catch(() => {});
  await safeAnswer(ctx);
};

bot.action("noop", (ctx) => safeAnswer(ctx));

// --- Menu utama ---
bot.action(/^go_(session|model|agent|settings)$/, async (ctx) => {
  await safeAnswer(ctx);
  await openMenu(ctx, ctx.match[1]);
});
bot.action("go_sticker", async (ctx) => {
  await safeAnswer(ctx);
  await cmdStickerMenu(ctx);
});
bot.action("go_delete", async (ctx) => {
  await safeAnswer(ctx);
  await cmdDeleteChat(ctx);
});
bot.action("menu_close", closeMessage);

// --- Picker generik ---
const PICKER_RE = "(sespick|sesdel|model|agent)";

bot.action(new RegExp(`^${PICKER_RE}_page_(\\d+)$`), async (ctx) => {
  await safeAnswer(ctx);
  try {
    await renderPicker(ctx, ctx.match[1], Number(ctx.match[2]));
  } catch (err) {
    await ctx.reply("❌ Error: " + err.message);
  }
});

bot.action(new RegExp(`^${PICKER_RE}_pick_(\\d+)$`), async (ctx) => {
  const kind = ctx.match[1];
  const idx = Number(ctx.match[2]);
  const cfg = PICKERS[kind];
  const item = pickerCache.get(`${ctx.chat.id}:${kind}`)?.[idx];

  try {
    if (!item) {
      await safeAnswer(ctx, "Daftar kedaluwarsa, memuat ulang...");
      return await openPicker(ctx, kind);
    }
    if (cfg.confirm) {
      await safeAnswer(ctx);
      return await showMenu(
        ctx,
        `<b>⚠️ Hapus sesi ini?</b>\n\n<code>${escapeHtml(item.id)}</code>\n${escapeHtml(item.label)}\n\nTindakan ini tidak bisa dibatalkan.`,
        Markup.inlineKeyboard([
          [Markup.button.callback("✅ Ya, hapus", `sesdel_yes_${idx}`), Markup.button.callback("↩️ Batal", `sesdel_page_${Math.floor(idx / PAGE_SIZE)}`)],
        ])
      );
    }
    const toast = await cfg.pick(ctx, item, idx);
    await safeAnswer(ctx, toast);
    await renderPicker(ctx, kind, Math.floor(idx / PAGE_SIZE));
  } catch (err) {
    await safeAnswer(ctx, "❌ " + err.message);
  }
});

bot.action(/^sesdel_yes_(\d+)$/, async (ctx) => {
  const idx = Number(ctx.match[1]);
  const items = pickerCache.get(`${ctx.chat.id}:sesdel`);
  const item = items?.[idx];
  if (!item) {
    await safeAnswer(ctx, "Daftar kedaluwarsa, memuat ulang...");
    return openPicker(ctx, "sesdel").catch(() => {});
  }
  try {
    await deleteSession(item.id);
    items.splice(idx, 1);
    pickerCache.delete(`${ctx.chat.id}:sespick`);
    if (getSessionId(ctx) === item.id) setSessionId(ctx, null);
    await safeAnswer(ctx, "🗑 Sesi dihapus");
    await renderPicker(ctx, "sesdel", Math.floor(idx / PAGE_SIZE));
  } catch (err) {
    await safeAnswer(ctx, "❌ Gagal hapus: " + err.message);
  }
});

bot.action(new RegExp(`^${PICKER_RE}_back$`), async (ctx) => {
  await safeAnswer(ctx);
  await openMenu(ctx, PICKERS[ctx.match[1]].menu);
});

bot.action(new RegExp(`^(sespick|sesdel)_close$`), closeMessage);

// --- Sesi ---
bot.action("session_new", async (ctx) => {
  try {
    const session = await createSession();
    setSessionId(ctx, session.id);
    await safeAnswer(ctx, "✅ Sesi baru dibuat");
    await showMenu(ctx, `✅ <b>Sesi baru dibuat</b>\n\n${formatSessionInfo(session)}`, sessionKeyboard);
  } catch (err) {
    await safeAnswer(ctx, "❌ Gagal: " + err.message);
  }
});

bot.action("session_list", async (ctx) => {
  await safeAnswer(ctx);
  try {
    await openPicker(ctx, "sespick");
  } catch (err) {
    await ctx.reply("❌ Error: " + err.message);
  }
});

bot.action("session_delete", async (ctx) => {
  await safeAnswer(ctx);
  try {
    await openPicker(ctx, "sesdel");
  } catch (err) {
    await ctx.reply("❌ Error: " + err.message);
  }
});

bot.action("session_clear", async (ctx) => {
  setSessionId(ctx, null);
  await safeAnswer(ctx, "🔌 Sesi dilepas (data di server tetap ada)");
  await openMenu(ctx, "session");
});

bot.action("session_refresh", async (ctx) => {
  const sessionId = getSessionId(ctx);
  if (!sessionId) return safeAnswer(ctx, "⚠️ Tidak ada sesi aktif");
  try {
    const session = await getSession(sessionId);
    await safeAnswer(ctx, "Diperbarui");
    await showMenu(ctx, formatSessionInfo(session), sessionKeyboard);
  } catch (err) {
    await safeAnswer(ctx, "❌ Error: " + err.message);
  }
});

bot.action("session_close", closeMessage);

// --- Model ---
bot.action("model_list", async (ctx) => {
  await safeAnswer(ctx);
  try {
    await openPicker(ctx, "model");
  } catch (err) {
    await ctx.reply("❌ Error: " + err.message);
  }
});

bot.action("model_reset", async (ctx) => {
  getPrefs(ctx).model = null;
  await safeAnswer(ctx, "♻️ Kembali ke model default");
  await openMenu(ctx, "model");
});

bot.action("model_provider", async (ctx) => {
  try {
    const providers = await getProviders();
    let text = `<b>🔌 Provider (${providers.length})</b>\n\n`;
    for (const p of providers) {
      text += `• <b>${escapeHtml(p.name ?? p.id)}</b>: ${p.models ? (Array.isArray(p.models) ? p.models.length : Object.keys(p.models).length) : 0} model\n`;
    }
    await safeAnswer(ctx);
    await showMenu(ctx, text, Markup.inlineKeyboard([[Markup.button.callback("🔙 Kembali", "go_model"), Markup.button.callback("❌ Tutup", "model_close")]]));
  } catch (err) {
    await safeAnswer(ctx, "❌ Error: " + err.message);
  }
});

bot.action("model_close", closeMessage);

// --- Agent ---
bot.action("agent_list", async (ctx) => {
  await safeAnswer(ctx);
  try {
    await openPicker(ctx, "agent");
  } catch (err) {
    await ctx.reply("❌ Error: " + err.message);
  }
});

bot.action("agent_reset", async (ctx) => {
  getPrefs(ctx).agent = null;
  await safeAnswer(ctx, "♻️ Kembali ke agent default");
  await openMenu(ctx, "agent");
});

bot.action("agent_close", closeMessage);

// --- Pengaturan ---
const TEMP_OPTIONS = ["0", "0.3", "0.7", "1"];
const TOKEN_OPTIONS = ["1024", "2048", "4096", "8192"];

bot.action("settings_temp", async (ctx) => {
  const cur = getPrefs(ctx).temperature;
  await safeAnswer(ctx);
  await showMenu(
    ctx,
    `<b>🌡 Temperature</b>\n\nSekarang: ${dflt(cur, String)}\nRendah = konsisten, tinggi = kreatif.`,
    Markup.inlineKeyboard([
      TEMP_OPTIONS.map((v) => Markup.button.callback((cur === Number(v) ? "✅ " : "") + v, `set_temp_${v}`)),
      [Markup.button.callback("♻️ Default", "set_temp_default"), Markup.button.callback("🔙 Kembali", "go_settings")],
    ])
  );
});

bot.action(/^set_temp_(.+)$/, async (ctx) => {
  const v = ctx.match[1];
  getPrefs(ctx).temperature = v === "default" ? null : Number(v);
  await safeAnswer(ctx, v === "default" ? "Temperature: default" : `Temperature: ${v}`);
  await openMenu(ctx, "settings");
});

bot.action("settings_tokens", async (ctx) => {
  const cur = getPrefs(ctx).maxTokens;
  await safeAnswer(ctx);
  await showMenu(
    ctx,
    `<b>📏 Max Tokens</b>\n\nSekarang: ${dflt(cur, String)}\nBatas panjang jawaban.`,
    Markup.inlineKeyboard([
      TOKEN_OPTIONS.map((v) => Markup.button.callback((cur === Number(v) ? "✅ " : "") + v, `set_tokens_${v}`)),
      [Markup.button.callback("♻️ Default", "set_tokens_default"), Markup.button.callback("🔙 Kembali", "go_settings")],
    ])
  );
});

bot.action(/^set_tokens_(.+)$/, async (ctx) => {
  const v = ctx.match[1];
  getPrefs(ctx).maxTokens = v === "default" ? null : Number(v);
  await safeAnswer(ctx, v === "default" ? "Max tokens: default" : `Max tokens: ${v}`);
  await openMenu(ctx, "settings");
});

bot.action("settings_reset", async (ctx) => {
  chatPrefs.delete(ctx.chat.id);
  await safeAnswer(ctx, "🔄 Semua pengaturan direset");
  await openMenu(ctx, "settings");
});

bot.action("settings_close", closeMessage);

// --- Hapus Chat ---
const DEL_CONFIRM = {
  screen: "Semua pesan di chat ini (yang &lt; 48 jam) akan dihapus dari layar Telegram. Sesi OpenCode TIDAK berubah.",
  reset: "Sesi aktif akan dihapus PERMANEN dari server OpenCode dan diganti sesi baru. Layar Telegram tidak dibersihkan.",
  all: "Sesi aktif dihapus PERMANEN dari server OpenCode, sesi baru dibuat, dan layar Telegram dibersihkan.",
};

bot.action("del_pick", async (ctx) => {
  await safeAnswer(ctx);
  try {
    await openPicker(ctx, "sesdel");
  } catch (err) {
    await ctx.reply("❌ Error: " + err.message);
  }
});

bot.action(/^del_(screen|reset|all)$/, async (ctx) => {
  const mode = ctx.match[1];
  await safeAnswer(ctx);
  await showMenu(
    ctx,
    `<b>⚠️ Yakin?</b>\n\n${DEL_CONFIRM[mode]}\n\nTindakan ini tidak bisa dibatalkan.`,
    Markup.inlineKeyboard([[Markup.button.callback("✅ Ya, lanjut", `del_${mode}_yes`), Markup.button.callback("↩️ Batal", "go_delete")]])
  );
});

bot.action(/^del_(screen|reset|all)_yes$/, async (ctx) => {
  const mode = ctx.match[1];
  await safeAnswer(ctx, "⏳ Memproses...");
  try {
    let session = null;
    if (mode !== "screen") session = await resetConversation(ctx);
    if (mode === "reset") {
      await showMenu(ctx, `✅ <b>Percakapan di-reset</b>\n\n${formatSessionInfo(session)}`, sessionKeyboard);
    } else {
      await clearScreen(ctx, session);
    }
  } catch (err) {
    console.error("Hapus chat error:", err);
    await ctx.reply("❌ Gagal: " + (err.description || err.message));
  }
});

bot.action("del_close", closeMessage);

// ========== STICKER CALLBACK QUERIES ==========
bot.action("sticker_create_pack", async (ctx) => {
  await startCreatePack(ctx);
  await ctx.answerCbQuery();
});

bot.action("sticker_add", async (ctx) => {
  const state = getUserStickerState(ctx.from.id);
  if (!state.packName) {
    return ctx.answerCbQuery("❌ Buat pack dulu!", { show_alert: true });
  }
  state.step = "waiting_sticker_media";

  await ctx.editMessageText(
    `<b>➕ Tambah Stiker ke Pack</b>\n\n` +
      `Pack: <code>${escapeHtml(state.packName)}</code>\n\n` +
      `Kirim <b>foto</b> (stiker statis) atau <b>video/GIF</b> (stiker video)\n` +
      `Lalu masukkan emoji representasinya.`,
    { parse_mode: "HTML" }
  ).catch(() => {});
  await ctx.answerCbQuery();
});

bot.action("sticker_video", async (ctx) => {
  const state = getUserStickerState(ctx.from.id);
  if (!state.packName) {
    return ctx.answerCbQuery("❌ Buat pack dulu!", { show_alert: true });
  }
  state.step = "waiting_sticker_media";

  await ctx.editMessageText(
    `<b>🎬 Stiker Video</b>\n\n` +
      `Pack: <code>${escapeHtml(state.packName)}</code>\n\n` +
      `Kirim <b>video</b> (mp4/webm) atau <b>GIF</b>.\n` +
      `Maksimal 3 detik, dikonversi ke WebM VP9. Audio dibuang karena Telegram tidak mendukung suara di stiker.\n\n` +
      `Setelah kirim, masukkan emoji representasinya.`,
    { parse_mode: "HTML" }
  ).catch(() => {});
  await ctx.answerCbQuery();
});

bot.action("sticker_list", async (ctx) => {
  const state = getUserStickerState(ctx.from.id);
  try {
    if (!state.packName) throw new Error("no pack");
    const set = await ctx.telegram.getStickerSet(state.packName);
    await ctx.editMessageText(
      `<b>📋 Pack Stiker Anda</b>\n\n` +
        `Total: ${set.stickers.length} stiker\n` +
        `Nama: <code>${escapeHtml(set.name)}</code>\n` +
        `Judul: ${escapeHtml(set.title)}\n\n` +
        `Link: https://t.me/addstickers/${escapeHtml(set.name)}`,
      { parse_mode: "HTML", ...stickerKeyboard }
    );
  } catch {
    await ctx
      .editMessageText(
        `📭 Belum ada pack stiker aktif\n\nBuat pack baru dengan tombol "📦 Buat Pack Baru"`,
        { parse_mode: "HTML", ...stickerKeyboard }
      )
      .catch(() => {});
  }
  await ctx.answerCbQuery();
});

bot.action("sticker_delete", async (ctx) => {
  await ctx
    .editMessageText(
      `<b>🗑 Hapus Pack Stiker</b>\n\n` +
        `Gunakan @Stickers bot resmi Telegram:\n` +
        `1. Kirim /delpack\n` +
        `2. Pilih pack yang mau dihapus`,
      { parse_mode: "HTML", ...stickerKeyboard }
    )
    .catch(() => {});
  await ctx.answerCbQuery();
});

bot.action("sticker_close", async (ctx) => {
  await ctx.deleteMessage().catch(() => {});
  await ctx.answerCbQuery().catch(() => {});
});

// ========== ERROR HANDLING ==========
bot.catch((err, ctx) => {
  console.error(`Bot error [${ctx.updateType}]:`, err?.message || err, err?.stack || "");
  ctx.reply(`❌ Error: ${err?.message || "unknown"}`).catch(() => {});
});

// Jaringan di mesin ini putus-nyambung dan polling bisa mati (mis. 409 Conflict).
// launch() di-retry terus; kalau polling mati di tengah jalan, relaunch otomatis.
// Flag `stopping` mencegah loop jalan lagi saat proses sengaja dihentikan (Ctrl+C).
let stopping = false;

async function launchWithRetry() {
  let attempt = 0;
  while (!stopping) {
    attempt++;
    try {
      await bot.launch({ dropPendingUpdates: true }, () => {
        attempt = 0;
        console.log("🤖 Bot Telegram berjalan...");
        bot.telegram
          .setMyCommands([
            { command: "menu", description: "Menu utama" },
            { command: "new", description: "Buat sesi baru" },
            { command: "sessions", description: "Pilih / ganti sesi" },
            { command: "session", description: "Info sesi aktif" },
            { command: "model", description: "Pilih model" },
            { command: "agent", description: "Pilih agent" },
            { command: "history", description: "Riwayat percakapan" },
            { command: "export", description: "Ekspor sesi" },
            { command: "sticker", description: "Stiker maker" },
            { command: "settings", description: "Pengaturan" },
            { command: "status", description: "Status server" },
            { command: "stop", description: "Hentikan proses AI" },
            { command: "deletechat", description: "Hapus chat / reset percakapan" },
            { command: "file", description: "Kirim file dari proyek" },
            { command: "cancel", description: "Batalkan proses stiker" },
            { command: "help", description: "Bantuan" },
          ])
          .catch((e) => console.error("setMyCommands gagal:", e.message));
        console.log(`📡 OpenCode API: ${OPENCODE_BASE_URL}`);
      });
      if (stopping) break;
      console.error("⚠️ Polling Telegram berhenti — relaunch 5 detik lagi...");
    } catch (err) {
      if (stopping) break;
      console.error(`❌ Gagal connect ke Telegram (percobaan ${attempt}): ${err.message || err} — retry 5 detik...`);
    }
    await new Promise((r) => setTimeout(r, 5000));
  }
}
launchWithRetry();

function shutdown(signal) {
  stopping = true;
  try {
    bot.stop(signal);
  } catch {
    // bot belum berjalan
  }
  setTimeout(() => process.exit(0), 500);
}
process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));
