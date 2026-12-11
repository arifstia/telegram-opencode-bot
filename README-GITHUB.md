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
| Model default | `9router` Anda menunjuk `127.0.0.1:20128` (lokal) → **tidak ada** di GitHub. Workflow memakai BazaarLink sebagai satu-satunya provider (model utama `bazaarlink/nvidia/nemotron-3.5-lightning-free:free`) |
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
| `BAZAARLINK_API_KEY` | API key BazaarLink `sk-bl-...` (wajib — satu-satunya provider AI di workflow) |
| `ALLOWED_USER_IDS` | ID Telegram Anda, pisah koma (opsional, sangat disarankan) |

### 3. Jalankan
Tab **Actions** → workflow **Telegram OpenCode Bot** → **Run workflow** (tanpa input).

Model utama bot adalah `bazaarlink/nvidia/nemotron-3.5-lightning-free:free`. Model gratis BazaarLink lain yang tersedia di menu 🤖 Model bot:
`deepseek/deepseek-flash-free:free`, `qwen/qwen3.7-flash:free`, `nvidia/nemotron-3.5-lightning-free:free`, `stealth/glyph-cluster:free`, `reflection/beam-contributor:free`, `deepseek/deepseek-v4-flash-0731free:free`, `auto:free` — bisa diganti dari Telegram.

> **ccode tidak bisa dipakai gratis dari tool lain.** Error resminya:
> *"Free usage works in the CCode app only. To use the API from other tools you need a paid plan."*
> Itu penguncian di server mereka — tidak ada workaround yang sah. Pakai BazaarLink (model utama workflow ini), atau langganan plan API ccode.

Di Telegram kirim `/start` ke bot — selesai, bot hidup sampai run berakhir
(atau sampai Anda cancel dari tab Actions).

## Ganti model utama
Provider satu-satunya di workflow adalah BazaarLink. Untuk mengganti model
utama, edit `cfg["model"]` di step *Buat config OpenCode* pada
`.github/workflows/telegram-bot.yml` (mis. `bazaarlink/auto:free` →
`bazaarlink/qwen/qwen3.7-flash:free`), lalu commit & push.
Catatan: model default lokal Anda `9router` (`127.0.0.1:20128`) hanya bisa
dipakai saat bot jalan di mesin yang sama, bukan di GitHub Actions.

## Troubleshooting
| Gejala | Penyebab |
|--------|----------|
| Run langsung gagal di langkah config | Secret `BAZAARLINK_API_KEY` kosong/salah |
| Bot balas error model | Model yang dipilih tidak ada di katalog BazaarLink |
| Bot balas "Free usage works in the CCode app only" | Anda memakai ccode free dari tool lain — server ccode menolak. Ganti provider (lihat tabel preset) atau ambil plan API berbayar |
| Run berhenti sendiri ±6 jam | Batas GitHub. Trigger ulang. |
| Konflik 409 di Telegram | Ada bot instance lain (lokal/HP) dengan token sama yang sedang jalan — matikan salah satu |
