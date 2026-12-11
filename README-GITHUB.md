# Jalan di GitHub Actions (tanpa VPS)

Bot + OpenCode server jalan **bersama** di runner GitHub selama satu run
(maksimal 6 jam). Bot polling keluar ke Telegram, jadi tidak perlu IP publik,
port terbuka, atau VPS.

## ⚠️ Batasan yang harus tahu

| Hal | Keterangan |
|-----|------------|
| Durasi | Maks **360 menit (6 jam)** per run, lalu mati. Trigger manual lagi untuk lanjut. |
| Biaya | Repo **publik** = gratis (runner standar). Repo privat memakai kuota menit (free ±2000 menit/bulan ≈ 5 run) |
| Lokasi code | Project di repo harus **sama folder** dengan workflow ini (`.github/workflows/telegram-bot.yml` di root repo) |
| Model default | `9router` Anda menunjuk `127.0.0.1:20128` (lokal) → **tidak ada** di GitHub. Workflow memakai provider remote yang dipilih lewat input (default: 100milionseek) |
| Satu instance | Workflow pakai `concurrency` cancel-in-progress: run baru membatalkan run lama (cegah konflik 409) |
| 24/7 sejati | Tidak bisa di Actions. Untuk selalu online: jalankan lokal (PC/HP Termux) atau VPS |

## Langkah setup

### 1. Buat repo GitHub & push kode (TANPA .env)
```bash
cd telegram-opencode-bot
git init
git add .            # .env TER-ignore lewat .gitignore — cek lagi sebelum commit!
git status           # pastikan .env TIDAK muncul di daftar
git commit -m "telegram opencode bot"
git branch -M main
git remote add origin <url-repo-anda>
git push -u origin main
```

### 2. Tambahkan Secrets (Settings → Secrets and variables → Actions)
| Secret | Isi |
|--------|-----|
| `TELEGRAM_BOT_TOKEN` | Token bot dari @BotFather (wajib) |
| `OPENCODE_SERVER_PASSWORD` | Bebas, contoh `PASSWORD_SERVER_ANDA` (wajib) |
| `OPENCODE_API_KEY` | API key untuk provider yang dipilih di input `base_url` (wajib) |
| `BAZAARLINK_API_KEY` | API key BazaarLink (opsional; kalau di-set, 10 model gratis BazaarLink ikut tersedia di bot) |
| `ALLOWED_USER_IDS` | ID Telegram Anda, pisah koma (opsional, sangat disarankan) |

### 3. Jalankan
Tab **Actions** → workflow **Telegram OpenCode Bot** → **Run workflow**
→ isi input:
- `base_url` — contoh default: `https://100milionseek.top/v1`
- `model_id` — contoh default: `deepseek-v4.1-flash-free`

Preset provider yang bisa langsung dipakai lewat input (API key ada di secret `OPENCODE_API_KEY`):

| Provider | base_url | model_id contoh |
|----------|----------|-----------------|
| 100milionseek (free) | `https://100milionseek.top/v1` | `deepseek-v4.1-flash-free` |
| yetaai | `https://platform.yeta.ai/v1` | `deepseek-v4.1-flash` |
| abliteration.ai | `https://api.abliteration.ai/v1` | `abliterated-model-large-flash` |
| NVIDIA NIM (key gratis dari build.nvidia.com) | `https://integrate.api.nvidia.com/v1` | sesuai katalog NVIDIA |
| BazaarLink (free, 10 model) | `https://api.bazaarlink.ai/v1` | `auto:free` |

10 model gratis BazaarLink (`auto:free`, `beam-contributor`, `deepseek/deepseek-flash-free:free`, `glyph-cluster`, `nemotron-3.5-lightning-free`, `nvidia/nemotron-3.5-lightning-free:free`, `qwen/qwen3.7-flash:free`, `reflection/beam-contributor:free`, `stealth/glyph-cluster:free`, `deepseek/deepseek-v4-flash-0731free:free`) otomatis ditambahkan ke config workflow dan muncul di menu 🤖 Model bot — bisa diganti dari Telegram tanpa mengubah input. Provider ini aktif kalau secret `BAZAARLINK_API_KEY` di-set, atau kalau input `base_url` = BazaarLink (memakai `OPENCODE_API_KEY`).

> **ccode tidak bisa dipakai gratis dari tool lain.** Error resminya:
> *"Free usage works in the CCode app only. To use the API from other tools you need a paid plan."*
> Itu penguncian di server mereka — tidak ada workaround yang sah. Pakai provider di atas, atau langganan plan API ccode.

Di Telegram kirim `/start` ke bot — selesai, bot hidup sampai run berakhir
(atau sampai Anda cancel dari tab Actions).

## Ganti provider/model
Tidak perlu edit workflow: cukup isi input `base_url` + `model_id` saat
**Run workflow**, dan pastikan secret `OPENCODE_API_KEY` berisi kunci untuk
provider tersebut. Preset ada di tabel langkah 3 di atas.
Catatan: model default lokal Anda `9router` (`127.0.0.1:20128`) hanya bisa
dipakai saat bot jalan di mesin yang sama, bukan di GitHub Actions.

## Troubleshooting
| Gejala | Penyebab |
|--------|----------|
| Run langsung gagal di langkah config | Secret `OPENCODE_API_KEY` kosong/salah untuk provider yang dipilih |
| Bot balas error model | `model_id` tidak ada di katalog provider / base_url salah |
| Bot balas "Free usage works in the CCode app only" | Anda memakai ccode free dari tool lain — server ccode menolak. Ganti provider (lihat tabel preset) atau ambil plan API berbayar |
| Run berhenti sendiri ±6 jam | Batas GitHub. Trigger ulang. |
| Konflik 409 di Telegram | Ada bot instance lain (lokal/HP) dengan token sama yang sedang jalan — matikan salah satu |
