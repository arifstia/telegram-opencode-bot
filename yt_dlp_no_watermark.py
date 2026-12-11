#!/usr/bin/env python3
"""
Download video tanpa watermark pakai yt-dlp.

Cara pakai:
    pip install -U yt-dlp
    python yt_dlp_no_watermark.py <URL> [folderoutput]

Contoh:
    python yt_dlp_no_watermark.py "https://www.tiktok.com/@user/video/123"
    python yt_dlp_no_watermark.py "https://www.youtube.com/watch?v=xxxx" Download

Catatan:
- Untuk TikTok, script memilih format yang id/note-nya TIDAK mengandung
  "wm" (watermark) bila tersedia; selain itu mengambil mp4 <=1080p terbaik.
- Butuh ffmpeg di PATH untuk menggabung video+audio terpisah.
"""

import sys
from pathlib import Path

import yt_dlp


def pilih_format(info):
    """Pilih format spec yt-dlp yang menghindari watermark bila bisa."""
    formats = info.get("formats") or []
    video = [f for f in formats if f.get("vcodec") not in (None, "none")]
    if not video:
        return "b[height<=1080]/b"

    def is_wm(f):
        teks = f"{f.get('format_id', '')} {f.get('format_note', '')} {f.get('format', '')}".lower()
        return "wm" in teks or "watermark" in teks

    def skor(f):
        h = f.get("height") or 0
        mp4 = 1 if f.get("ext") == "mp4" else 0
        ada_audio = 1 if f.get("acodec") not in (None, "none") else 0
        resolusi = 0 if h > 1080 else h  # dahulukan <=1080p
        return (mp4, resolusi, ada_audio, f.get("tbr") or 0)

    bersih = sorted((f for f in video if not is_wm(f)), key=skor, reverse=True)
    kandidat = bersih[0] if bersih else sorted(video, key=skor, reverse=True)[0]

    fid = kandidat["format_id"]
    if kandidat.get("acodec") in (None, "none"):
        # video saja -> gabung audio terbaik
        return f"{fid}+bestaudio[ext=m4a]/best"
    return fid


def progress_hook(d):
    if d["status"] == "downloading":
        total = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
        done = d.get("downloaded_bytes", 0)
        if total:
            print(f"\r  {done * 100 / total:5.1f}% ({done / 1e6:.1f}/{total / 1e6:.1f} MB)", end="", flush=True)
    elif d["status"] == "finished":
        print("\n  download selesai, menggabungkan...")


def main():
    if len(sys.argv) < 2:
        print(__doc__)
        sys.exit(1)

    url = sys.argv[1]
    folder = Path(sys.argv[2]) if len(sys.argv) > 2 else Path(".")
    folder.mkdir(parents=True, exist_ok=True)

    with yt_dlp.YoutubeDL({"quiet": True, "no_warnings": True}) as ydl:
        info = ydl.extract_info(url, download=False)

    if info.get("entries"):  # playlist -> ambil item pertama saja
        info = next(e for e in info["entries"] if e)

    fmt = pilih_format(info)
    print(f"Judul : {info.get('title')}")
    print(f"Format: {fmt}")

    opts = {
        "format": fmt,
        "merge_output_format": "mp4",
        "outtmpl": str(folder / "%(title)s.%(ext)s"),
        "restrictfilenames": True,
        "noplaylist": True,
        "progress_hooks": [progress_hook],
    }
    with yt_dlp.YoutubeDL(opts) as ydl:
        ydl.download([url])

    print("Selesai.")


if __name__ == "__main__":
    main()
