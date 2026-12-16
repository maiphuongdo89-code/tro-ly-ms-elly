// Chuyển giọng nói trong video thành chữ bằng Whisper trên Groq (khoảng 0,11 USD cho 1 giờ âm thanh).
import fs from "node:fs/promises";

const GROQ_URL = "https://api.groq.com/openai/v1/audio/transcriptions";

/**
 * Trả về { text, unclear: [đoạn nghe không rõ], speechSeconds }
 * Các đoạn có độ tin cậy thấp được đánh dấu để Claude không vội kết luận học sinh đọc sai.
 */
export async function transcribe(audioPath) {
  const form = new FormData();
  const bytes = await fs.readFile(audioPath);
  form.append("file", new Blob([bytes], { type: "audio/mpeg" }), "audio.mp3");
  form.append("model", process.env.GROQ_WHISPER_MODEL || "whisper-large-v3");
  form.append("language", "en");
  form.append("response_format", "verbose_json");
  form.append("temperature", "0");

  const res = await fetch(GROQ_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.GROQ_API_KEY}` },
    body: form,
  });
  if (!res.ok) throw new Error(`Groq lỗi ${res.status}: ${await res.text()}`);
  const data = await res.json();

  const segments = data.segments || [];
  const lines = [];
  const unclear = [];
  let speechSeconds = 0;
  for (const s of segments) {
    if (s.no_speech_prob > 0.6) continue;
    speechSeconds += (s.end || 0) - (s.start || 0);
    const lowConfidence = s.avg_logprob < -0.8;
    const t = `[${fmt(s.start)}] ${s.text.trim()}${lowConfidence ? "  (máy nghe chưa chắc)" : ""}`;
    lines.push(t);
    if (lowConfidence) unclear.push(s.text.trim());
  }
  return { text: lines.join("\n") || (data.text || "").trim(), unclear, speechSeconds: Math.round(speechSeconds) };
}

function fmt(sec = 0) {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}
