import { createHash } from "node:crypto";
import { formatTime } from "./keyframes.js";

export const TRANSCRIPT_CAP = 24000;

/**
 * 为文稿补充紧凑时间锚点（首句必标，其后每隔 intervalSeconds 标一次，
 * 检测到 >= silentGapSeconds 的字幕空档时标出 [MM:SS · 字幕空档 Ns]）。
 */
export function formatTranscriptWithTimestamps(segments, text, { intervalSeconds = 15, silentGapSeconds = 4 } = {}) {
  const fallback = String(text ?? "");
  if (!Array.isArray(segments) || segments.length === 0) return fallback;
  const valid = [];
  for (const seg of segments) {
    const segText = String(seg?.text ?? "").trim();
    if (seg?.start == null || !String(seg.start).trim()) continue;
    const rawStart = Number(seg.start);
    if (!segText || !Number.isFinite(rawStart) || rawStart < 0) continue;
    const start = rawStart;
    const rawEnd = Number(seg?.end);
    const end = Number.isFinite(rawEnd) && rawEnd >= start ? rawEnd : start;
    valid.push({ start, end, text: segText });
  }
  valid.sort((a, b) => a.start - b.start);
  if (valid.length === 0) return fallback;
  if (valid.length === 1 && valid[0].start === 0 && valid[0].end === 0) return fallback || valid[0].text;

  const blocks = [];
  let currentLabel = "";
  let currentPieces = [];
  let lastStamp = -Infinity;
  let prevEnd = null;

  for (const seg of valid) {
    const gap = prevEnd !== null ? seg.start - prevEnd : 0;
    const hasSilentGap = prevEnd !== null && gap >= silentGapSeconds;
    if (lastStamp === -Infinity || hasSilentGap || seg.start - lastStamp >= intervalSeconds) {
      if (currentPieces.length > 0) blocks.push(currentLabel + " " + currentPieces.join(" "));
      currentLabel = hasSilentGap
        ? "[" + formatTime(seg.start) + " · 字幕空档 " + Math.round(gap) + "s]"
        : "[" + formatTime(seg.start) + "]";
      currentPieces = [seg.text];
      lastStamp = seg.start;
    } else {
      currentPieces.push(seg.text);
    }
    prevEnd = Math.max(prevEnd ?? 0, seg.end);
  }
  if (currentPieces.length > 0) blocks.push(currentLabel + " " + currentPieces.join(" "));
  return blocks.join("\n");
}

// Select windows using the original cue times. A gap between two search
// results is omitted context and must not be labelled as a subtitle gap.
function selectBody(transcript, request) {
  const { segments = [], text } = transcript;
  const { query, at, overview } = request;
  const untimed = !segments.length || (segments.length === 1 && segments[0].start === 0 && segments[0].end === 0);
  if (overview) {
    if (untimed || segments.length === 1) {
      // Some local recognizers return a single long string without timestamps.
      const middle = Math.floor(text.length / 2);
      const body = text.length <= 4000 ? text :
        [text.slice(0, 1200), text.slice(middle - 600, middle + 600), text.slice(-1200)].join("\n[…]\n");
      return { mode: "overview", body };
    }
    const samples = [];
    const n = Math.min(36, segments.length);
    for (let i = 0; i < n; i++) {
      const item = segments[Math.round(i * (segments.length - 1) / Math.max(1, n - 1))];
      samples.push("[" + formatTime(item.start) + "] " + item.text.slice(0, 120));
    }
    return { mode: "overview", body: samples.join("\n") || text.slice(0, 4000) };
  }
  if (at != null) {
    if (untimed) return { mode: "time", body: "" };
    const nearby = segments.filter(s => s.end >= at - 30 && s.start <= at + 30);
    return { mode: "time", body: formatTranscriptWithTimestamps(nearby, "", { intervalSeconds: 0 }) };
  }
  if (query != null) {
    const needle = query.trim().toLowerCase();
    if (untimed) return { mode: "search", body: text.toLowerCase().includes(needle) ? text : "" };
    const matches = [];
    for (let i = 0; i < segments.length; i++) {
      const cue = segments[i];
      const current = cue.text.toLowerCase();
      const next = segments[i + 1];
      let spansTwo = false;
      if (next && next.start - cue.end < 4 && needle.length > 1) {
        const left = current.slice(1 - needle.length);
        const right = next.text.toLowerCase().slice(0, needle.length - 1);
        spansTwo = (left + right).includes(needle) || (left + " " + right).includes(needle);
      }
      if (!current.includes(needle) && !spansTwo) continue;
      const from = Math.max(0, i - 2);
      const to = Math.min(segments.length, i + (spansTwo ? 4 : 3));
      const last = matches.at(-1);
      if (last && from <= last.to) last.to = to;
      else matches.push({ from, to });
    }
    const windows = matches.map(({ from, to }) => {
      const cues = segments.slice(from, to);
      return formatTranscriptWithTimestamps(cues, "", { intervalSeconds: 0 });
    });
    return { mode: "search", body: windows.join("\n[…未展示的上下文…]\n") };
  }
  return { mode: "full", body: formatTranscriptWithTimestamps(segments, text) };
}

/** @typedef {{query?:string, at?:number, overview?:boolean, cursor?:string}} TranscriptRequest */

/** @param {TranscriptRequest} request */
export function validateTranscriptRequest({ query, at, overview, cursor }) {
  if (query != null && (typeof query !== "string" || !query.trim())) return "transcript_query must be a nonempty keyword";
  if (at != null && (!Number.isFinite(at) || at < 0)) return "transcript_at must be a nonnegative time in seconds";
  if (Number(query != null) + Number(at != null) + Number(Boolean(overview)) > 1) {
    return "choose only one of transcript_query, transcript_at and transcript_overview";
  }
  if (cursor != null && (typeof cursor !== "string" || !/^[a-f0-9]{24}\.[1-9]\d{0,14}$/.test(cursor))) return "invalid transcript_cursor";
  return "";
}

// A cursor identifies one immutable selection. Never silently splice a new
// subtitle revision, part, login or search result onto a previous page.
/** @param {TranscriptRequest} [request] */
export function transcriptPage(transcript, request = {}, identity = "") {
  const error = validateTranscriptRequest(request);
  if (error) throw new Error(error);
  const { mode, body } = selectBody(transcript, request);
  const { cursor, query, at } = request;
  const digest = createHash("sha256").update(JSON.stringify([identity, transcript.source, mode, query, at])).update(body);
  const cursorFor = offset => digest.copy().update("." + offset).digest("hex").slice(0, 24) + "." + offset;
  const start = cursor ? Number(cursor.split(".")[1]) : 0;
  if (cursor && (cursor !== cursorFor(start) || start >= body.length)) {
    throw new Error("transcript_cursor 不匹配或文稿已变化，请按原分 P 和查询条件重新读取，不能拼接旧文稿");
  }
  let end = Math.min(body.length, start + TRANSCRIPT_CAP);
  if (end < body.length) {
    const line = body.lastIndexOf("\n", end - 1);
    if (line >= start + TRANSCRIPT_CAP / 2) end = line + 1;
    // An unusually long single cue can span pages. Keep surrogate pairs intact.
    if (/[\uD800-\uDBFF]/.test(body[end - 1])) end--;
  }
  return {
    mode, start, end, total: body.length, body: body.slice(start, end),
    next_cursor: end < body.length ? cursorFor(end) : null,
  };
}
