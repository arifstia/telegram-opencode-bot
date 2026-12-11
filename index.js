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
import { fileURLToPath } from "url";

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

async function ocPost(p, body, timeoutMs = REQUEST_TIMEOUT_MS) {
  const res = await fetch(`${OPENCODE_BASE_URL}${p}`, {
    method: "POST",
    headers: {
      Authorization: authHeader,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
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
  const res = await ocPost("/api/session", options);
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
async function generateChat(sessionId, prompt, extra = {}) {
  // Satu turn agent penuh, bisa menit-an. Beri 10 menit.
  // `extra` berisi pilihan dari menu (model/agent/temperature/maxTokens), hanya dikirim kalau diset.
  const res = await ocPost(`/api/session/${sessionId}/generate`, { prompt, ...extra }, 600000);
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
  ["🗑 Hapus Chat", "⚙️ Pengaturan"],
  ["❓ Bantuan"],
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

async function sendLongMessage(ctx, text, options = {}) {
  const chunks = [];
  for (let i = 0; i < text.length; i += 4000) chunks.push(text.slice(i, i + 4000));
  for (const chunk of chunks) {
    try {
      await ctx.reply(chunk, { parse_mode: "Markdown", ...options });
    } catch {
      // Jawaban AI sering merusak Markdown Telegram (400 can't parse entities).
      await ctx.reply(chunk, options);
    }
  }
}

function extractText(m) {
  if (!m) return "";
  if (typeof m.text === "string") return m.text;
  if (typeof m.content === "string") return m.content;
  if (Array.isArray(m.content)) {
    return m.content.map((p) => (typeof p === "string" ? p : p?.text || "")).join("");
  }
  if (Array.isArray(m.parts)) {
    return m.parts.map((p) => (typeof p === "string" ? p : p?.text || "")).join("");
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

// Kirim prompt ke OpenCode TANPA memblokir handler Telegraf
// (polling Telegraf sekuensial -> kalau di-await, bot diam total selama generate).
async function runChat(ctx, sessionId, prompt) {
  const chatId = ctx.chat.id;
  if (busyChats.has(chatId)) {
    return ctx.reply("⏳ Pesan sebelumnya masih diproses, tunggu sebentar ya.");
  }
  busyChats.add(chatId);

  // Telegram hanya menampilkan "mengetik" ±5 detik, jadi refresh berkala.
  ctx.sendChatAction("typing").catch(() => {});
  const typingTimer = setInterval(() => ctx.sendChatAction("typing").catch(() => {}), 4000);

  // Pesan progres yang diedit berkala supaya terlihat bot masih bekerja,
  // bukan diam/macet saat generate lama.
  const startedAt = Date.now();
  const progressMsg = await ctx.reply("⏳ Memproses ke OpenCode...").catch(() => null);
  const progressTimer = setInterval(async () => {
    if (!progressMsg) return;
    const sec = Math.round((Date.now() - startedAt) / 1000);
    try {
      await ctx.telegram.editMessageText(ctx.chat.id, progressMsg.message_id, undefined, `⏳ Masih memproses... ${sec} detik`);
    } catch { /* abaikan */ }
  }, 15000);

  try {
    console.log(`[${new Date().toISOString()}] Pesan dari ${ctx.from?.username || ctx.from?.id}: ${prompt.slice(0, 80)}`);
    const response = await generateChat(sessionId, prompt, buildGenerateExtras(ctx));
    let replyText = extractGenerateText(response);
    if (!replyText) {
      // Fallback: ambil teks assistant terakhir dari context sesi.
      try {
        const msgs = await getSessionContext(sessionId);
        const list = Array.isArray(msgs) ? msgs : [];
        for (let i = list.length - 1; i >= 0; i--) {
          if (list[i].role === "assistant") {
            const t = extractText(list[i]);
            if (t.trim()) { replyText = t; break; }
          }
        }
      } catch { /* abaikan, pakai pesan di bawah */ }
    }
    if (replyText) await sendLongMessage(ctx, replyText);
    else await ctx.reply("⚠️ Tidak ada balasan dari OpenCode (jawaban kosong). Coba kirim /new lalu ulangi pesan Anda.");
  } catch (err) {
    console.error("Error:", err);
    if (err?.name === "TimeoutError" || err?.name === "AbortError") {
      await ctx.reply("⏳ OpenCode tidak membalas dalam 10 menit (timeout). Coba lagi / kirim pesan lebih singkat.");
    } else if (String(err.message).startsWith("404") || String(err.message).includes("not found")) {
      setSessionId(ctx, null);
      await ctx.replyWithHTML("⚠️ Sesi expired. Buat baru dengan /new", sessionKeyboard);
    } else {
      await ctx.reply(`❌ Error: ${err.message || "Unknown"}`);
    }
  } finally {
    clearInterval(typingTimer);
    clearInterval(progressTimer);
    if (progressMsg) {
      await ctx.telegram.deleteMessage(ctx.chat.id, progressMsg.message_id).catch(() => {});
    }
    busyChats.delete(chatId);
  }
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
    menu: "session",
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
    `<b>🤖 OpenCode Bot</b>\n\n` +
      `Selamat datang! Saya menghubungkan Anda ke OpenCode server.\n\n` +
      `Gunakan menu di bawah atau ketik perintah:`,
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
      `/cancel - Batalkan proses stiker yang sedang berjalan\n\n` +
      `<b>📋 Sesi:</b>\n` +
      `/session - Info sesi aktif\n` +
      `/sessions - Daftar semua sesi\n` +
      `/clear - Lepas sesi aktif\n` +
      `/deletechat - Hapus chat/sesi (dengan konfirmasi)\n\n` +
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

// Hapus chat/sesi: buka picker hapus (ada konfirmasi sebelum benar-benar terhapus)
async function cmdDeleteChat(ctx) {
  try {
    await openPicker(ctx, "sesdel");
  } catch (err) {
    await ctx.reply("❌ Error: " + err.message);
  }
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
  const sessionId = await ensureSession(ctx);
  if (!sessionId) return;

  // Tidak di-await: handler langsung selesai agar bot tetap responsif.
  runChat(ctx, sessionId, text).catch((e) => console.error("runChat error:", e));
});

// Foto -> stiker statis
bot.on("photo", async (ctx) => {
  const state = getUserStickerState(ctx.from.id);
  if (state.step === "waiting_sticker_media") {
    await handleStickerMedia(ctx, state, "image");
  }
});

// Video / video note / GIF (animation) -> stiker video; voice/audio tidak bisa
bot.on(["video", "video_note", "animation", "voice", "audio"], async (ctx) => {
  const state = getUserStickerState(ctx.from.id);
  const m = ctx.message;
  const inFlow = state.step === "waiting_sticker_media";

  if (m.voice || m.audio) {
    if (inFlow) {
      await ctx.reply("❌ Stiker Telegram tidak mendukung suara. Kirim video atau GIF.");
    }
    return;
  }

  if (inFlow) {
    await handleStickerMedia(ctx, state, "video");
    return;
  }

  await ctx.replyWithHTML(
    `🎬 <b>Video terdeteksi!</b>\n\n` +
      `Mau dijadikan stiker video? Kirim /sticker_create dulu, lalu kirim ulang videonya.`
  );
});

// Dokumen: media untuk stiker, atau file teks untuk OpenCode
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
    /\.(txt|md|json|js|ts|py|jsx|tsx|html|css|yaml|yml)$/i.test(file.file_name || "");

  if (!isText) {
    return ctx.reply("⚠️ Hanya file teks (.txt, .md, .json, .js, .py, dll) yang didukung untuk OpenCode");
  }
  if (file.file_size && file.file_size > 1024 * 1024) {
    return ctx.reply("⚠️ File teks terlalu besar (maks 1MB).");
  }

  const sessionId = await ensureSession(ctx);
  if (!sessionId) return;

  try {
    const fileLink = await ctx.telegram.getFileLink(file.file_id);
    const response = await fetch(fileLink.href);
    if (!response.ok) throw new Error(`Download gagal (${response.status})`);
    const content = await response.text();
    const caption = ctx.message.caption ? `${ctx.message.caption}\n\n` : "";

    runChat(ctx, sessionId, `${caption}[File: ${file.file_name}]\n\n${content}`).catch((e) =>
      console.error("runChat error:", e)
    );
  } catch (err) {
    await ctx.reply("❌ Gagal memproses file: " + err.message);
  }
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
