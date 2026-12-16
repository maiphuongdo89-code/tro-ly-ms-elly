// Kết nối Zalo Official Account: kiểm tra chữ ký webhook, làm mới token, gửi tin nhắn.
import crypto from "node:crypto";
import { getSetting, setSetting } from "./sheets.js";

const OA_API = "https://openapi.zalo.me";
const TOKEN_URL = "https://oauth.zaloapp.com/v4/oa/access_token";

let cachedToken = null; // { token, expiresAt }
let refreshing = null;

/**
 * Zalo ký webhook bằng header X-ZEvent-Signature: "mac=<sha256 hex>"
 * với mac = sha256(app_id + rawBody + timestamp + oaSecretKey).
 */
export function verifySignature(rawBody, headers, body) {
  if (process.env.SKIP_SIGNATURE_CHECK === "true") return true;
  const header = headers["x-zevent-signature"] || "";
  const given = header.replace(/^mac=/, "").trim();
  const secret = process.env.ZALO_OA_SECRET_KEY;
  if (!given || !secret) return false;
  const appId = body.app_id ?? process.env.ZALO_APP_ID;
  const expected = crypto
    .createHash("sha256")
    .update(`${appId}${rawBody}${body.timestamp}${secret}`)
    .digest("hex");
  const a = Buffer.from(given, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function refreshAccessToken() {
  // Refresh token chỉ dùng được 1 lần; token mới được lưu lại vào tab "Hệ thống".
  const refreshToken = (await getSetting("zalo_refresh_token")) || process.env.ZALO_REFRESH_TOKEN;
  if (!refreshToken) throw new Error("Chưa có Zalo refresh token (tab Hệ thống hoặc biến ZALO_REFRESH_TOKEN).");
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      secret_key: process.env.ZALO_APP_SECRET,
    },
    body: new URLSearchParams({
      refresh_token: refreshToken,
      app_id: process.env.ZALO_APP_ID,
      grant_type: "refresh_token",
    }),
  });
  const data = await res.json();
  if (!data.access_token) {
    throw new Error(`Làm mới token Zalo thất bại: ${JSON.stringify(data)}`);
  }
  const expiresAt = Date.now() + (Number(data.expires_in || 90000) - 600) * 1000;
  cachedToken = { token: data.access_token, expiresAt };
  await setSetting("zalo_refresh_token", data.refresh_token);
  await setSetting("zalo_access_token_het_han", new Date(expiresAt).toISOString());
  return data.access_token;
}

export async function getAccessToken() {
  if (cachedToken && cachedToken.expiresAt > Date.now()) return cachedToken.token;
  // Tránh làm mới 2 lần cùng lúc (refresh token chỉ dùng 1 lần).
  if (!refreshing) refreshing = refreshAccessToken().finally(() => (refreshing = null));
  return refreshing;
}

async function oaPost(path, payload) {
  const token = await getAccessToken();
  const res = await fetch(`${OA_API}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", access_token: token },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (data.error && data.error !== 0) {
    if (data.error === -216 || data.error === -124) cachedToken = null; // token hết hạn
    throw new Error(`Zalo API ${path} lỗi: ${JSON.stringify(data)}`);
  }
  return data;
}

async function oaGet(path, params) {
  const token = await getAccessToken();
  const url = new URL(`${OA_API}${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, typeof v === "string" ? v : JSON.stringify(v));
  const res = await fetch(url, { headers: { access_token: token } });
  return res.json().catch(() => ({}));
}

// Zalo giới hạn 2000 ký tự mỗi tin nhắn.
function clip(text) {
  return text.length > 1900 ? text.slice(0, 1900) + "…" : text;
}

export function sendGroupText(groupId, text) {
  return oaPost("/v3.0/oa/group/message", {
    recipient: { group_id: groupId },
    message: { text: clip(text) },
  });
}

export function sendUserText(userId, text) {
  return oaPost("/v3.0/oa/message/cs", {
    recipient: { user_id: userId },
    message: { text: clip(text) },
  });
}

/** Thử lấy tên hiển thị Zalo của người gửi (chỉ có khi người đó đã quan tâm OA). */
export async function getUserDisplayName(userId) {
  try {
    const data = await oaGet("/v3.0/oa/user/detail", { data: { user_id: userId } });
    return data?.data?.display_name || "";
  } catch {
    return "";
  }
}

// ---------- Cấp quyền OA cho ứng dụng (chỉ làm 1 lần, sau đó tự làm mới) ----------
// Mã PKCE được suy ra từ App Secret nên không cần thêm biến môi trường nào.
const b64url = (buf) => buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

function pkce() {
  const secret = process.env.ZALO_APP_SECRET || "";
  const verifier = b64url(crypto.createHash("sha256").update(`pkce:${secret}`).digest()).slice(0, 43);
  const challenge = b64url(crypto.createHash("sha256").update(verifier).digest());
  const state = b64url(crypto.createHmac("sha256", secret).update("ms-elly-connect").digest()).slice(0, 16);
  return { verifier, challenge, state };
}

/** Đường dẫn để chủ OA bấm đồng ý cấp quyền. */
export function permissionUrl(redirectUri) {
  const { challenge, state } = pkce();
  const url = new URL("https://oauth.zaloapp.com/v4/oa/permission");
  url.searchParams.set("app_id", process.env.ZALO_APP_ID);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("state", state);
  return url.toString();
}

/** Đổi mã cấp quyền lấy token và lưu refresh token vào Sheet. */
export async function exchangeAuthCode(code, state) {
  const p = pkce();
  if (state !== p.state) throw new Error("Sai state, hãy bấm lại đường dẫn /zalo/connect.");
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      secret_key: process.env.ZALO_APP_SECRET,
    },
    body: new URLSearchParams({
      code,
      app_id: process.env.ZALO_APP_ID,
      grant_type: "authorization_code",
      code_verifier: p.verifier,
    }),
  });
  const data = await res.json();
  if (!data.access_token || !data.refresh_token) {
    throw new Error(`Đổi mã cấp quyền thất bại: ${JSON.stringify(data)}`);
  }
  const expiresAt = Date.now() + (Number(data.expires_in || 90000) - 600) * 1000;
  cachedToken = { token: data.access_token, expiresAt };
  await setSetting("zalo_refresh_token", data.refresh_token);
  await setSetting("zalo_access_token_het_han", new Date(expiresAt).toISOString());
}
