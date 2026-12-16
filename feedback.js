// Gọi Claude để viết lời nhận xét bằng giọng cô Elly và chấm điểm theo thang 5 tiêu chí.
import Anthropic from "@anthropic-ai/sdk";
import { SYSTEM_PROMPT, FEEDBACK_SCHEMA } from "./persona.js";

const client = new Anthropic(); // đọc ANTHROPIC_API_KEY từ biến môi trường

export async function writeFeedback({ student, cls, assignment, transcript, frames, duration }) {
  const context = [
    `Học sinh: ${student.callName || "(chưa rõ tên – gọi là \"con\")"}`,
    `Lớp: ${cls.name || "(chưa đặt tên)"}${cls.level ? ` – trình độ ${cls.level}` : ""}`,
    `Xưng hô: cô – ${cls.address || "con"}`,
    assignment
      ? `Bài tập hiện tại: ${assignment.title}\nYêu cầu: ${assignment.task}${assignment.focus ? `\nCô Elly muốn nhấn mạnh: ${assignment.focus}` : ""}`
      : "Bài tập hiện tại: (không có thông tin – nhận xét chung về bài nói)",
    `Độ dài video: ${Math.round(duration)} giây; thời lượng có tiếng nói: khoảng ${transcript.speechSeconds} giây.`,
    "",
    "Bản ghi lời nói (máy chép, có thể sai; dòng có ghi chú \"máy nghe chưa chắc\" thì đừng khẳng định con đọc sai):",
    transcript.text || "(không nghe được lời nói nào)",
  ].join("\n");

  const content = [
    ...frames.map((data) => ({
      type: "image",
      source: { type: "base64", media_type: "image/jpeg", data },
    })),
    {
      type: "text",
      text:
        (frames.length ? `Trên đây là ${frames.length} khung hình trích từ video (đầu, giữa, cuối).\n\n` : "") +
        context +
        "\n\nHãy viết lời nhận xét và chấm điểm.",
    },
  ];

  const response = await client.beta.messages.create({
    model: process.env.CLAUDE_MODEL || "claude-opus-5-5",
    max_tokens: 16000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default", // nếu model chính từ chối, API tự chuyển sang model dự phòng
    output_config: {
      effort: "medium",
      format: { type: "json_schema", schema: FEEDBACK_SCHEMA },
    },
    system: [{ type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral" } }],
    messages: [{ role: "user", content }],
  });

  if (response.stop_reason === "refusal") throw new Error("Claude từ chối nhận xét video này");
  const text = response.content.filter((b) => b.type === "text").map((b) => b.text).join("");
  return JSON.parse(text);
}
