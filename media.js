// Tải video từ Zalo, tách âm thanh và chụp vài khung hình bằng ffmpeg.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const run = promisify(execFile);

export async function downloadToTemp(url, maxMb = Number(process.env.MAX_VIDEO_MB || 150)) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "elly-"));
  let res;
  for (let attempt = 1; ; attempt++) {
    try {
      res = await fetch(url, { signal: AbortSignal.timeout(120000) });
      break;
    } catch (e) {
      console.error(`Tải video lần ${attempt} lỗi:`, e.cause?.code || e.message);
      if (attempt >= 3) throw e;
      await new Promise((r) => setTimeout(r, 2000 * attempt));
    }
  }
  if (!res.ok) throw new Error(`Không tải được video (${res.status})`);
  const len = Number(res.headers.get("content-length") || 0);
  if (len && len > maxMb * 1024 * 1024) throw new Error(`Video quá lớn (${Math.round(len / 1048576)} MB)`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > maxMb * 1024 * 1024) throw new Error("Video quá lớn");
  const file = path.join(dir, "input");
  await fs.writeFile(file, buf);
  return { dir, file };
}

async function durationSec(file) {
  try {
    const { stdout } = await run("ffprobe", [
      "-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", file,
    ]);
    return Number(stdout.trim()) || 0;
  } catch {
    return 0;
  }
}

/** Trả về { audioPath, frames: [base64 jpg...], duration } */
export async function prepareVideo(file, dir, { withFrames = true } = {}) {
  const duration = await durationSec(file);
  const audioPath = path.join(dir, "audio.mp3");
  // Âm thanh mono 16kHz: nhỏ gọn, đủ cho nhận dạng giọng nói (giới hạn 10 phút đầu).
  await run("ffmpeg", ["-y", "-i", file, "-vn", "-ac", "1", "-ar", "16000", "-b:a", "48k", "-t", "600", audioPath]);

  const frames = [];
  if (withFrames && duration > 0) {
    for (const ratio of [0.2, 0.5, 0.8]) {
      const out = path.join(dir, `f${ratio}.jpg`);
      try {
        await run("ffmpeg", [
          "-y", "-ss", String((duration * ratio).toFixed(2)), "-i", file,
          "-frames:v", "1", "-vf", "scale=640:-2", "-q:v", "5", out,
        ]);
        frames.push((await fs.readFile(out)).toString("base64"));
      } catch {
        /* video không có hình (ví dụ file ghi âm) */
      }
    }
  }
  return { audioPath, frames, duration };
}

export async function cleanup(dir) {
  if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
}
