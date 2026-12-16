// Trợ lý Ms Elly: nhận sự kiện từ Zalo OA, nhận xét video bài nói, ghi bài tập vào Google Sheet.
import express from "express";
import net from "node:net";
import dns from "node:dns";
import {
  verifySignature, sendGroupText, sendUserText, getUserDisplayName, permissionUrl, exchangeAuthCode,
} from "./zalo.js";
import {
  getClassByGroup, getStudent, getCurrentAssignment, logSubmission, dueStatus,
} from "./sheets.js";
import { downloadToTemp, prepareVideo, cleanup } from "./media.js";
import { transcribe } from "./transcribe.js";
import { writeFeedback } from "./feedback.js";
import { ackMessage } from "./persona.js";

// Kết nối tới máy chủ Zalo ở xa có thể chậm: ưu tiên IPv4 và cho mỗi lần thử kết nối đủ thời gian.
dns.setDefaultResultOrder("ipv4first");
net.setDefaultAutoSelectFamilyAttemptTimeout(5000);

const app = express();
const VERIFY = process.env.ZALO_SITE_VERIFICATION || "";

// ---------- Trang chủ + xác thực tên miền với Zalo ----------
const verifyHtml = `<!DOCTYPE html><html><head><meta name="zalo-platform-site-verification" content="${VERIFY}" /></head><body>Tro ly Ms Elly dang hoat dong.</body></html>`;
app.get("/", (_req, res) => res.type("html").send(verifyHtml));
app.get(/^\/zalo_verifier.*\.html$/, (_req, res) => res.type("html").send(verifyHtml));
app.get("/health", (_req, res) => res.json({ ok: true }));

// ---------- Cấp quyền OA (chủ OA mở /zalo/connect một lần) ----------
const callbackUrl = (req) => `https://${req.get("host")}/zalo/callback`;
app.get("/zalo/connect", (req, res) => res.redirect(permissionUrl(callbackUrl(req))));
app.get("/zalo/callback", async (req, res) => {
  const page = (msg) => `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body style="font-family:sans-serif;padding:40px;font-size:20px">${msg}</body></html>`;
  try {
    if (!req.query.code) throw new Error("Không nhận được mã cấp quyền từ Zalo.");
    await exchangeAuthCode(String(req.query.code), String(req.query.state || ""));
    res.type("html").send(page("✅ Đã kết nối OA với Trợ lý Ms Elly. Chị có thể đóng trang này."));
  } catch (err) {
    console.error("[zalo/callback]", err);
    res.status(400).type("html").send(page("❌ Chưa kết nối được: " + String(err.message).replace(/[<>&]/g, "")));
  }
});

// ---------- Webhook ----------
app.post("/webhook", express.raw({ type: "*/*", limit: "2mb" }), (req, res) => {
  const raw = req.body.toString("utf8");
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return res.status(400).end();
  }
  if (!verifySignature(raw, req.headers, body)) {
    // Trả 200 để Zalo kiểm tra được đường dẫn, nhưng không xử lý gì.
    console.warn("Chữ ký webhook không hợp lệ, bỏ qua.");
    return res.status(200).json({ ok: true, ignored: true });
  }
  res.status(200).json({ ok: true }); // trả lời Zalo ngay, xử lý sau
  enqueue(() => handleEvent(body));
});

// ---------- Hàng đợi đơn giản: xử lý lần lượt, chống trùng ----------
const seen = new Set();
let chain = Promise.resolve();
function enqueue(job) {
  chain = chain.then(job).catch((e) => console.error("Lỗi xử lý sự kiện:", e));
}

const MEDIA_FOR_AI = new Set(["video", "audio"]);
const HOMEWORK_KINDS = new Set(["video", "audio", "image", "file", "link"]);
const HOMEWORK_TEXT = /(#\s*baitap|#\s*nopbai|nộp bài|nop bai)/i;

function nowVN() {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Ho_Chi_Minh", day: "2-digit", month: "2-digit", year: "numeric",
      hour: "2-digit", minute: "2-digit", hour12: false,
    }).formatToParts(new Date()).map((x) => [x.type, x.value]),
  );
  return `${p.day}/${p.month}/${p.year} ${p.hour}:${p.minute}`;
}

async function handleEvent(body) {
  const name = body.event_name || "";
  const group = name.match(/^user_send_group_(\w+)$/);
  const priv = name.match(/^user_send_(text|image|video|audio|file|link)$/);
  if (!group && !(priv && process.env.HANDLE_PRIVATE_CHAT !== "false")) return;

  const kind = (group || priv)[1];
  const msg = body.message || {};
  const msgId = msg.msg_id || `${body.sender?.id}-${body.timestamp}`;
  if (seen.has(msgId)) return;
  seen.add(msgId);
  if (seen.size > 2000) seen.clear();

  const isHomework = HOMEWORK_KINDS.has(kind) || (kind === "text" && HOMEWORK_TEXT.test(msg.text || ""));
  if (!isHomework) return;

  const userId = body.sender?.id;
  const groupId = group ? body.group_id || body.recipient?.id : "";
  const reply = (text) => (group ? sendGroupText(groupId, text) : sendUserText(userId, text));

  // Lớp và học sinh
  const zaloName = await getUserDisplayName(userId);
  let cls;
  if (group) cls = await getClassByGroup(groupId);
  const student = await getStudent(userId, cls?.name || "", zaloName);
  if (!group) cls = { name: student.className || "", address: "con", enabled: true };
  const assignment = await getCurrentAssignment(cls.name);

  const attachment = (msg.attachments || [])[0];
  const link = attachment?.payload?.url || attachment?.payload?.link || "";
  const base = {
    time: nowVN(),
    className: cls.name,
    studentName: student.fullName,
    userId,
    kind: { video: "Video", audio: "Ghi âm", image: "Ảnh", file: "File", link: "Link", text: "Tin nhắn" }[kind] || kind,
    assignmentTitle: assignment?.title || "",
    onTime: dueStatus(assignment),
    link: link || (kind === "text" ? msg.text : ""),
    groupId,
    msgId,
  };

  // Ảnh / file / link / tin nhắn nộp bài: chỉ ghi sổ + xác nhận
  if (!MEDIA_FOR_AI.has(kind)) {
    await logSubmission(base);
    if (cls.enabled && process.env.ACK_NON_VIDEO !== "false") await reply(ackMessage(student.callName));
    return;
  }

  // Video / ghi âm: nhận xét bằng AI
  if (!cls.enabled) {
    await logSubmission({ ...base, ghi_chu_cho_co: "Lớp đang Tắt trợ lý nhận xét – chỉ ghi sổ." });
    return;
  }

  let dir;
  try {
    const dl = await downloadToTemp(link);
    dir = dl.dir;
    const media = await prepareVideo(dl.file, dir, { withFrames: kind === "video" });
    const transcript = await transcribe(media.audioPath);
    const fb = await writeFeedback({
      student, cls, assignment, transcript, frames: media.frames, duration: media.duration,
    });
    await reply(fb.nhan_xet);
    await logSubmission({ ...base, ...fb, transcript: transcript.text.slice(0, 4000) });
  } catch (e) {
    console.error("Không nhận xét được video:", e);
    const ten = student.callName ? `${student.callName} ơi, ` : "";
    await reply(`${ten}cô đã nhận video của con rồi nhé. Cô sẽ xem kỹ và nhận xét cho con sau. 💛`).catch(() => {});
    await logSubmission({ ...base, can_co_xem: true, ghi_chu_cho_co: `Trợ lý chưa nhận xét được: ${e.message}`.slice(0, 500) });
  } finally {
    await cleanup(dir);
  }
}

const port = Number(process.env.PORT || 8080);
app.listen(port, () => console.log(`Trợ lý Ms Elly đang chạy ở cổng ${port}`));
