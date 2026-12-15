import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { getAudioUrl } from "./api.js";
import { USER_AGENT, requestSignal } from "./request.js";
import { downloadStream, runFfmpeg, runAsrCommand } from "./media.js";
import { makeWorkDirectory } from "./cache.js";

const AUDIO_CAP_BYTES = 200 * 1048576; // whisper-local 音频下载上限（DASH 纯音频远小于视频）
const AUDIO_CONVERT_TIMEOUT_MS = 180000; // 整段音频转 16kHz WAV（长视频需要数十秒）

/** whisper.cpp 三档模型：档位别名 → ggml 模型名（低/中/高 适配不同配置）。 */
const WHISPER_TIERS = {
  low: "small",
  small: "small",
  medium: "medium",
  high: "large-v3",
  large: "large-v3",
  "large-v3": "large-v3",
};

/** Parse whisper.cpp "HH:MM:SS,mmm" / "MM:SS,mmm" into seconds. */
export function parseWhisperTime(text) {
  const s = String(text ?? "").trim();
  const m = /^(?:(\d+):)?(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?$/.exec(s);
  if (!m) return undefined;
  const hours = m[1] ? Number(m[1]) : 0;
  const total = hours * 3600 + Number(m[2]) * 60 + Number(m[3]) + (m[4] ? Number("0." + m[4]) : 0);
  return Number.isFinite(total) ? total : undefined;
}

/** Parse whisper.cpp -oj JSON into {start,end,text} segments (seconds). */
export function parseWhisperJson(json) {
  const transcription = Array.isArray(json?.transcription) ? json.transcription : Array.isArray(json) ? json : [];
  const segments = [];
  for (const item of transcription) {
    const text = String(item?.text ?? item?.timestamps?.text ?? "").trim();
    if (!text) continue;
    let start;
    let end;
    const offFrom = Number(item?.offsets?.from);
    const offTo = Number(item?.offsets?.to);
    if (Number.isFinite(offFrom) && Number.isFinite(offTo)) {
      start = offFrom / 1000;
      end = offTo / 1000;
    } else {
      start = parseWhisperTime(item?.timestamps?.from);
      end = parseWhisperTime(item?.timestamps?.to);
    }
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start) continue;
    segments.push({ start, end, text });
  }
  return segments;
}

/**
 * Resolve the whisper.cpp GGML model path. A tier keyword (small/medium/large-v3,
 * or the low/medium/high aliases) resolves to ggml-<tier>.bin in the model dir;
 * a path (contains a separator) or a *.bin filename is used verbatim.
 */
export function resolveWhisperModel(whisperModel, whisperModelDir, whisperBin) {
  const model = String(whisperModel ?? "").trim();
  if (!model) return undefined;
  if (model.includes("/") || model.includes("\\") || /\.bin$/i.test(model)) return model;
  const tier = WHISPER_TIERS[model.toLowerCase()] ?? model.toLowerCase();
  let dir = String(whisperModelDir ?? "").trim();
  if (!dir) {
    if (whisperBin && (String(whisperBin).includes("/") || String(whisperBin).includes("\\"))) {
      dir = join(dirname(String(whisperBin)), "models");
    } else {
      dir = "models";
    }
  }
  return join(dir, "ggml-" + tier + ".bin");
}

const SHERPA_TS_RE = /^(?:\[)?(\d{1,2}:\d{2}:\d{2}(?:[.,]\d{1,3})?)\s*(?:-->|->|→|-)\s*(\d{1,2}:\d{2}:\d{2}(?:[.,]\d{1,3})?)(?:\])?\s*:?\s*(.*)$/;

/** Parse sherpa-onnx-offline stdout into {start,end,text} segments (seconds). */
export function parseSherpaText(text) {
  const lines = String(text ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const segments = [];
  for (const line of lines) {
    const m = SHERPA_TS_RE.exec(line);
    if (!m) continue;
    const start = parseWhisperTime(m[1]);
    const end = parseWhisperTime(m[2]);
    const segText = (m[3] ?? "").trim();
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start || !segText) continue;
    segments.push({ start, end, text: segText });
  }
  if (segments.length === 0) {
    const joined = lines.join(" ").trim();
    if (joined) segments.push({ start: 0, end: 0, text: joined });
  }
  return segments;
}

/** whisper-cli arguments: -oj with -of makes it write <outBase>.json (stdout is console text only). */
export function buildWhisperArgs({ modelPath, language, wavPath, outBase, threads = 0 }) {
  const args = ["-m", modelPath, "-l", language, "-oj", "-of", outBase, "-np", "-f", wavPath];
  if (Number(threads) > 0) args.push("-t", String(threads));
  return args;
}

/** sherpaModelType → sherpa-onnx-offline model flag (names per sherpa-onnx csrc/*-model-config.cc). */
const SHERPA_MODEL_FLAGS = {
  "sense-voice": "--sense-voice-model",
  paraformer: "--paraformer",
  "zipformer-ctc": "--zipformer-ctc-model",
  "zipformer2-ctc": "--zipformer-ctc-model",
};

/** sherpa-onnx-offline chunk length (seconds) for non-streaming models. */
const SHERPA_CHUNK_SECONDS = 30;

/** sherpa-onnx-offline arguments: model flag by type, tokens, threads, then wav files as positional args. */
export function buildSherpaArgs({ modelType, model, tokens, threads = 0, wavPaths }) {
  const flag = SHERPA_MODEL_FLAGS[String(modelType ?? "").trim()];
  if (!flag) throw new Error("unsupported sherpaModelType: " + modelType + " (sense-voice | paraformer | zipformer2-ctc)");
  const args = [flag + "=" + model, "--tokens=" + tokens];
  if (Number(threads) > 0) args.push("--num-threads=" + threads);
  return [...args, ...wavPaths];
}

const SHERPA_BREAK_RE = /[。！？!?；;，,.]$/;
const SHERPA_GAP_SECONDS = 0.8;
const SHERPA_MAX_SEGMENT_CHARS = 40;

/**
 * Parse sherpa-onnx-offline stdout: one JSON result per input wav, in order
 * ({text, tokens[], timestamps[]} with token start times in seconds). The i-th
 * result is offset by i * chunkSeconds; tokens are grouped into sentence-like
 * segments at punctuation, pauses or a length cap.
 */
export function parseSherpaResults(stdout, chunkSeconds = SHERPA_CHUNK_SECONDS) {
  const segments = [];
  let index = -1;
  for (const line of String(stdout ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let result;
    try { result = JSON.parse(trimmed); } catch { continue; }
    index++;
    const offset = index * chunkSeconds;
    const tokens = Array.isArray(result?.tokens) ? result.tokens : [];
    const times = Array.isArray(result?.timestamps) ? result.timestamps : [];
    if (tokens.length === 0 || tokens.length !== times.length) {
      const text = String(result?.text ?? "").trim();
      if (text) segments.push({ start: offset, end: offset + chunkSeconds, text });
      continue;
    }
    let current = null;
    const flush = (end) => {
      if (current && current.text.trim()) {
        segments.push({ start: current.start, end: Math.max(end, current.start), text: current.text.trim() });
      }
      current = null;
    };
    for (let i = 0; i < tokens.length; i++) {
      const t = offset + Number(times[i]);
      const piece = String(tokens[i]).replace(/<\|[^|]*\|>/g, "").replace(/\u2581/g, " ");
      if (!Number.isFinite(t) || piece.length === 0) continue;
      if (current && t - current.last > SHERPA_GAP_SECONDS) flush(current.last);
      if (!current) current = { start: Math.round(t * 100) / 100, last: t, text: "" };
      current.text += piece;
      current.last = t;
      if (SHERPA_BREAK_RE.test(piece.trim()) || current.text.trim().length >= SHERPA_MAX_SEGMENT_CHARS) {
        const next = i + 1 < times.length ? offset + Number(times[i + 1]) : t;
        const end = Number.isFinite(next) ? Math.max(t, Math.min(next, t + SHERPA_GAP_SECONDS)) : t;
        flush(Math.round(end * 100) / 100);
      }
    }
    if (current) flush(Math.round((current.last + 0.3) * 100) / 100);
  }
  return segments;
}

const BCUT_API_BASE = "https://member.bilibili.com/x/bcut/rubick-interface";
const BCUT_POLL_MS = 5000;
const BCUT_MAX_POLLS = 24;

/**
 * B站播放器「实时 AI 字幕」同款能力：必剪（Bcut）ASR，URL 直传、匿名可用。
 * 无字幕轨的视频借此获得带时间戳的文稿。best-effort：失败时由调用方降级。
 */
async function transcribeAudio(audioUrl, signal) {
  const createResp = await fetch(BCUT_API_BASE + "/task", {
    method: "POST",
    headers: {
      "User-Agent": USER_AGENT,
      "Content-Type": "application/json",
      "Cache-Control": "no-cache",
    },
    body: JSON.stringify({ resource: audioUrl, model_id: "8" }),
    signal: requestSignal(signal, 30000),
  });
  if (!createResp.ok) {
    await createResp.body?.cancel().catch(() => {});
    throw new Error("bcut task create HTTP " + createResp.status);
  }
  const create = await createResp.json();
  if (create.code !== 0) throw new Error("bcut task create failed: " + (create.message ?? create.code));
  const taskId = create.data?.task_id;
  if (!taskId) throw new Error("bcut task create returned no task id");
  for (let attempt = 0; attempt < BCUT_MAX_POLLS; attempt++) {
    if (attempt > 0) await wait(BCUT_POLL_MS, undefined, { signal });
    const resResp = await fetch(
      BCUT_API_BASE + "/task/result?model_id=8&task_id=" + encodeURIComponent(taskId),
      { headers: { "User-Agent": USER_AGENT, "Cache-Control": "no-cache" }, signal: requestSignal(signal, 30000) },
    );
    if (!resResp.ok) {
      await resResp.body?.cancel().catch(() => {});
      continue;
    }
    const res = await resResp.json();
    const state = res.data?.state;
    if (state === 3) throw new Error("bcut asr error: " + (res.data?.remark ?? ""));
    if (state === 4) {
      const parsed = JSON.parse(res.data?.result ?? "{}");
      const segments = (Array.isArray(parsed?.utterances) ? parsed.utterances : [])
        .filter(u => u?.start_time != null && u?.end_time != null)
        .map((u) => ({
          start: Math.round(u.start_time) / 1000,
          end: Math.round(u.end_time) / 1000,
          text: String(u.transcript ?? "").trim(),
        }))
        .filter((s) => s.text.length > 0 && Number.isFinite(s.start) && Number.isFinite(s.end) && s.start >= 0 && s.end >= s.start)
        .sort((a, b) => a.start - b.start);
      if (!segments.length) throw new Error("bcut returned no usable transcription segments");
      return {
        source: "bcut-asr",
        language: "zh",
        text: segments.map((s) => s.text).join("\n"),
        segments,
        total_segments: segments.length,
        note: "transcribed on demand via Bilibili Bijian ASR (text may contain recognition errors)",
      };
    }
  }
  throw new Error("bcut asr timed out");
}

/**
 * Local ASR via whisper.cpp: download the DASH audio, convert to 16kHz mono WAV
 * with ffmpeg, run whisper-cli (-oj), and parse the JSON into timestamped
 * segments. The model file must be downloaded by the user — this only wires the
 * interface. Best-effort: failures are caught by the caller and degrade cleanly.
 */
async function transcribeWhisperLocal(session, bvid, cid, quality, outDir, opts, signal) {
  const whisperBin = opts.whisperBin || "whisper-cli";
  const whisperModel = opts.whisperModel || "medium";
  const whisperLanguage = opts.whisperLanguage || "zh";
  const whisperThreads = Number(opts.whisperThreads) || 0;
  const modelPath = resolveWhisperModel(whisperModel, opts.whisperModelDir, whisperBin);
  if (!modelPath) throw new Error("whisper model not configured");

  const audioUrl = await getAudioUrl(session, bvid, cid, quality);
  if (!audioUrl) throw new Error("no dash audio stream");
  await mkdir(outDir, { recursive: true });

  const audioPath = join(outDir, "audio.m4s");
  const wavPath = join(outDir, "audio.wav");
  // whisper-cli -oj writes <-of>.json itself; stdout only carries console text
  const outBase = join(outDir, "whisper");
  const jsonPath = outBase + ".json";
  const outPath = join(outDir, "whisper.out.log");
  const errPath = join(outDir, "whisper.err.log");
  try {
    await downloadStream(session, audioUrl, audioPath, AUDIO_CAP_BYTES);
    await runFfmpeg(
      ["-y", "-i", audioPath, "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", wavPath],
      requestSignal(signal, AUDIO_CONVERT_TIMEOUT_MS),
    );
    const args = buildWhisperArgs({ modelPath, language: whisperLanguage, wavPath, outBase, threads: whisperThreads });
    await runAsrCommand(whisperBin, "whisper-cli", args, outPath, errPath, signal);
    let jsonText = "";
    try { jsonText = await readFile(jsonPath, "utf8"); } catch { /* handled below */ }
    let parsed;
    try {
      parsed = JSON.parse(jsonText);
    } catch {
      let tail = "";
      try { tail = (await readFile(errPath, "utf8")).trim().split("\n").slice(-4).join(" | "); } catch { /* ignore */ }
      throw new Error("whisper-cli produced no valid JSON" + (tail ? ": " + tail : ""));
    }
    const segments = parseWhisperJson(parsed);
    if (segments.length === 0) throw new Error("whisper-cli returned no transcription segments");
    return {
      source: "whisper-local",
      language: whisperLanguage,
      text: segments.map((s) => s.text).join("\n"),
      segments,
      total_segments: segments.length,
      note: "transcribed locally via whisper.cpp (" + whisperModel + "); the model file must be downloaded by the user",
    };
  } finally {
    await rm(audioPath, { force: true }).catch(() => {});
    await rm(wavPath, { force: true }).catch(() => {});
    await rm(jsonPath, { force: true }).catch(() => {});
    await rm(outPath, { force: true }).catch(() => {});
    await rm(errPath, { force: true }).catch(() => {});
  }
}

/**
 * Local ASR via sherpa-onnx (SenseVoice/Paraformer, Chinese-optimized): download
 * the DASH audio, convert to 16kHz mono WAV, run sherpa-onnx-offline, and parse
 * the stdout transcript. Model + tokens must be downloaded by the user — this
 * only wires the interface. Best-effort; failures degrade cleanly.
 */
async function transcribeSherpaOnnx(session, bvid, cid, quality, outDir, opts, signal) {
  const sherpaBin = String(opts.sherpaBin ?? "").trim();
  const sherpaModel = String(opts.sherpaModel ?? "").trim();
  const sherpaTokens = String(opts.sherpaTokens ?? "").trim();
  const sherpaModelType = String(opts.sherpaModelType ?? "sense-voice").trim();
  const sherpaThreads = Number(opts.sherpaThreads) || 0;
  if (!sherpaBin) throw new Error("sherpa-onnx binary not configured (sherpaBin)");
  if (!sherpaModel) throw new Error("sherpa-onnx model not configured (sherpaModel)");
  if (!sherpaTokens) throw new Error("sherpa-onnx tokens not configured (sherpaTokens)");

  const audioUrl = await getAudioUrl(session, bvid, cid, quality);
  if (!audioUrl) throw new Error("no dash audio stream");
  await mkdir(outDir, { recursive: true });

  const audioPath = join(outDir, "audio.m4s");
  const chunkDir = join(outDir, "sherpa-chunks");
  const outPath = join(outDir, "sherpa.out.txt");
  const errPath = join(outDir, "sherpa.err.log");
  try {
    await downloadStream(session, audioUrl, audioPath, AUDIO_CAP_BYTES);
    // 非流式模型（SenseVoice/Paraformer）不适合一次吃下整段长音频：切成固定时长的 16kHz WAV 块，
    // 一次进程按顺序解码，第 i 块的时间戳偏移 i * SHERPA_CHUNK_SECONDS
    await mkdir(chunkDir, { recursive: true });
    await runFfmpeg(
      [
        "-y", "-i", audioPath, "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le",
        "-f", "segment", "-segment_time", String(SHERPA_CHUNK_SECONDS),
        join(chunkDir, "chunk_%04d.wav"),
      ],
      requestSignal(signal, AUDIO_CONVERT_TIMEOUT_MS),
    );
    const chunks = (await readdir(chunkDir)).filter((n) => n.endsWith(".wav")).sort().map((n) => join(chunkDir, n));
    if (chunks.length === 0) throw new Error("audio conversion produced no wav chunks");
    const args = buildSherpaArgs({ modelType: sherpaModelType, model: sherpaModel, tokens: sherpaTokens, threads: sherpaThreads, wavPaths: chunks });
    await runAsrCommand(sherpaBin, "sherpa-onnx", args, outPath, errPath, signal);
    let outText = "";
    try { outText = await readFile(outPath, "utf8"); } catch { /* handled below */ }
    let segments = parseSherpaResults(outText, SHERPA_CHUNK_SECONDS);
    if (segments.length === 0) segments = parseSherpaText(outText); // older builds printing plain text
    if (segments.length === 0) {
      let tail = "";
      try { tail = (await readFile(errPath, "utf8")).trim().split("\n").slice(-4).join(" | "); } catch { /* ignore */ }
      throw new Error("sherpa-onnx produced no transcript" + (tail ? ": " + tail : ""));
    }
    const hasTimestamps = segments.some((s) => s.end > 0);
    return {
      source: "sherpa-onnx",
      language: "zh",
      text: segments.map((s) => s.text).join("\n"),
      segments,
      total_segments: segments.length,
      note: "transcribed locally via sherpa-onnx (" + sherpaModelType + "); model + tokens must be downloaded by the user" + (hasTimestamps ? "" : " — no per-segment timestamps in output"),
    };
  } finally {
    await rm(audioPath, { force: true }).catch(() => {});
    await rm(chunkDir, { recursive: true, force: true }).catch(() => {});
    await rm(outPath, { force: true }).catch(() => {});
    await rm(errPath, { force: true }).catch(() => {});
  }
}

export async function runAsr(session, { provider, quality, whisperOpts, sherpaOpts, envChecks, bvid, info, contentDir }) {
  const { signal } = session;
  const engines = provider === "auto" ? ["bcut", "sherpa-onnx", "whisper-local"] : [provider];
  const reasons = [];
  for (const engine of engines) {
    signal?.throwIfAborted();
    try {
      if (engine === "bcut") {
        const audioUrl = await getAudioUrl(session, bvid, info.cid, quality);
        if (!audioUrl) throw new Error("no DASH audio stream");
        return await transcribeAudio(audioUrl, signal);
      }
      const local = engine === "whisper-local" ? transcribeWhisperLocal
        : engine === "sherpa-onnx" ? transcribeSherpaOnnx : null;
      if (!local) throw new Error("invalid asrProvider");
      const required = engine === "whisper-local"
        ? ["ffmpeg", "whisper-bin", "whisper-model"]
        : ["ffmpeg", "sherpa-bin", "sherpa-model", "sherpa-tokens"];
      const missing = required.map((id) => envChecks.get(id)).filter((check) => check && check.status !== "ok");
      if (missing.length) throw new Error("missing " + missing.map((check) => check.label).join(", "));
      const workDir = await makeWorkDirectory(contentDir, "asr-");
      try {
        const opts = engine === "whisper-local" ? whisperOpts : sherpaOpts;
        return await local(session, bvid, info.cid, quality, workDir, opts, signal);
      } finally {
        await rm(workDir, { recursive: true, force: true }).catch(() => {});
      }
    } catch (error) {
      signal?.throwIfAborted();
      reasons.push(engine + ": " + (error?.message ?? error));
    }
  }
  throw new Error(reasons.join(" | "));
}
