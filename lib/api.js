import { createHash } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { requestSignal, REQUEST_TIMEOUT_MS } from "./request.js";
import { pickDanmakuPeaks } from "./danmaku.js";

const API_BASE = "https://api.bilibili.com";
const MAX_RETRIES = 2;

/** Minimal XML entity decode for danmaku text. */
function decodeXml(text) {
  return String(text)
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '\"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&#(\d+);/g, (_m, code) => {
      try { return String.fromCodePoint(Number(code)); } catch { return ""; }
    });
}

export function webUrl(value) {
  try {
    const url = new URL(String(value).startsWith("//") ? "https:" + value : value);
    if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password) return url;
  } catch { /* malformed URL */ }
  return null;
}

function videoUrl(value) {
  const text = String(value ?? "").trim();
  return webUrl(/^(?:[\w-]+\.)*(?:bilibili\.com|b23\.tv)\//i.test(text) ? "https://" + text : text);
}

function parseVideoUrl(url) {
  if (!url || url.port || !/(^|\.)bilibili\.com$/.test(url.hostname)) return null;
  const match = /^\/video\/(BV[0-9A-Za-z]{10})\/?$/.exec(url.pathname);
  return match ? { bvid: match[1], page: url.searchParams.get("p") } : null;
}

/** Extract a BV id from a Bilibili video URL or a bare BV id. */
export function parseBvid(value) {
  const text = String(value ?? "").trim();
  return /^BV[0-9A-Za-z]{10}$/.test(text) ? text : parseVideoUrl(videoUrl(text))?.bvid;
}

export async function apiGet(session, endpoint, params) {
  const target = new URL(API_BASE + endpoint);
  if (params) {
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null) target.searchParams.set(key, String(value));
    }
  }
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    let resp;
    try {
      resp = await fetch(target, {
        headers: session.apiHeaders,
        redirect: "error",
        signal: requestSignal(session.signal, REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      if (session.signal?.aborted) throw error; // caller cancelled
      if (attempt < MAX_RETRIES) { await wait(2 ** (attempt + 1) * 1000, undefined, { signal: session.signal }); continue; }
      return { code: -1, message: "request failed: " + (error?.message ?? error) };
    }
    if (resp.status === 412 && attempt < MAX_RETRIES) {
      await resp.body?.cancel().catch(() => {});
      await wait(2 ** (attempt + 1) * 1000, undefined, { signal: session.signal });
      continue;
    }
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => {});
      return { code: -1, message: "HTTP " + resp.status };
    }
    try { return await resp.json(); } catch {
      session.signal?.throwIfAborted();
      return { code: -1, message: "invalid json response" };
    }
  }
  return { code: -1, message: "max retries exceeded" };
}

async function resolveShortLink(session, url) {
  let current = url;
  let page = current.searchParams.get("p");
  for (let hop = 0; hop < 5 && current?.hostname === "b23.tv" && !current.port; hop++) {
    try {
      const resp = await fetch(current, {
        headers: session.publicHeaders,
        redirect: "manual",
        signal: requestSignal(session.signal, REQUEST_TIMEOUT_MS),
      });
      const location = resp.headers.get("location");
      await resp.body?.cancel().catch(() => {});
      if (resp.status < 300 || resp.status >= 400 || !location) break;
      current = webUrl(new URL(location, current));
      const target = parseVideoUrl(current);
      if (target) return { ...target, page: target.page ?? page };
      page = current?.searchParams.get("p") ?? page;
    } catch {
      session.signal?.throwIfAborted();
      break;
    }
  }
  return null;
}

async function getVideoInfo(session, bvid, pageNumber) {
  const data = await apiGet(session, "/x/web-interface/view", { bvid });
  if (data.code !== 0) throw new Error("video info failed: " + (data.message ?? "unknown"));
  const d = data.data ?? {};
  const stat = d.stat ?? {};
  const pages = Array.isArray(d.pages) && d.pages.length ? d.pages : [];
  const part = pages.find((page, i) => Number(page?.page ?? i + 1) === pageNumber);
  if ((pages.length && !part) || (!pages.length && pageNumber !== 1)) {
    throw new Error("video has no part P" + pageNumber + " (" + (pages.length || 1) + " available)");
  }
  const cid = Number(part?.cid ?? (pageNumber === 1 ? d.cid : 0));
  if (!Number.isSafeInteger(cid) || cid <= 0) throw new Error("video part has no valid CID");
  return {
    title: d.title ?? "",
    description: d.desc ?? "",
    uploader: {
      name: d.owner?.name ?? "",
      mid: d.owner?.mid ?? 0,
      face: d.owner?.face ?? "",
    },
    duration: Math.max(0, Number(part?.duration ?? d.duration) || 0),
    pubdate: d.pubdate ?? 0,
    cover: d.pic ?? "",
    category: d.tname || d.tname_v2 || "",
    url: "https://www.bilibili.com/video/" + bvid + (pageNumber > 1 ? "?p=" + pageNumber : ""),
    pages: pages.length || 1,
    page: pageNumber,
    part_title: part?.part ?? "",
    cid,
    aid: d.aid ?? 0,
    stats: {
      views: stat.view ?? 0,
      likes: stat.like ?? 0,
      coins: stat.coin ?? 0,
      favorites: stat.favorite ?? 0,
      shares: stat.share ?? 0,
      comments: stat.reply ?? 0,
      danmaku: stat.danmaku ?? 0,
    },
  };
}

/* ---------- WBI signing (Bilibili web API) ---------- */

const WBI_MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
  33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40,
  61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11,
  36, 20, 34, 44, 52,
];

function wbiMixinKey(orig) {
  return WBI_MIXIN_KEY_ENC_TAB.map((n) => orig[n]).join("").slice(0, 32);
}

function wbiMd5(text) {
  return createHash("md5").update(text).digest("hex");
}

/** Fetch the per-account WBI key pair (cached per session). */
async function getWbiKeys(session) {
  if (session._wbiKeys) return session._wbiKeys;
  try {
    const nav = await apiGet(session, "/x/web-interface/nav");
    const img = nav.data?.wbi_img?.img_url ?? "";
    const sub = nav.data?.wbi_img?.sub_url ?? "";
    const imgKey = img.slice(img.lastIndexOf("/") + 1).split(".")[0];
    const subKey = sub.slice(sub.lastIndexOf("/") + 1).split(".")[0];
    if (!imgKey || !subKey) return undefined;
    session._wbiKeys = { imgKey, subKey };
    return session._wbiKeys;
  } catch {
    session.signal?.throwIfAborted();
    return undefined;
  }
}

/** Sign plain params with WBI (wts + w_rid) for wbi endpoints. */
export async function getWbiSignedParams(session, params) {
  const keys = await getWbiKeys(session);
  if (!keys) return undefined;
  const mixin = wbiMixinKey(keys.imgKey + keys.subKey);
  const withTs = { ...params, wts: Math.round(Date.now() / 1000) };
  const query = Object.keys(withTs)
    .sort()
    .map(
      (k) =>
        encodeURIComponent(k) +
        "=" +
        encodeURIComponent(String(withTs[k]).replace(/[!'()*]/g, "")),
    )
    .join("&");
  return { ...withTs, w_rid: wbiMd5(query + mixin) };
}

// One extraction can need both DASH audio (ASR) and video (frames). Reuse
// the successful response for this request only. Stream URLs expire.
async function playInfo(session, bvid, cid, quality) {
  const key = [bvid, cid, quality].join(":");
  if (session.play?.key === key) return session.play.data;
  const data = await apiGet(session, "/x/player/playurl", {
    bvid, cid, qn: quality, fnval: 16,
  });
  if (data.code === 0) session.play = { key, data };
  return data;
}

export async function getAudioUrl(session, bvid, cid, quality = 32) {
  const data = await playInfo(session, bvid, cid, quality);
  if (data.code !== 0) return undefined;
  const dashAudio = data.data?.dash?.audio;
  if (Array.isArray(dashAudio) && dashAudio.length > 0) {
    return dashAudio.map((item) => webUrl(item?.baseUrl ?? item?.base_url)).find(Boolean)?.href;
  }
  return undefined;
}

export const emptyComments = (note) => ({ total: 0, fetched: 0, comments: [], note });

export async function getComments(session, aid, pageSize) {
  const data = await apiGet(session, "/x/v2/reply", {
    type: 1, oid: aid, pn: 1, ps: pageSize, sort: 1,
  });
  if (data.code !== 0) return emptyComments("comments failed: " + (data.message ?? ""));
  const page = data.data?.page ?? {};
  const replies = Array.isArray(data.data?.replies) ? data.data.replies : [];
  const comments = [];
  for (const reply of replies.slice(0, pageSize)) {
    if (!reply || typeof reply !== "object") continue;
    const subReplies = (Array.isArray(reply.replies) ? reply.replies : []).filter(Boolean).slice(0, 5).map((sub) => ({
      user: sub.member?.uname ?? "",
      content: sub.content?.message ?? "",
      likes: sub.like ?? 0,
    }));
    comments.push({
      user: reply.member?.uname ?? "",
      content: reply.content?.message ?? "",
      likes: reply.like ?? 0,
      ctime: reply.ctime ?? 0,
      replies: subReplies,
    });
  }
  return { total: page.count ?? 0, fetched: comments.length, comments, note: "" };
}

export const emptyDanmaku = (note) => ({ total: 0, top_messages: [], samples: [], note });

export async function getDanmaku(session, cid) {
  let xml;
  try {
    const resp = await fetch("https://comment.bilibili.com/" + cid + ".xml", {
      headers: session.publicHeaders,
      signal: requestSignal(session.signal, REQUEST_TIMEOUT_MS),
    });
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => {});
      return emptyDanmaku("danmaku HTTP " + resp.status);
    }
    xml = await resp.text();
  } catch (error) {
    if (session.signal?.aborted) throw error;
    return emptyDanmaku("danmaku failed: " + (error?.message ?? error));
  }
  const entries = [];
  const pattern = /<d p="([^"]*)">([\s\S]*?)<\/d>/g;
  let match;
  while ((match = pattern.exec(xml)) !== null) {
    const parts = match[1].split(",");
    const time = Number.parseFloat(parts[0]);
    if (!Number.isFinite(time) || time < 0) continue;
    const text = decodeXml(match[2]).trim();
    if (!text) continue;
    entries.push({ time: Math.round(time * 10) / 10, text });
  }
  entries.sort((a, b) => a.time - b.time);
  const counter = new Map();
  for (const entry of entries) counter.set(entry.text, (counter.get(entry.text) ?? 0) + 1);
  const topMessages = [...counter.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 30)
    .map(([text, count]) => ({ text, count }));
  return {
    total: entries.length,
    top_messages: topMessages,
    samples: entries.slice(0, 200),
    timeline_samples: pickDanmakuPeaks(entries),
    note: "",
  };
}

export async function getStreamUrl(session, bvid, cid, quality = 32) {
  const data = await playInfo(session, bvid, cid, quality);
  if (data.code !== 0) return undefined;
  const durl = data.data?.durl;
  if (Array.isArray(durl) && durl.length === 1) {
    const url = webUrl(durl[0]?.url);
    if (url) return url.href;
  }
  const dashVideo = data.data?.dash?.video;
  if (Array.isArray(dashVideo) && dashVideo.length > 0) {
    const valid = dashVideo.map((item) => ({ id: Number(item?.id) || 0, url: webUrl(item?.baseUrl ?? item?.base_url) }))
      .filter(({ url }) => url).sort((a, b) => b.id - a.id);
    return (valid.find((candidate) => candidate.id <= quality) ?? valid.at(-1))?.url.href;
  }
  return undefined;
}

export async function resolveVideo(session, url) {
  const parsedUrl = videoUrl(url);
  let target = parseVideoUrl(parsedUrl);
  if (!target && parsedUrl?.hostname === "b23.tv") target = await resolveShortLink(session, parsedUrl);
  if (!target && /^BV[0-9A-Za-z]{10}$/.test(String(url ?? "").trim())) target = { bvid: String(url).trim(), page: null };
  if (!target) return { success: false, error: "cannot parse a Bilibili video id from the url" };
  const { bvid, page } = target;
  const pageNumber = page === null ? 1 : Number(page);
  if (page !== null && (!/^\d+$/.test(page) || !Number.isSafeInteger(pageNumber) || pageNumber < 1)) {
    return { success: false, error: "invalid Bilibili part number (p must be a positive integer)", bvid };
  }

  let info;
  try {
    info = await getVideoInfo(session, bvid, pageNumber);
  } catch (error) {
    if (session.signal?.aborted) throw error;
    return { success: false, error: String(error?.message ?? error), bvid };
  }
  return { success: true, info, bvid };
}
