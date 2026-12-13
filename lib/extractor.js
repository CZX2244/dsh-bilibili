/**
 * Coordinate metadata, transcript, comments, optional danmaku and frames.
 * The caller can request specific moments or use automatic scene sampling.
 * Preserve available material if an optional source fails.
 *
 * @module dsh-bilibili/extractor
 */

import { createHash } from "node:crypto";
import { join } from "node:path";
import { createSession, guarded } from "./request.js";
import { resolveVideo, getComments, getDanmaku, emptyComments, emptyDanmaku } from "./api.js";
import { contentPaths, cachedTranscript, pruneTranscripts } from "./cache.js";
import { getSubtitle, emptySubtitle } from "./subtitles.js";
import { runAsr } from "./asr.js";
import { captureVideoFrames } from "./frames.js";
import { describeFramesWithVision, resolveVisionModel } from "./vision.js";
import { transcriptPage, validateTranscriptRequest } from "./transcript.js";

// Keep existing JavaScript imports working after the split.
export { parseBvid } from "./api.js";
export { parseViewPoints, parseSubtitleBody } from "./subtitles.js";
export { guessStreamExt, nearestSubtitleText, normalizeRequestedTimestamps, parseBlurMetadata, pickNearestPeak } from "./frames.js";
export { parseWhisperTime, parseWhisperJson, resolveWhisperModel, parseSherpaText, parseSherpaResults,
  buildWhisperArgs, buildSherpaArgs } from "./asr.js";
export { resolveVisionModel, DEFAULT_VISION_PROMPT, VISION_PROMPT_SHORT, resolveVisionPrompt,
  parseCitationHint, buildVisionRequest, parseChatCompletion, resolveVisionBaseUrl } from "./vision.js";

/**
 * Extract everything for one Bilibili video. Each channel is isolated:
 * a failing channel yields an empty result with a note instead of failing
 * the whole extraction. Returns a lossless-JSON-friendly plain object.
 *
 * @param {{url:string, commentLimit?:number, includeDanmaku?:boolean, extractFrames?:boolean,
 *          maxFrames?:number, framesDir?:string, sessdata?:string,
 *          downloadVideo?:boolean, keepVideo?:boolean,
 *          maxVideoMinutes?:number, maxDownloadMb?:number,
 *          quality?:number, timestamps?:number[], cacheScope?:string, asrFallback?:boolean,
 *          transcriptRequest?:import("./transcript.js").TranscriptRequest,
 *          detectScenes?:boolean, sceneThreshold?:number, sharpFrames?:boolean,
 *          asrProvider?:string, whisperBin?:string, whisperModel?:string,
 *          whisperModelDir?:string, whisperLanguage?:string, whisperThreads?:number,
 *          sherpaBin?:string, sherpaModel?:string, sherpaModelType?:string,
 *          sherpaTokens?:string, sherpaThreads?:number,
 *          visionProvider?:string, visionBaseUrl?:string, visionModel?:string,
 *          visionApiKey?:string, visionPrompt?:string, visionPromptByModel?:Record<string,string>,
 *          visionMaxFrames?:number, envReport?:object, signal?:AbortSignal}} options
 */
export async function extractAll(options) {
  const started = Date.now();
  const {
    url,
    commentLimit = 20,
    includeDanmaku = false,
    extractFrames = true,
    maxFrames = 6,
    framesDir = "",
    envReport = null,
    sessdata = "",
    cacheScope,
    transcriptRequest = {},
    downloadVideo = true,
    keepVideo = false,
    maxVideoMinutes = 30,
    maxDownloadMb = 800,
    quality: requestedQuality = 32,
    timestamps,
    detectScenes = true,
    sceneThreshold = 0.4,
    sharpFrames = true,
    asrProvider,
    asrFallback = true, // 旧字段别名：false 等价于 asrProvider: "none"
    whisperBin = "whisper-cli",
    whisperModel = "medium",
    whisperModelDir = "",
    whisperLanguage = "zh",
    whisperThreads = 0,
    sherpaBin = "",
    sherpaModel = "",
    sherpaModelType = "sense-voice",
    sherpaTokens = "",
    sherpaThreads = 0,
    visionProvider = "none",
    visionBaseUrl = "",
    visionModel = "medium",
    visionApiKey = "",
    visionPrompt = "",
    visionPromptByModel = {},
    visionMaxFrames = 6,
    signal,
  } = options ?? {};
  signal?.throwIfAborted();
  const requestError = validateTranscriptRequest(transcriptRequest);
  if (requestError) return { success: false, error: requestError };
  const { cursor, query, at, overview } = transcriptRequest;
  const reading = Boolean(cursor || query || at != null || overview);
  // Only the initial, unfiltered read can request audience samples.
  const requestDanmaku = includeDanmaku === true && !reading && !timestamps?.length;
  const quality = Number.isSafeInteger(Number(requestedQuality)) && Number(requestedQuality) > 0 ? Number(requestedQuality) : 32;

  const session = createSession(sessdata, signal);
  // 环境体检报告（首用排查）：id → 检查项；报告缺失时所有门禁关闭，行为与旧版一致
  const envChecks = new Map((envReport?.checks ?? []).map((c) => [c.id, c]));
  const target = await resolveVideo(session, url);
  if (!target.success) return target;
  const { bvid, info } = target;
  if (at != null && info.duration > 0 && at >= info.duration) {
    return { success: false, error: "transcript_at is outside this part", bvid };
  }
  const { contentDir, cacheDir } = contentPaths({ framesDir, bvid, info, sessdata, cacheScope });
  await pruneTranscripts(contentDir);
  const [subtitleResult, comments, danmaku] = await Promise.all([
    guarded(() => cachedTranscript(join(cacheDir, "subtitle.json"), "subtitle", signal,
      () => getSubtitle(session, bvid, info.cid)), emptySubtitle, signal),
    reading ? emptyComments("") : guarded(() => getComments(session, info.aid, commentLimit), emptyComments, signal),
    requestDanmaku ? guarded(() => getDanmaku(session, info.cid), emptyDanmaku, signal) : emptyDanmaku(""),
  ]);
  const { chapters = [], ...initialSubtitle } = subtitleResult;
  let subtitle = initialSubtitle;

  // 环境体检：本地凭证已失效时，提前告知模型重新登录可拿到需要登录的字幕
  if (envChecks.get("credential-validity")?.status === "warn" && /require login/i.test(subtitle.note ?? "")) {
    subtitle = { ...subtitle, note: subtitle.note + " | 环境体检：本地 SESSDATA 已失效，重新扫码登录后可获取该字幕" };
  }

  const provider = asrProvider ?? (asrFallback === false ? "none" : "bcut");
  if (provider !== "none" && !subtitle.text) {
    const whisperOpts = { whisperBin, whisperModel, whisperModelDir, whisperLanguage, whisperThreads };
    const sherpaOpts = { sherpaBin, sherpaModel, sherpaModelType, sherpaTokens, sherpaThreads };
    const key = createHash("sha256").update(JSON.stringify([provider, quality, whisperOpts, sherpaOpts])).digest("hex");
    const path = join(cacheDir, "transcript-" + key + ".json");
    const asr = await guarded(() => cachedTranscript(path, "asr", signal, () => runAsr(session, {
      provider, quality, whisperOpts, sherpaOpts, envChecks, bvid, info, contentDir,
    })), emptySubtitle, signal);
    if (asr.text) {
      subtitle = { ...asr, note: [subtitle.note, asr.note].filter(Boolean).join(" | ") };
    } else {
      subtitle = { ...subtitle, note: [subtitle.note, "ASR fallback failed: " + asr.note].filter(Boolean).join(" | ") };
    }
  }

  signal?.throwIfAborted();
  let page;
  if (subtitle.text) {
    try {
      page = transcriptPage(subtitle, transcriptRequest, JSON.stringify([bvid, info.cid, info.page, cacheDir]));
    } catch (error) {
      return { success: false, bvid, error: error.message };
    }
  } else if (cursor) {
    return { success: false, bvid, error: "文稿续读失败，后续内容未覆盖。" + subtitle.note };
  }

  const frames = { enabled: false, strategy: "", mode: "none", frames: [], error: null, note: "" };
  if (extractFrames && (!reading || timestamps?.length)) {
    const ffmpegCheck = envChecks.get("ffmpeg");
    if (ffmpegCheck && ["missing", "error"].includes(ffmpegCheck.status)) {
      frames.enabled = true;
      frames.strategy = "skipped: ffmpeg unavailable";
      frames.error = "ffmpeg 不可用（环境体检：" + (ffmpegCheck.detail ?? ffmpegCheck.status) + "）";
      frames.note = ffmpegCheck.hint ?? "安装 FFmpeg 后重试；本次已跳过视频下载与抓帧";
    } else {
      try {
        Object.assign(frames, await captureVideoFrames(session, {
          info, bvid, contentDir, cacheDir, subtitle, timestamps, quality, maxFrames,
          downloadVideo, keepVideo, maxVideoMinutes, maxDownloadMb,
          detectScenes, sceneThreshold, sharpFrames,
        }));
      } catch (error) {
        signal?.throwIfAborted();
        frames.error = String(error?.message ?? error);
      }
    }
  }

  // 可选视觉描述：把帧图交给视觉模型（本地 Ollama / OpenAI 兼容云端），画面内容转文字，供无视觉能力的主模型使用
  if (visionProvider !== "none" && frames.enabled && frames.frames.length > 0) {
    const visionOpts = {
      provider: visionProvider,
      baseUrl: visionBaseUrl,
      model: visionModel,
      apiKey: visionApiKey,
      prompt: visionPrompt,
      promptByModel: visionPromptByModel,
      maxFrames: visionMaxFrames,
    };
    try {
      const described = await describeFramesWithVision(frames.frames, visionOpts, signal);
      let index = 0;
      let okCount = 0;
      for (const frame of frames.frames) {
        if (frame.has_image && frame.path && index < described.length) {
          const d = described[index++];
          frame.description = d.description;
          frame.vision_error = d.vision_error;
          frame.citation_hint = d.citation_hint ?? "";
          if (d.description) okCount++;
        }
      }
      frames.note = (frames.note ? frames.note + " | " : "") +
        "vision: described " + okCount + "/" + described.length + " frames via " +
        visionProvider + "/" + (resolveVisionModel(visionModel) ?? visionModel);
    } catch (error) {
      if (signal?.aborted) throw error;
      frames.note = (frames.note ? frames.note + " | " : "") +
        "vision: failed — " + String(error?.message ?? error).slice(-140);
    }
  }

  signal?.throwIfAborted();
  const elapsed = Math.round((Date.now() - started) / 10) / 100;
  return {
    success: true,
    bvid,
    elapsed_seconds: elapsed,
    extracted_at: new Date().toISOString(),
    metadata: {
      title: info.title,
      url: info.url,
      description: info.description,
      uploader: info.uploader,
      duration: info.duration,
      pubdate: info.pubdate,
      cover: info.cover,
      category: info.category,
      pages: info.pages,
      page: info.page,
      cid: info.cid,
      part_title: info.part_title,
      stats: info.stats,
    },
    chapters,
    // Existing JS callers still receive the raw transcript. A focused read
    // should not send the unrelated remainder back through the DSH transport.
    transcript: reading ? { ...subtitle, text: page?.body ?? "", segments: [] } : subtitle,
    ...(page ? { transcript_page: page } : {}),
    comments,
    danmaku: { ...danmaku, requested: requestDanmaku },
    frames,
  };
}
