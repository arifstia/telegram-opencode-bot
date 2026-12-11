# Telegram Bot untuk OpenCode

Bot Telegram lengkap dengan menu interaktif untuk mengelola OpenCode.

## Setup

### 1. Install dependencies
```bash
cd /root/telegram-opencode-bot
npm install
```

### 2. Buat file `.env`
```bash
cp .env.example .env
# Edit .env dan isi TELEGRAM_BOT_TOKEN
```

### 3. Dapatkan Token Bot Telegram
1. Buka Telegram, cari **@BotFather**
2. Kirim `/newbot`, ikuti instruksi
3. Copy token yang diberikan ke `.env`

### 4. Jalankan OpenCode Server
Di terminal **terpisah**:
```bash
opencode serve
# Server berjalan di http://localhost:4096
```

### 5. Jalankan Bot
```bash
npm start
# Atau development mode:
npm run dev
```

## Fitur Utama

### 🎮 Menu Keyboard (persisten di bawah chat)
| Tombol | Fungsi |
|--------|--------|
| 🆕 Sesi Baru | Buat sesi OpenCode baru |
| 📋 Daftar Sesi | Lihat semua sesi yang ada |
| 🤖 Model | Kelola model AI |
| 🎭 Agent | Kelola agent |
| 📜 Riwayat | Lihat riwayat percakapan |
| 🎨 Stiker | **Maker stiker kustom (NEW!)** |
| ⚙️ Pengaturan | Pengaturan bot |
| ❓ Bantuan | Tampilkan bantuan |

### ⌨️ Perintah (Commands)
| Perintah | Deskripsi |
|----------|-----------|
| `/start` | Mulai bot & tampilkan menu |
| `/help` | Bantuan lengkap |
| `/new` | Buat sesi baru cepat |
| `/session` | Info sesi aktif |
| `/sessions` | Daftar semua sesi |
| `/clear` | Hapus sesi aktif |
| `/model` | Menu model (inline keyboard) |
| `/agent` | Menu agent (inline keyboard) |
| `/history` | Riwayat 10 pesan terakhir |
| `/export` | Ekspor sesi (JSON + Markdown) |
| `/settings` | Menu pengaturan |
| `/status` | Status server OpenCode |
| `/ping` | Test latency |
| `/sticker` | **Menu stiker maker** |
| `/sticker_create` | **Buat pack stiker baru langsung** |

### 🎨 Stiker Maker (NEW!)
Buat stiker kustom Telegram langsung dari bot:

| Jenis | Format Input | Format Output | Suara |
|-------|--------------|---------------|-------|
| **Statis** | Foto (JPG/PNG) | WebP | ❌ |
| **Animasi** | Video/GIF | WebM VP9 | ❌ |
| **Video + Suara** | Video/Voice Message | WebM VP9 + Opus | ✅ |

**Cara pakai:**
1. Tekan tombol **🎨 Stiker** di keyboard atau kirim `/sticker`
2. Pilih **📦 Buat Pack Baru** → masukkan nama & judul pack
3. Pilih jenis stiker:
   - **➕ Tambah Stiker** → kirim foto/video/GIF → masukkan emoji
   - **🎬 Video Stiker (Suara)** → kirim video/voice message → masukkan emoji
4. Ulangi untuk tambah stiker (max 120 per pack)

**Batas Telegram:**
- Max 120 stiker per pack
- Video stiker: max 3 detik, 256kb/s video, 64kb/s audio
- Ukuran: 512x512px (otomatis resize & pad)
- Video stiker hanya support 1 emoji per stiker

**Contoh penggunaan Video Stiker + Suara:**
1. Rekam voice message di Telegram (maks 3 detik)
2. Kirim ke bot saat mode "🎬 Video Stiker (Suara)"
3. Masukkan emoji (contoh: 🔊)
4. Stiker siap dipakai dengan suara!

### 📎 Upload File
Kirim file teks (`.txt`, `.md`, `.json`, `.js`, `.py`, `.ts`, dll) → bot akan baca isinya dan kirim ke OpenCode sebagai konteks.

### 🔘 Inline Keyboard
Beberapa menu pakai tombol inline (di dalam chat):
- **Sesi**: Buat baru, lihat semua, hapus, refresh
- **Model**: Daftar model, ganti model, provider
- **Agent**: Daftar agent, ganti agent, buat custom
- **Settings**: Bahasa, max tokens, temperature, reset
- **Stiker**: Buat pack, tambah stiker, video+suara, lihat pack, hapus

## Arsitektur

```
Telegram User → Telegraf Bot → OpenCode SDK → OpenCode Server (opencode serve)
                                    ↓
                              Session per chat (memory)
```

## Catatan

- **Sesi disimpan di memori** → hilang saat restart bot. Untuk persistensi, tambahkan Redis/database.
- **SDK beta** (`@opencode/sdk@0.0.0-beta-19507`) → API bisa berubah.
- **Response > 4096 karakter** → otomatis di-split multi pesan.
- **File upload** → hanya file teks, max ukuran default Telegram (20MB).

## Development

```bash
# Auto-reload saat file berubah
npm run dev

# Lihat log
tail -f ~/.local/share/opencode/log/opencode.log
```

## Dependensi Sistem

**FFmpeg** diperlukan untuk fitur stiker (video/audio processing):
```bash
# Ubuntu/Debian
sudo apt-get install ffmpeg

# macOS
brew install ffmpeg

# Windows
# Download dari https://ffmpeg.org/download.html
```

Atau gunakan `@ffmpeg-installer/ffmpeg` (sudah di package.json, auto-install binary).

## Troubleshooting

| Masalah | Solusi |
|---------|--------|
| Bot tidak merespons | Cek `opencode serve` jalan di port 4096 |
| "Session not found" | Sesi expired → `/new` buat baru |
| Error SDK | Update `@opencode/sdk` ke versi beta terbaru |
| Keyboard tidak muncul | Restart client Telegram (cache) |
| Stiker gagal dibuat | Cek FFmpeg terinstall: `ffmpeg -version` |
| Video stiker tanpa suara | Pastikan input pakai voice message atau video dengan audio |
| "STICKERSET_INVALID" | Nama pack sudah dipakai, ganti nama unik |