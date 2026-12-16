// Đọc / ghi Google Sheet "Sổ bài tập Elly English".
import { google } from "googleapis";

export const TAB = {
  NOP_BAI: "Nộp bài",
  LOP: "Lớp",
  HOC_SINH: "Học sinh",
  BAI_TAP: "Bài tập",
  HE_THONG: "Hệ thống",
};

let sheetsApi = null;
function api() {
  if (sheetsApi) return sheetsApi;
  const creds = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON || "{}");
  const auth = new google.auth.GoogleAuth({
    credentials: creds,
    scopes: ["https://www.googleapis.com/auth/spreadsheets"],
  });
  sheetsApi = google.sheets({ version: "v4", auth });
  return sheetsApi;
}
const SHEET_ID = () => process.env.SHEET_ID;

async function readTab(tab) {
  const res = await api().spreadsheets.values.get({ spreadsheetId: SHEET_ID(), range: `'${tab}'!A2:Z` });
  return res.data.values || [];
}

async function appendRow(tab, row) {
  await api().spreadsheets.values.append({
    spreadsheetId: SHEET_ID(),
    range: `'${tab}'!A1`,
    valueInputOption: "USER_ENTERED",
    insertDataOption: "INSERT_ROWS",
    requestBody: { values: [row] },
  });
}

// ---- Bộ nhớ đệm 3 phút cho các tab ít thay đổi ----
const cache = new Map();
async function cachedTab(tab) {
  const hit = cache.get(tab);
  if (hit && hit.at > Date.now() - 180_000) return hit.rows;
  const rows = await readTab(tab);
  cache.set(tab, { at: Date.now(), rows });
  return rows;
}
const clean = (s) => String(s ?? "").trim();
// Dấu ' ở đầu giúp Google Sheet giữ nguyên chữ (mã Zalo dài không bị đổi thành số, chữ bắt đầu bằng = không thành công thức).
const txt = (v) => (v === undefined || v === null || v === "" ? "" : `'${v}`);

// ---- Tab Hệ thống: lưu token Zalo ----
export async function getSetting(key) {
  const rows = await readTab(TAB.HE_THONG);
  const row = rows.find((r) => clean(r[0]) === key);
  return row ? clean(row[1]) : "";
}

export async function setSetting(key, value) {
  const rows = await readTab(TAB.HE_THONG);
  const idx = rows.findIndex((r) => clean(r[0]) === key);
  if (idx === -1) return appendRow(TAB.HE_THONG, [key, value]);
  await api().spreadsheets.values.update({
    spreadsheetId: SHEET_ID(),
    range: `'${TAB.HE_THONG}'!B${idx + 2}`,
    valueInputOption: "RAW",
    requestBody: { values: [[value]] },
  });
}

// ---- Tab Lớp: Mã nhóm Zalo | Tên lớp | Trình độ | Xưng hô | Trợ lý nhận xét ----
export async function getClassByGroup(groupId) {
  const rows = await cachedTab(TAB.LOP);
  const r = rows.find((x) => clean(x[0]) === groupId);
  if (!r) {
    // Nhóm mới: tự thêm 1 dòng để cô Elly điền tên lớp. Mặc định TẮT nhận xét cho đến khi cô bật.
    await appendRow(TAB.LOP, [txt(groupId), "(Lớp mới - cô điền tên)", "", "con", "Tắt"]);
    cache.delete(TAB.LOP);
    return { groupId, name: "", level: "", address: "con", enabled: false };
  }
  return {
    groupId,
    name: clean(r[1]),
    level: clean(r[2]),
    address: clean(r[3]) || "con",
    enabled: /^(bật|bat|on|true|có|co|x)$/i.test(clean(r[4])),
  };
}

// ---- Tab Học sinh: Zalo ID | Họ tên | Lớp | Tên gọi trong nhận xét | Ghi chú ----
export async function getStudent(userId, className, zaloName) {
  const rows = await cachedTab(TAB.HOC_SINH);
  const r = rows.find((x) => clean(x[0]) === userId);
  if (r) {
    return {
      userId,
      fullName: clean(r[1]) || zaloName,
      callName: clean(r[3]) || clean(r[1]) || zaloName,
      className: clean(r[2]) || className,
    };
  }
  // Học sinh chưa có trong danh sách: tự thêm để cô điền họ tên.
  await appendRow(TAB.HOC_SINH, [txt(userId), zaloName || "(chưa rõ tên)", className, "", "Tự thêm bởi trợ lý"]);
  cache.delete(TAB.HOC_SINH);
  return { userId, fullName: zaloName, callName: zaloName, className };
}

// ---- Tab Bài tập: Lớp | Ngày giao | Hạn nộp | Tên bài | Yêu cầu bài nói | Cô muốn nhấn mạnh ----
function parseVnDate(s) {
  const m = clean(s).match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (!m) return null;
  return new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1]));
}

/** Bài tập mới nhất đã giao cho lớp (ngày giao <= hôm nay). */
export async function getCurrentAssignment(className) {
  if (!className) return null;
  const rows = await cachedTab(TAB.BAI_TAP);
  const today = new Date();
  const list = rows
    .filter((r) => clean(r[0]).toLowerCase() === className.toLowerCase())
    .map((r) => ({
      assigned: parseVnDate(r[1]),
      due: parseVnDate(r[2]),
      title: clean(r[3]),
      task: clean(r[4]),
      focus: clean(r[5]),
    }))
    .filter((a) => a.assigned && a.assigned <= today)
    .sort((a, b) => b.assigned - a.assigned);
  return list[0] || null;
}

// ---- Tab Nộp bài ----
export async function logSubmission(s) {
  const scores = [s.phat_am, s.luu_loat, s.tu_vung_ngu_phap, s.noi_dung, s.tu_tin].filter((x) => Number(x) > 0);
  const avg = scores.length ? Math.round((scores.reduce((a, b) => a + b, 0) / scores.length) * 10) / 10 : "";
  await appendRow(TAB.NOP_BAI, [
    s.time,
    txt(s.className),
    txt(s.studentName),
    txt(s.userId),
    s.kind,
    txt(s.assignmentTitle),
    s.onTime ?? "",
    s.phat_am ?? "",
    s.luu_loat ?? "",
    s.tu_vung_ngu_phap ?? "",
    s.noi_dung ?? "",
    s.tu_tin ?? "",
    avg,
    txt(s.diem_manh),
    txt(s.can_cai_thien),
    txt(s.nhan_xet),
    s.can_co_xem ? "CẦN XEM" : "",
    txt(s.ghi_chu_cho_co),
    txt(s.link),
    txt(s.transcript),
    txt(s.groupId),
    txt(s.msgId),
  ]);
}

export function dueStatus(assignment, now = new Date()) {
  if (!assignment?.due) return "";
  const endOfDue = new Date(assignment.due);
  endOfDue.setHours(23, 59, 59);
  return now <= endOfDue ? "Đúng hạn" : "Nộp muộn";
}
