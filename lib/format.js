/**
 * Model-facing formatting of one extraction value. Bounded: the model gets
 * a readable digest (transcript capped, top comments/danmaku only) plus
 * absolute paths for every captured frame so it can read_image on demand.
 *
 * @module dsh-bilibili/format
 */

import { formatTime } from "./keyframes.js";
import { pickDanmakuPeaks } from "./danmaku.js";
import { transcriptPage, TRANSCRIPT_CAP } from "./transcript.js";
export { pickDanmakuPeaks } from "./danmaku.js";
export { formatTranscriptWithTimestamps } from "./transcript.js";

const COMMENT_CAP = 10;
const DANMAKU_MESSAGE_CAP = 10;
const DANMAKU_SAMPLE_CAP = 30;

/** 环境体检状态的中文展示名（bilibili_doctor 面向用户渲染用）。 */
const STATUS_ZH = { ok: "通过", info: "提示", warn: "警告", missing: "缺失", unreachable: "不可达", error: "异常" };

/**
 * 环境体检报告 → 提取结果里的精简段落（只列需要行动的项目：warn/missing/unreachable/error）。
 * 全部通过时一行带过；info（不涉及/可选提示）不进提取摘要，避免噪音。
 */
export function formatEnvironment(env) {
  if (!Array.isArray(env?.checks) || !env.checks.length) return [];
  const actionable = env.checks.filter(
    (c) => c && (c.status === "warn" || c.status === "missing" || c.status === "unreachable" || c.status === "error"),
  );
  const lines = [
    "--- Environment check (" +
    (actionable.length === 0 ? "all pass" : actionable.length + " issue(s)") +
    ", checked " + (env.checked_at ?? "unknown") + ") ---",
  ];
  if (actionable.length === 0) {
    lines.push("已执行的必需检查全部通过，服务可达不代表实际转写或识图已验证。");
    return lines;
  }
  for (const c of actionable) {
    lines.push(
      "  [" + c.status + "] " + c.label + (c.detail ? ": " + c.detail : "") +
      (c.hint ? " — 处理建议: " + c.hint : ""),
    );
  }
  return lines;
}

/**
 * bilibili_doctor 工具的面向用户渲染：中文可读的完整体检报告。
 * 绝不输出原始凭证值（报告本身不含 SESSDATA，只有状态）。
 */
export function renderEnvReport(value) {
  const out = [];
  const summary = value?.summary ?? {};
  const checks = Array.isArray(value?.checks) ? value.checks.filter(Boolean) : [];
  if (!checks.length) return "没有可用的环境检查结果，请重新运行体检。";
  const actionable = checks.filter((c) => ["warn", "missing", "unreachable", "error"].includes(c.status));
  const infos = checks.filter((c) => c.status === "info");
  out.push("=== 环境体检（dsh-bilibili）===");
  out.push(
    "检查时间: " + (value?.checked_at ?? "未知") +
    " | 通过 " + (summary.ok ?? 0) + " 项，待处理 " + actionable.length + " 项" +
    (infos.length > 0 ? "，提示 " + infos.length + " 项" : ""),
  );
  if (actionable.length === 0 && infos.length === 0) {
    out.push("全部检查通过。服务连通性检查不执行实际转写或识图。");
    return out.join("\n");
  }
  if (actionable.length === 0) {
    out.push("启用项全部通过（以下为未启用或可选提示）：");
  }
  for (const c of [...actionable, ...infos]) {
    out.push("- [" + (STATUS_ZH[c.status] ?? c.status) + "] " + c.label + (c.detail ? "：" + c.detail : ""));
    if (c.hint) out.push("  处理建议: " + c.hint);
  }
  out.push("");
  out.push("说明：体检在首次提取时自动执行并缓存约 1 小时；安装/更新依赖或改动配置后，可用 refresh=true 强制重检。");
  return out.join("\n");
}

function capText(text, cap) {
  if (text.length <= cap) return text;
  return text.slice(0, cap) + "\n[... truncated " + (text.length - cap) + " chars]";
}

function formatIsoDate(value) {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return "";
    const d = new Date(value * 1000);
    return Number.isNaN(d.getTime()) ? "" : d.toISOString().slice(0, 10);
  }
  if (typeof value === "string" && value.trim()) {
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? "" : new Date(ms).toISOString().slice(0, 10);
  }
  return "";
}

/**
 * 兼容旧版 JS 调用的截断摘要。DSH 工具改用 transcriptPage 逐页读取。
 * （每 chunkSeconds 取该桶首句），让模型对长视频仍有全局认知，
 * 能指出「19:00 附近需要看画面」这类后部时刻。
 */
export function capTranscriptSmart(segments, text, cap = TRANSCRIPT_CAP, chunkSeconds = 300) {
  const body = String(text ?? "");
  if (body.length <= cap) return body;
  const segs = Array.isArray(segments) ? segments : [];
  const headLen = Math.floor(cap * 0.4);
  const head = body.slice(0, headLen);
  const lines = [];
  let bucket = -1;
  for (const seg of segs) {
    const b = Math.floor((Number(seg.start) || 0) / chunkSeconds);
    if (b <= bucket) continue;
    bucket = b;
    const snippet = String(seg.text ?? "").trim().slice(0, 60);
    if (snippet) lines.push("[" + formatTime(seg.start) + "] " + snippet);
    if (lines.length >= 60) break;
  }
  return head +
    "\n\n[... truncated " + (body.length - head.length) + " chars]" +
    "\n[全文时间索引（每" + (chunkSeconds / 60) + "分钟首句，用于定位后部时刻）]\n" +
    lines.join("\n");
}

export function formatExtraction(value, { framesOnly = false } = {}) {
  if (!value || value.success !== true) {
    return "[bilibili_extract] extraction failed: " + String(value?.error ?? "unknown error") +
      (value?.coverage ? "\n" + value.coverage : "");
  }
  framesOnly = framesOnly && Boolean(value.frames?.enabled);

  const out = [];
  const meta = value.metadata ?? {};
  const stats = meta.stats ?? {};

  out.push("=== Bilibili video content extraction ===");
  if (value.coverage) out.push(value.coverage);
  out.push("Title: " + meta.title);
  out.push("Uploader: " + (meta.uploader?.name ?? "unknown"));
  out.push("Duration: " + formatTime(meta.duration) + (meta.category ? " | Category: " + meta.category : ""));
  const videoUrl = meta.url || (value.bvid ? "https://www.bilibili.com/video/" + value.bvid + (meta.page > 1 ? "?p=" + meta.page : "") : "");
  if (videoUrl) out.push("URL: " + videoUrl);
  const pubDate = formatIsoDate(meta.pubdate);
  const extDate = formatIsoDate(value.extracted_at);
  if (pubDate || extDate) {
    out.push("Dates: " + [pubDate && "published " + pubDate, extDate && "extracted " + extDate].filter(Boolean).join(" | "));
  }
  out.push("BV: " + value.bvid + " | Pages: " + (meta.pages ?? 1));
  if (meta.pages > 1 && meta.page) out.push("Selected part: P" + meta.page + (meta.part_title ? " — " + meta.part_title : ""));
  out.push("Stats: views " + (stats.views ?? 0) + " | likes " + (stats.likes ?? 0) +
    " | coins " + (stats.coins ?? 0) + " | favorites " + (stats.favorites ?? 0) +
    " | comments " + (stats.comments ?? 0) +
    (value.danmaku?.requested ? " | danmaku " + (stats.danmaku ?? 0) : ""));
  if (meta.description && meta.description !== "-") out.push("Description: " + capText(meta.description, 500));

  const envSection = formatEnvironment(value.environment);
  if (envSection.length > 0) {
    out.push("");
    out.push(...envSection);
  }

  const chapters = Array.isArray(value.chapters) ? value.chapters : [];
  if (!framesOnly && chapters.length > 0) {
    out.push("");
    out.push("--- Native chapters ---");
    for (const ch of chapters) {
      if (!ch?.title || !Number.isFinite(ch.start)) continue;
      out.push("  [" + formatTime(ch.start) + (ch.end > ch.start ? "-" + formatTime(ch.end) : "") + "] " + capText(String(ch.title), 160));
    }
  }

  const transcript = value.transcript ?? {};
  out.push("");
  if (framesOnly && transcript.text) {
    out.push("定向抓帧只展示帧附近的字幕，完整文稿请单独读取。");
  } else if (transcript.text || value.transcript_page) {
    out.push("--- Transcript ---");
    out.push("source: " + transcript.source + " | language: " + (transcript.language ?? "unknown") +
      " | segments: " + (transcript.total_segments ?? 0));
    if (transcript.note) out.push(transcript.note);
    out.push("");
    const page = value.transcript_page ?? transcriptPage(transcript);
    if (page.mode !== "full") {
      out.push("局部材料 (" + page.mode + ")，不代表全文。未找到答案或存在冲突时扩大范围，必要时从头顺序读取。");
    }
    if (page.body) {
      out.push("本次范围 " + (page.start + 1) + "–" + page.end + " / " + page.total + " 字符" +
        (page.mode === "full" ? "（带时间标记的文稿）" : "（所选内容）"));
      out.push(page.body);
    } else {
      out.push("当前条件未匹配到字幕。请换关键词或改读全文，不可推断视频未涉及该内容。");
    }
    if (page.next_cursor) {
      out.push("还有 " + (page.total - page.end) + " 字符。以相同 URL 和筛选条件再次调用 bilibili_extract，传入 transcript_cursor=\"" +
        page.next_cursor + "\"，无需抓帧。");
    } else if (page.mode === "full") {
      out.push("已到文稿末尾。" + (page.start ? "本次仅含末段，完整笔记还需核对前面各段。" : ""));
    }
  } else {
    out.push("No transcript available. " + (transcript.note ?? ""));
  }

  const danmaku = value.danmaku ?? {};
  if (!framesOnly && (danmaku.total ?? 0) > 0) {
    out.push("");
    out.push("--- Danmaku (total " + danmaku.total + ") ---");
    const top = (danmaku.top_messages ?? []).slice(0, DANMAKU_MESSAGE_CAP);
    if (top.length > 0) {
      out.push("Top repeated messages:");
      for (const item of top) out.push("  [" + item.text + "] x" + item.count);
    }
    const samples = (danmaku.timeline_samples ?? pickDanmakuPeaks(danmaku.samples, 60, 4, DANMAKU_SAMPLE_CAP)).slice(0, DANMAKU_SAMPLE_CAP);
    if (samples.length > 0) {
      out.push("Timeline samples:");
      for (const sample of samples) out.push("  " + formatTime(sample.time) + " " + sample.text);
    }
  } else if (danmaku.note) out.push("Danmaku unavailable: " + danmaku.note);
  else if (!framesOnly && danmaku.requested) out.push("Danmaku: no samples returned for this part.");

  const comments = value.comments ?? {};
  if (!framesOnly && (comments.fetched ?? 0) > 0) {
    out.push("");
    const shown = (comments.comments ?? []).slice(0, COMMENT_CAP);
    out.push("--- Hot comments (total " + (comments.total ?? 0) + ", showing " + shown.length + ") ---");
    for (const comment of shown) {
      out.push("  [" + comment.user + "] " + capText(String(comment.content ?? ""), 400) + " (likes " + (comment.likes ?? 0) + ")");
      for (const reply of (comment.replies ?? []).slice(0, 2)) {
        out.push("    - [" + reply.user + "] " + capText(String(reply.content ?? ""), 160) + " (likes " + (reply.likes ?? 0) + ")");
      }
    }
  } else if (comments.note) out.push("Comments unavailable: " + comments.note);

  const frames = value.frames ?? {};
  if (frames.enabled || frames.error) {
    out.push("");
    out.push("--- Keyframes (" + (frames.strategy ?? "") + ") ---");
    if (frames.mode) out.push("capture mode: " + frames.mode + (frames.note ? " — " + frames.note : ""));
    const list = frames.frames ?? [];
    if (list.length === 0) {
      out.push("No frames captured." + (frames.error ? " Error: " + frames.error : ""));
    } else {
      for (const frame of list) {
        let line = "  frame " + formatTime(frame.time) + " | reason: " + frame.reason;
        if (frame.evidence_id) line += " | frame_id: " + frame.evidence_id;
        if (frame.goal) line += " | 核查目标: " + frame.goal;
        if (frame.subtitle_text) line += " | subtitle: " + capText(frame.subtitle_text, 60);
        if (frame.has_image) line += " | image: " + frame.path;
        else line += " | no image" + (frame.error ? " (" + frame.error + ")" : "");
        if (frame.requested_time !== null && frame.requested_time !== undefined &&
          Math.abs(frame.time - frame.requested_time) >= 0.5) {
          line += " | 原始请求 " + formatTime(frame.requested_time);
        }
        if (frame.description) line += "\n    vision: " + capText(frame.description, 300);
        else if (frame.vision_error) line += "\n    vision error: " + frame.vision_error;
        if (frame.citation_hint) line += " | 配图建议: " + (frame.citation_hint === "suitable" ? "适合" : "不适合");
        out.push(line);
      }
      const hasVision = list.some((f) => Boolean(f.description || f.citation_hint));
      if (hasVision) {
        out.push("Use visual descriptions to fold on-screen facts (charts, UI, numbers, exact names) into the note and fix ASR typos. Cite only frames marked 配图建议=适合 (clear and informative); skip pure talking-head or blurry frames, at most 1-2 images per section. Use the read_image tool with a frame path if your model supports image input; otherwise rely on the vision descriptions.");
      } else {
        out.push("Use the read_image tool with a frame path if your model supports image input to fold on-screen details (charts, UI, numbers, exact names) into the note and fix ASR typos; otherwise do not guess unseen visual details.");
      }
    }
  }

  out.push("");
  out.push("Extraction took " + (value.elapsed_seconds ?? 0) + "s. Only cite material you have actually read or seen.");
  return out.join("\n");
}

