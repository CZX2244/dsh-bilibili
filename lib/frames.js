import { open, readdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { pickSharpestTime, selectKeyframeTimestamps } from "./keyframes.js";
import { getStreamUrl } from "./api.js";
import { USER_AGENT, REFERER, requestSignal, guarded } from "./request.js";
import { downloadStream, runFfmpeg, runFfmpegStderrToFile } from "./media.js";
import { makeWorkDirectory, publishCacheFile } from "./cache.js";

const FRAME_TIMEOUT_MS = 20000;
const SCENE_TIMEOUT_MS = 180000;
const SCENE_DETECT_MAX_SECONDS = 1200; // beyond 20 minutes: switch to sampled scene detection
const SCENE_ALIGN_THRESHOLD = 0.15; // window alignment uses a sensitive threshold (catches fades; low risk within +-4s)
const SHARP_HALF_WINDOW = 1.5; // sharp-frame refinement looks within +-1.5s around the target time
const SCENE_SAMPLED_STEP_FRAMES = 60; // sampled pass decodes 1 frame per 60 (~2s @ 30fps)
const SCENE_PEAK_MIN_GAP = 5;
const VIDEO_CACHE_TTL_MS = 24 * 3600 * 1000;

async function fileExists(path) {
  try {
    const info = await stat(path);
    return info.isFile() && info.size > 0;
  } catch {
    return false;
  }
}

/** Guess a file extension for a playurl direct link (progressive flv/mp4, hls, fmp4). */
export function guessStreamExt(streamUrl) {
  const text = String(streamUrl);
  if (/\.m3u8(\?|$)/.test(text)) return ".m3u8";
  if (/\.mp4(\?|$)/.test(text)) return ".mp4";
  if (/\.m4s(\?|$)/.test(text)) return ".mp4"; // fmp4: init + media concatenated
  return ".flv";
}

/**
 * Picture-driven candidate timestamps: decode the local video once with
 * ffmpeg's scene-change filter and collect frame times via showinfo.
 * Best-effort — failures yield no peaks (the caller falls back gracefully).
 */
async function detectScenePeaks(videoPath, outDir, threshold, signal, sampled = false) {
  const logPath = join(outDir, "scene-detect.log");
  const logFd = await open(logPath, "w");
  const vf = sampled
    ? "select='not(mod(n," + SCENE_SAMPLED_STEP_FRAMES + "))',select='gt(scene," + threshold + ")',showinfo"
    : "select='gt(scene," + threshold + ")',showinfo";
  try {
    await runFfmpegStderrToFile([
      "-hide_banner",
      "-i", videoPath,
      "-vf", vf,
      "-an",
      "-f", "null", "-",
    ], logFd, requestSignal(signal, SCENE_TIMEOUT_MS));
  } finally {
    await logFd.close().catch(() => {});
  }
  let log = "";
  try { log = await readFile(logPath, "utf8"); } catch { /* keep empty */ }
  await rm(logPath, { force: true }).catch(() => {});
  const peaks = [];
  for (const line of log.split("\n")) {
    const match = /pts_time:([\d.]+)/.exec(line);
    if (!match) continue;
    const time = Number.parseFloat(match[1]);
    if (!Number.isFinite(time)) continue;
    if (peaks.length === 0 || time - peaks[peaks.length - 1].time > SCENE_PEAK_MIN_GAP) {
      peaks.push({ time, reason: "scene change", text: "" });
    }
  }
  return peaks;
}

/** Parse blurdetect metadata lines into {time,blur} entries (time offset by the seek start). */
export function parseBlurMetadata(text, startOffset = 0) {
  const offset = Number(startOffset) || 0;
  const entries = [];
  let curTime = null;
  for (const line of String(text ?? "").split("\n")) {
    const t = /pts_time:([\d.]+)/.exec(line);
    if (t) { curTime = Number.parseFloat(t[1]); continue; }
    const b = /lavfi\.blur=([\d.]+)/.exec(line);
    if (b && curTime !== null) {
      entries.push({ time: offset + curTime, blur: Number.parseFloat(b[1]) });
      curTime = null;
    }
  }
  return entries;
}

/** Pick the peak nearest to a center time; null when no peaks. */
export function pickNearestPeak(peaks, centerTime) {
  const center = Number(centerTime);
  if (!Number.isFinite(center) || !Array.isArray(peaks) || peaks.length === 0) return null;
  let best = null;
  let bestDist = Infinity;
  for (const peak of peaks) {
    const dist = Math.abs(Number(peak?.time) - center);
    if (Number.isFinite(dist) && dist < bestDist) {
      bestDist = dist;
      best = peak;
    }
  }
  return best;
}

/**
 * Scene-change peaks inside a small time window around a requested moment
 * (cheap: only decodes halfWindow*2 seconds). Used to align agent-requested
 * timestamps onto the most informative frame nearby (picture-driven refinement
 * of semantic targeting). Best-effort: returns null on failure or no peak.
 */
async function detectScenePeaksInWindow(videoPath, centerTime, halfWindow, outDir, signal) {
  const start = Math.max(0, Number(centerTime) - Number(halfWindow));
  const duration = Number(centerTime) + Number(halfWindow) - start;
  const logPath = join(outDir, "scene-window.log");
  const logFd = await open(logPath, "w");
  try {
    await runFfmpegStderrToFile([
      "-hide_banner",
      "-ss", String(start),
      "-t", String(duration),
      "-i", videoPath,
      "-vf", "select='gt(scene," + SCENE_ALIGN_THRESHOLD + ")',showinfo",
      "-an",
      "-f", "null", "-",
    ], logFd, requestSignal(signal, SCENE_TIMEOUT_MS));
  } finally {
    await logFd.close().catch(() => {});
  }
  let log = "";
  try { log = await readFile(logPath, "utf8"); } catch { /* keep empty */ }
  await rm(logPath, { force: true }).catch(() => {});
  const peaks = [];
  for (const line of log.split("\n")) {
    const match = /pts_time:([\d.]+)/.exec(line);
    if (!match) continue;
    const time = start + Number.parseFloat(match[1]); // -ss 后输出时间轴从 0 重新计时
    if (Number.isFinite(time)) peaks.push({ time, reason: "scene change", text: "" });
  }
  return pickNearestPeak(peaks, Number(centerTime));
}

/**
 * Find the sharpest frame time inside a small window around the target moment:
 * runs blurdetect per frame (lower lavfi.blur = sharper) and returns the time of
 * the minimum. Avoids catching motion-blurred animation entrances. Best-effort.
 */
async function findSharpestTime(videoPath, centerTime, halfWindow, outDir, signal, atCut) {
  const start = Math.max(0, Number(centerTime) - Number(halfWindow));
  const logPath = join(outDir, "sharpness.log");
  const logFd = await open(logPath, "w");
  try {
    await runFfmpegStderrToFile([
      "-hide_banner",
      "-ss", String(start),
      "-t", String(Number(centerTime) + Number(halfWindow) - start),
      "-i", videoPath,
      "-vf", "blurdetect,metadata=print:key=lavfi.blur",
      "-an",
      "-f", "null", "-",
    ], logFd, requestSignal(signal, SCENE_TIMEOUT_MS));
  } finally {
    await logFd.close().catch(() => {});
  }
  let log = "";
  try { log = await readFile(logPath, "utf8"); } catch { /* keep empty */ }
  await rm(logPath, { force: true }).catch(() => {});
  return pickSharpestTime(parseBlurMetadata(log, start), centerTime, atCut);
}

/** Nearest subtitle line around a time (within +-2s window), for captioning requested frames. */
export function nearestSubtitleText(time, segments) {
  if (!Array.isArray(segments)) return "";
  let nearest = "";
  let distance = Infinity;
  for (const seg of segments) {
    if (!seg?.text) continue;
    if (seg.start === 0 && seg.end === 0) continue;
    // Active cues are half-open. At a shared endpoint prefer the new line
    // over the preceding cue, whose distance is also zero.
    if (seg.start <= time && time < seg.end) return seg.text;
    const gap = Math.max(0, seg.start - time, time - seg.end);
    if (gap <= 2 && gap < distance) {
      nearest = seg.text;
      distance = gap;
    }
  }
  return nearest;
}

/** 请求时间点的 5 秒去重窗口（与选帧去重语义一致；就地定义，避免跨文件引用）。 */
const REQUESTED_DEDUPE_SECONDS = 5;

/** Normalize the tool's optional explicit `timestamps` argument, or null.
 *  Each requested moment is captioned with its nearest subtitle line and keeps
 *  the original time as `requested_time` — scene alignment and sharp-frame
 *  refinement later rewrite only `time`, so the drift stays visible. */
export function normalizeRequestedTimestamps(timestamps, duration, maxFrames, segments) {
  if (!Array.isArray(timestamps) || timestamps.length === 0) return null;
  const valid = timestamps
    .filter(t => typeof t === "number" || (typeof t === "string" && t.trim()))
    .map((t) => Number(t))
    .filter((t) => Number.isFinite(t) && t >= 0 && t < (duration > 0 ? duration : 1));
  const sorted = valid.sort((a, b) => a - b);
  const deduped = [];
  for (const t of sorted) {
    if (!deduped.length || t - deduped.at(-1) > REQUESTED_DEDUPE_SECONDS) deduped.push(t);
  }
  const list = deduped.slice(0, Math.max(1, Math.min(maxFrames, 20)));
  if (list.length === 0) return null;
  return list.map((t) => ({
    time: t,
    requested_time: t,
    reason: "requested timestamp",
    text: nearestSubtitleText(t, segments),
  }));
}

async function usableVideoCache(path, maxBytes, keepVideo) {
  try {
    const info = await stat(path);
    const age = Date.now() - Math.floor(info.mtimeMs);
    return info.isFile() && info.size > 0 && info.size <= maxBytes &&
      (keepVideo || (age >= 0 && age < VIDEO_CACHE_TTL_MS));
  } catch {
    return false;
  }
}

/** Capture a batch into its own directory to keep returned paths stable. */
async function captureFrames(source, timestamps, outDir, signal, remote = false) {
  const results = [];
  const ffmpegHeaders =
    "Referer: " + REFERER + "\r\n" + "User-Agent: " + USER_AGENT + "\r\n";
  for (let i = 0; i < timestamps.length; i++) {
    signal?.throwIfAborted();
    const ts = timestamps[i];
    const outPath = join(outDir, "frame_" + String(i + 1).padStart(3, "0") + ".jpg");
    const args = [
      "-y",
      ...(remote ? ["-protocol_whitelist", "https,http,tls,tcp,crypto", "-headers", ffmpegHeaders] : []),
      "-ss", String(ts.time),
      "-i", source,
      "-frames:v", "1",
      "-q:v", "2",
      "-an",
      outPath,
    ];
    try {
      await runFfmpeg(args, requestSignal(signal, FRAME_TIMEOUT_MS));
      const ok = await fileExists(outPath);
      results.push({ ...ts, path: ok ? outPath : null, error: ok ? null : "output file missing" });
    } catch (error) {
      await rm(outPath, { force: true }).catch(() => {});
      if (signal?.aborted) throw error; // caller cancelled
      results.push({ ...ts, path: null, error: "ffmpeg: " + String(error?.message ?? error).slice(-200) });
    }
  }
  return results;
}

async function pruneFrameDirectories(parent) {
  const entries = await readdir(parent, { withFileTypes: true }).catch(() => []);
  await Promise.all(entries.filter((entry) => entry.isDirectory() && /^frames-[A-Za-z0-9]{6}$/.test(entry.name))
    .map(async ({ name }) => {
      const path = join(parent, name);
      const mt = (await stat(path).catch(() => null))?.mtimeMs;
      if (mt && Date.now() - mt > VIDEO_CACHE_TTL_MS) await rm(path, { recursive: true, force: true }).catch(() => {});
    }));
}

// During verification we need different samples around the original cue.
// Do not apply the ordinary five-second merge or align back to the old peak.
export function recheckPlan(targets, duration, maxFrames, seenTimes) {
  const times = [...seenTimes];
  const plan = [];
  for (const offset of [0, -1, 1, -2, 2]) {
    for (const target of targets) {
      const time = Math.round((target.requested_time + offset) * 1000) / 1000;
      if (!Number.isFinite(time) || time < 0 || time >= duration || times.some(t => Math.abs(t - time) < 0.01)) continue;
      times.push(time);
      plan.push({ time, requested_time: target.requested_time, goal: target.goal,
        parent_id: target.id, reason: "precision recheck" });
      if (plan.length >= maxFrames) return plan;
    }
  }
  return plan;
}

async function planLocalFrames(video, outDir, requested, duration, maxFrames, options, signal) {
  if (options.recheck) return { frames: requested, peaks: [] };
  const { detectScenes, sceneThreshold, sharpFrames } = options;
  let peaks = [];
  if (!requested && detectScenes) {
    peaks = await guarded(() => detectScenePeaks(video, outDir, sceneThreshold, signal, duration > SCENE_DETECT_MAX_SECONDS), () => [], signal);
  }
  const plan = requested ?? selectKeyframeTimestamps([], duration, maxFrames, peaks);
  const frames = [];
  for (const item of plan) {
    let { time, reason } = item;
    let atCut = peaks.some(peak => peak.time === time);
    if (requested && detectScenes) {
      const peak = await guarded(() => detectScenePeaksInWindow(video, time, 4, outDir, signal), () => null, signal);
      if (peak && peak.time < duration && Math.abs(peak.time - time) <= 4) {
        // Rounding to tenths can put a 25 fps seek one frame before a cut.
        time = Number(peak.time.toFixed(6));
        atCut = true;
        reason += " (scene-aligned)";
      }
    }
    if (sharpFrames) {
      const sharp = await guarded(() => findSharpestTime(video, time, SHARP_HALF_WINDOW, outDir, signal, atCut), () => null, signal);
      if (sharp !== null && sharp < duration && Math.abs(sharp - time) <= SHARP_HALF_WINDOW) {
        if (Math.abs(sharp - time) >= 0.1) reason += " (sharpest)";
        // Drop floating-point noise from adding a relative PTS to the seek offset.
        time = Number(sharp.toFixed(6));
      }
    }
    frames.push({ ...item, time: time < duration ? time : item.time, reason });
  }
  return { frames, peaks };
}

export async function captureVideoFrames(session, options) {
  const { signal } = session;
  const {
    info, bvid, contentDir, cacheDir, subtitle, timestamps, quality, maxFrames,
    downloadVideo, keepVideo, maxVideoMinutes, maxDownloadMb,
  } = options;
  const requested = options.recheck
    ? recheckPlan(options.recheck.targets, info.duration, maxFrames, options.recheck.times)
    : normalizeRequestedTimestamps(timestamps, info.duration, maxFrames, subtitle.segments);
  if (options.recheck && !requested.length) return { enabled: true, frames: [], mode: "none", note: "没有新的可用定位点，标注未核实。" };
  const result = { enabled: true, mode: "none", error: null, note: "", strategy: "", frames: [] };
  if (timestamps?.length && !requested) return { ...result, error: "requested timestamps are outside this part" };
  const remotePlan = requested ?? selectKeyframeTimestamps([], info.duration, maxFrames);
  if (!remotePlan.length) return { ...result, strategy: "no timestamps selected" };
  const maxBytes = maxDownloadMb * 1048576;
  const localAllowed = downloadVideo && info.duration <= maxVideoMinutes * 60;
  let cachedVideo;
  if (localAllowed) {
    for (const ext of [".mp4", ".flv", ".m3u8"]) {
      const candidate = join(cacheDir, "video-" + quality + ext);
      if (await usableVideoCache(candidate, maxBytes, keepVideo)) {
        cachedVideo = candidate;
        break;
      }
    }
  }
  let streamUrl = cachedVideo ? null : await getStreamUrl(session, bvid, info.cid, quality);
  if (!cachedVideo && !streamUrl) return { ...result, error: "no playable stream url" };
  await pruneFrameDirectories(contentDir);
  const outDir = await makeWorkDirectory(contentDir, "frames-");
  const ext = guessStreamExt(cachedVideo ?? streamUrl);
  const localFile = join(outDir, "download" + ext);
  const cacheFile = join(cacheDir, "video-" + quality + ext);
  let retainFrames = false;
  try {
    let captured = [];
    let peaks = [];
    if (localAllowed) {
      const reused = Boolean(cachedVideo);
      try {
        const path = cachedVideo ?? localFile;
        const bytes = reused ? 0 : await downloadStream(session, streamUrl, path, maxBytes);
        const local = await planLocalFrames(path, outDir, requested, info.duration, maxFrames, options, signal);
        captured = await captureFrames(path, local.frames, outDir, signal);
        peaks = local.peaks;
        if (!captured.some((item) => item.path)) {
          throw new Error(captured.find((item) => item.error)?.error ?? "local frame extraction returned no images");
        }
        result.mode = "local";
        result.note = reused ? "reused cached video" : "downloaded " + Math.round(bytes / 1048576) + " MB video";
        if (!reused && (keepVideo || requested)) await publishCacheFile(localFile, cacheFile);
      } catch (error) {
        signal?.throwIfAborted();
        result.note = "local capture failed, trying remote frames: " + (error?.message ?? error);
      }
    } else {
      result.note = downloadVideo ? "video longer than maxVideoMinutes (" + maxVideoMinutes + " min)" : "video download disabled by config";
    }
    if (result.mode !== "local") {
      streamUrl ??= await getStreamUrl(session, bvid, info.cid, quality);
      if (!streamUrl) return { ...result, error: "no playable stream url" };
      captured = await captureFrames(streamUrl, remotePlan, outDir, signal, true);
      result.mode = "remote";
    }
    result.strategy = options.recheck ? "precision recheck" : requested ? "requested timestamps" : result.mode === "local" && peaks.length
      ? "scene-change peaks + even backfill" : "even-interval backfill";
    result.frames = captured.map((item) => ({
      time: item.time,
      requested_time: item.requested_time ?? null,
      ...(item.parent_id ? { parent_id: item.parent_id, goal: item.goal } : {}),
      reason: item.reason,
      subtitle_text: nearestSubtitleText(item.time, subtitle.segments),
      has_image: Boolean(item.path),
      path: item.path ?? null,
      error: item.error ?? null,
      description: "",
      vision_error: null,
      citation_hint: "",
    }));
    if (options.recheck) {
      const known = new Set(options.recheck.digests);
      for (const frame of result.frames) {
        if (!frame.has_image) continue;
        const bytes = await readFile(frame.path, { signal });
        const digest = createHash("sha256").update(bytes).digest("hex");
        if (known.has(digest)) {
          frame.has_image = false;
          frame.path = null;
          frame.error = "重复画面，未提供新证据";
        }
        known.add(digest);
      }
    }
    retainFrames = result.frames.some((frame) => frame.has_image);
    return result;
  } finally {
    await rm(localFile, { force: true }).catch(() => {});
    for (const log of ["scene-detect.log", "scene-window.log", "sharpness.log"]) {
      await rm(join(outDir, log), { force: true }).catch(() => {});
    }
    if (!retainFrames) await rm(outDir, { recursive: true, force: true }).catch(() => {});
  }
}
