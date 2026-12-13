/**
 * Bilibili QR-code login and a local SESSDATA credential store for dsh-bilibili.
 *
 * Login flow adapted from Tsuk1ko/bilibili-qr-login (MIT) — endpoints, status
 * codes and the crossDomain credential parsing follow that project's usage;
 * see THIRD_PARTY_NOTICES.md.
 *
 * The QR code is rendered locally (qrcode package): the login URL carries the
 * qrcode_key, and anyone holding it could poll for the cookies after the user
 * confirms, so it must never be sent to a third-party QR image service.
 *
 * @module dsh-bilibili/login
 */
import { createHash } from "node:crypto";
import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import QRCode from "qrcode";
import { normalizeCredential, writePrivateJson } from "./state.js";

const PASSPORT_BASE = "https://passport.bilibili.com/x/passport-login/web";
const HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
    "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  Origin: "https://www.bilibili.com",
  Referer: "https://www.bilibili.com/",
};

function qrImagePath(directory, key) {
  return join(directory, "login-qr-" + createHash("sha256").update(String(key)).digest("hex") + ".png");
}

async function cleanupExpiredQrImages(directory) {
  for (const name of await readdir(directory)) {
    if (!/^login-qr-[a-f0-9]{64}\.png$/.test(name)) continue;
    const path = join(directory, name);
    const info = await stat(path).catch(() => null);
    if (info?.isFile() && Date.now() - info.mtimeMs > 180_000) await rm(path, { force: true }).catch(() => {});
  }
}

async function passportRequest(endpoint, signal) {
  const timeout = AbortSignal.timeout(12_000);
  const resp = await fetch(PASSPORT_BASE + endpoint, {
    headers: HEADERS,
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const json = await resp.json().catch((error) => {
    if (signal?.aborted) throw error;
    return {};
  });
  return { resp, json };
}

/** Generate a login QR code locally: scan URL, a text (Unicode block) rendering and a local PNG path. */
export async function startQrLogin(store, signal) {
  const { json } = await passportRequest("/qrcode/generate?source=main-fe-header", signal);
  if (json.code !== 0) throw new Error("二维码生成失败：" + (json.message ?? json.code));
  const url = json.data?.url ?? "";
  const key = json.data?.qrcode_key ?? "";
  if (typeof url !== "string" || typeof key !== "string" || !url || !key) {
    throw new Error("二维码接口返回异常（无 url / qrcode_key）");
  }
  const target = new URL(url);
  if (target.protocol !== "https:" || !/(^|\.)bilibili\.com$/.test(target.hostname) || target.username || target.password) {
    throw new Error("二维码接口返回了无效的 B 站链接");
  }
  const qrText = await QRCode.toString(url, { type: "utf8", margin: 2 });
  let savedPath = "";
  try {
    await mkdir(store.directory, { mode: 0o700, recursive: true });
    await cleanupExpiredQrImages(store.directory);
    const image = await QRCode.toBuffer(url, { margin: 2, width: 320 });
    const path = qrImagePath(store.directory, key);
    await writeFile(path, image, { mode: 0o600, flag: "wx" });
    savedPath = path;
  } catch {
    // local PNG save is best-effort; the text rendering still works
  }
  return {
    qrcode_key: key,
    login_url: url,
    qr_text: qrText,
    qr_image_path: savedPath,
  };
}

/** Try to decode a percent-encoded string without throwing. */
function safeDecode(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/**
 * Extract credentials from the success payload: the classic crossDomain URL,
 * possibly nested inside another redirect param (new account.bilibili.com flow).
 * Returns null when no SESSDATA can be found anywhere.
 */
function findTokens(urlText) {
  const queue = [String(urlText ?? "")];
  const seen = new Set();
  while (queue.length > 0) {
    const candidate = queue.shift();
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    let parsed;
    try {
      parsed = new URL(candidate);
    } catch {
      continue;
    }
    const sessdata = parsed.searchParams.get("SESSDATA");
    if (sessdata) {
      return {
        sessdata,
        dedeuserid: parsed.searchParams.get("DedeUserID") ?? "",
      };
    }
    for (const value of parsed.searchParams.values()) {
      const decoded = safeDecode(value);
      if (/crossDomain|SESSDATA|passport/i.test(decoded)) queue.push(decoded);
    }
  }
  return null;
}

/** Extract cookie pairs (name=value) from Set-Cookie header lines. */
function parseSetCookies(setCookies) {
  const jar = Object.create(null);
  for (const line of Array.isArray(setCookies) ? setCookies : []) {
    const first = String(line).split(";")[0];
    const eq = first.indexOf("=");
    if (eq <= 0) continue;
    jar[first.slice(0, eq).trim()] = first.slice(eq + 1).trim();
  }
  return jar;
}

/**
 * Poll the QR login status once. On success, saves credentials locally and
 * returns status "success" (never the raw cookie).
 */
export async function pollQrLogin(store, qrcodeKey, signal) {
  const { resp, json } = await passportRequest(
    "/qrcode/poll?qrcode_key=" + encodeURIComponent(String(qrcodeKey)) + "&source=main-fe-header",
    signal,
  );
  const setCookies = typeof resp.headers?.getSetCookie === "function" ? resp.headers.getSetCookie() : [];
  const map = { 86101: "waiting", 86090: "scanned", 86038: "expired" };
  const removeQr = () => rm(qrImagePath(store.directory, qrcodeKey), { force: true }).catch(() => {});
  // the outer code can carry the status directly (e.g. 86038 expired)
  if (json.code !== 0) {
    if (json.code === 86038) await removeQr();
    return { status: map[json.code] ?? "error", code: json.code ?? -1, message: json.message ?? "" };
  }
  const data = json.data ?? {};
  if (data.code === 0) {
    // tokens usually arrive in the crossDomain redirect URL, possibly nested;
    // fall back to Set-Cookie headers of the poll response itself
    let creds = findTokens(data.url);
    if (!creds?.sessdata) {
      const jar = parseSetCookies(setCookies);
      if (jar.SESSDATA) {
        creds = { sessdata: jar.SESSDATA, dedeuserid: jar.DedeUserID ?? "" };
      }
    }
    const credential = normalizeCredential(creds?.sessdata, creds?.dedeuserid);
    if (!credential) {
      try {
        // shape only: the payload can still carry refresh_token or partial cookies
        await writePrivateJson(
          join(store.directory, "login-qr-debug.json"),
          {
            code: json.code,
            data_keys: Object.keys(data),
            url_host: (() => { try { return new URL(String(data.url)).host; } catch { return ""; } })(),
            set_cookie_names: setCookies.map((c) => String(c).split("=")[0]),
          },
        );
      } catch {
        // debug dump is best-effort
      }
      await removeQr();
      return { status: "error", code: 0, message: "登录成功，但响应中没有可用的凭证" };
    }
    signal?.throwIfAborted();
    try {
      await store.write(credential);
    } catch {
      return { status: "error", code: 0, message: "无法保存共享登录，请检查 DSH 主目录权限" };
    }
    await removeQr();
    return { status: "success", code: 0, dedeuserid: credential.dedeuserid, saved: true, message: "" };
  }
  if (data.code === 86038) await removeQr();
  return { status: map[data.code] ?? "error", code: data.code ?? -1, message: data.message ?? "" };
}
