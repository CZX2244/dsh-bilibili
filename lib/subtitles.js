import { webUrl, apiGet, getWbiSignedParams } from "./api.js";
import { requestSignal, REQUEST_TIMEOUT_MS } from "./request.js";

export const emptySubtitle = (note) => ({ source: "none", text: "", segments: [], total_segments: 0, note });

/** Parse a downloaded Bilibili subtitle JSON body into segments + joined text. */
export function parseSubtitleBody(body) {
  const segments = [];
  for (const item of Array.isArray(body?.body) ? body.body : []) {
    const text = String(item?.content ?? "").trim();
    if (!text || item.from == null || item.to == null || String(item.from).trim() === "" || String(item.to).trim() === "") continue;
    const start = Number(item.from);
    const end = Number(item.to);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start) continue;
    segments.push({ start, end, text });
  }
  segments.sort((a, b) => a.start - b.start);
  return { segments, text: segments.map((item) => item.text).join("\n") };
}

/** Parse Bilibili player/v2 view_points into sorted chapter entries. */
export function parseViewPoints(points) {
  if (!Array.isArray(points)) return [];
  return points
    .map((p) => {
      if (p?.from == null || !String(p.from).trim()) return null;
      const start = Number(p.from);
      const end = Number(p?.to);
      const title = String(p?.content ?? "").trim();
      if (!title || !Number.isFinite(start) || start < 0) return null;
      return { start, end: Number.isFinite(end) && end >= start ? end : start, title };
    })
    .filter(Boolean)
    .sort((a, b) => a.start - b.start);
}
export async function getSubtitle(session, bvid, cid) {
  // WBI-signed endpoint first: returns stable subtitle_url (incl. ai-zh tracks).
  // The plain player/v2 response is flaky for logged-in sessions.
  let data = { code: -1 };
  const signed = await getWbiSignedParams(session, { bvid, cid });
  if (signed) data = await apiGet(session, "/x/player/wbi/v2", signed);
  if (data.code !== 0) data = await apiGet(session, "/x/player/v2", { bvid, cid });
  if (data.code !== 0) return { ...emptySubtitle("subtitle list failed: " + (data.message ?? "")), chapters: [] };
  const chapters = parseViewPoints(data.data?.view_points);
  const subtitles = data.data?.subtitle?.subtitles ?? [];
  if (!Array.isArray(subtitles) || subtitles.length === 0) {
    const note = data.data?.need_login_subtitle === true
      ? "video has subtitles but they require login — use bilibili_login in an interactive session"
      : "video has no subtitle track (transcript unavailable)";
    return { ...emptySubtitle(note), chapters };
  }
  // prefer Chinese, fall back to the first track
  const tracks = subtitles.map((track) => ({ track, url: webUrl(track?.subtitle_url) })).filter(({ url }) => url);
  const chosen = tracks.find(({ track }) => String(track.lan ?? "").includes("zh")) ?? tracks[0];
  if (!chosen) return { ...emptySubtitle("subtitle list present but URL missing or invalid"), chapters };
  let body;
  try {
    const resp = await fetch(chosen.url, {
      headers: session.publicHeaders,
      signal: requestSignal(session.signal, REQUEST_TIMEOUT_MS),
    });
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => {});
      return { ...emptySubtitle("subtitle download HTTP " + resp.status), chapters };
    }
    body = await resp.json();
  } catch (error) {
    if (session.signal?.aborted) throw error;
    return { ...emptySubtitle("subtitle download failed: " + (error?.message ?? error)), chapters };
  }
  const parsed = parseSubtitleBody(body);
  if (!parsed.segments.length) return { ...emptySubtitle("subtitle file has no usable segments"), chapters };
  return {
    source: "subtitle",
    language: chosen.track.lan_name ?? chosen.track.lan ?? "unknown",
    text: parsed.text,
    segments: parsed.segments,
    total_segments: parsed.segments.length,
    note: "",
    chapters,
  };
}
