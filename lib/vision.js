import { readFile } from "node:fs/promises";
import { webUrl } from "./api.js";
import { requestSignal } from "./request.js";

/** Map tier names to Ollama tags or llama-server aliases. */
const VISION_TIERS = {
  low: "qwen3-vl:2b",
  small: "qwen3-vl:2b",
  medium: "qwen3-vl:4b",
  high: "qwen3-vl:8b",
  large: "qwen3-vl:8b",
};

/** Resolve the vision model name: tier keyword → recommended model name; explicit names pass through. */
export function resolveVisionModel(visionModel) {
  const model = String(visionModel ?? "").trim();
  if (!model) return undefined;
  return VISION_TIERS[model.toLowerCase()] ?? model;
}

/** Bundled default prompt: understand the frame's CONTENT (not OCR transcription), for gap-filling. */
export const DEFAULT_VISION_PROMPT =
  "你是视频画面分析助手。用中文客观描述这张视频截图所展示的内容，重点提供语音文稿中缺失的视觉信息：" +
  "① 画面主体（人物/场景/产品/界面）；② 正在进行的操作、演示或对比；③ 与视频主题相关的关键细节。" +
  "画面中的文字只需转述与理解内容相关的要点（如标题、关键数字、图表结论），不要逐字转录。" +
  "要求 2-3 句话，只描述事实，不评价、不推测画面之外的内容。" +
  "若画面只是主持人口播、无信息量，回复「纯口播画面，无补充信息」。" +
  "最后单独一行输出「配图建议：适合」或「配图建议：不适合」（适合=画面清晰、信息明确、能帮助读者理解视频内容；不适合=纯口播、模糊、无信息量）。";

/** MiniCPM-V family prompt: same content-understanding task, denser detail on charts/demos. */
const VISION_PROMPT_MINICPMV =
  "你是视频画面分析助手。请理解并描述这张视频截图的内容：画面里发生了什么、展示了什么，" +
  "与视频主题相关的关键细节要提到；若画面中有图表或演示，说明它传达的结论。" +
  "画面中的文字只需转述要点（标题、关键数字），不要逐字转录。" +
  "用中文、2-3 句话、只描述事实。" +
  "若画面只是主持人口播、无信息量，回复「纯口播画面，无补充信息」。" +
  "最后单独一行输出「配图建议：适合」或「配图建议：不适合」（适合=画面清晰、信息明确、能帮助读者理解视频内容；不适合=纯口播、模糊、无信息量）。";

/** English prompt for moondream2. */
const VISION_PROMPT_MOONDREAM2 =
  "Describe the content of this video frame: what is happening, what is being shown or demonstrated, " +
  "and any key details relevant to the topic. Mention visible text only as brief key points " +
  "(e.g., a headline or a key number); do not transcribe everything. " +
  "Answer in 2-3 sentences, facts only. " +
  "If the frame is just a person talking with no visual information, reply 'talking head, no visual info'. " +
  "End with a separate line: 'citation: suitable' or 'citation: unsuitable' " +
  "(suitable = the frame is clear and helps readers understand the video; unsuitable = talking head, blurry, or uninformative).";

/** Compact instructions for small models covering visible details, uncertainty and citation suitability. */
export const VISION_PROMPT_SHORT =
  "看这张视频截图，用中文描述画面内容：画面里有什么、在发生什么。" +
  "只描述事实，不超过 2 句话，不确定的细节不要写。" +
  "若画面只是主持人口播，回复「纯口播画面」。" +
  "最后单独一行输出「配图建议：适合」或「配图建议：不适合」" +
  "（适合=画面清晰、有信息量、能帮读者理解视频内容；不适合=纯口播、模糊、无信息量）。";

/** Pick the vision prompt for a model: user overrides (exact model → tier → global), then bundled family/tier prompts. */
export function resolveVisionPrompt(model, userPrompt, userPromptByModel) {
  const m = String(model ?? "").trim();
  const byModel = userPromptByModel && typeof userPromptByModel === "object" ? userPromptByModel : {};
  const globalPrompt = String(userPrompt ?? "").trim();
  if (m) {
    const exact = byModel[m] ?? byModel[m.toLowerCase()];
    if (exact && String(exact).trim()) return String(exact).trim();
  }
  const lower = m.toLowerCase();
  const tier = lower === "low" || lower === "small"
    ? "low"
    : lower === "high" || lower === "large"
      ? "high"
      : /(?<!\d)(?:0\.5|1|1\.5|2|3)b|small|tiny/i.test(lower)
        ? "low"
        : /(?<!\d)8b|32b|72b|235b/i.test(lower)
          ? "high"
          : "medium";
  const tierOverride = byModel[tier];
  if (tierOverride && String(tierOverride).trim()) return String(tierOverride).trim();
  if (globalPrompt) return globalPrompt;
  if (lower.startsWith("moondream")) return VISION_PROMPT_MOONDREAM2;
  if (lower.startsWith("minicpm")) return VISION_PROMPT_MINICPMV;
  if (tier === "low") return VISION_PROMPT_SHORT;
  return DEFAULT_VISION_PROMPT;
}

/** Extract the per-frame citation hint ("suitable"/"unsuitable"/"") from a vision description. */
export function parseCitationHint(text) {
  const s = String(text ?? "");
  const zh = /配图建议\s*[:：]?\s*(适合|不适合)/.exec(s);
  if (zh) return zh[1] === "适合" ? "suitable" : "unsuitable";
  const en = /citation\s*[:：]?\s*(suitable|unsuitable)/i.exec(s);
  if (en) return en[1].toLowerCase();
  return "";
}

/** Build an OpenAI-compatible chat/completions vision request (image as base64 data URL). */
export function buildVisionRequest(imageBytes, opts) {
  const prompt = String(opts?.prompt ?? "").trim() || DEFAULT_VISION_PROMPT;
  const model = resolveVisionModel(opts?.model) ?? "qwen3-vl:8b";
  const headers = { "Content-Type": "application/json" };
  if (opts?.apiKey) headers.Authorization = "Bearer " + opts.apiKey;
  const body = {
    model,
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: prompt },
          {
            type: "image_url",
            image_url: { url: "data:image/jpeg;base64," + Buffer.from(imageBytes).toString("base64") },
          },
        ],
      },
    ],
    max_tokens: 300,
  };
  return { headers, body };
}

/** Parse an OpenAI-compatible chat/completions response into plain text. */
export function parseChatCompletion(json) {
  const content = json?.choices?.[0]?.message?.content;
  return typeof content === "string" ? content.trim() : "";
}

const VISION_TIMEOUT_MS = 60000;

/** Resolve the vision endpoint URL for the given provider. */
export function resolveVisionBaseUrl(provider, baseUrl) {
  const configured = String(baseUrl ?? "").trim();
  if (configured) {
    const url = webUrl(configured);
    return url && !url.search && !url.hash ? url.href.replace(/\/+$/, "") : "";
  }
  if (provider === "ollama") return "http://localhost:11434/v1";
  if (provider === "llama-cpp") return "http://localhost:8080/v1";
  return "";
}

/**
 * Describe captured frames with a configured vision model (local Ollama or any
 * OpenAI-compatible endpoint). One request per frame, sequential, bounded by
 * visionMaxFrames; a per-frame failure is recorded and the loop continues.
 * Best-effort: the caller degrades gracefully when this throws.
 */
export async function describeFramesWithVision(frames, opts, signal) {
  const baseUrl = resolveVisionBaseUrl(opts.provider, opts.baseUrl);
  if (!baseUrl) throw new Error("vision endpoint not configured (visionBaseUrl)");
  const cap = Math.min(Math.max(Number(opts.maxFrames) || 4, 1), 20);
  const target = (frames ?? []).filter((f) => f.has_image && f.path).slice(0, cap);
  const prompt = resolveVisionPrompt(opts.model, opts.prompt, opts.promptByModel);
  const results = [];
  for (const frame of target) {
    signal?.throwIfAborted();
    let imageBytes;
    try {
      imageBytes = opts.loadImage ? await opts.loadImage(frame) : await readFile(frame.path, { signal });
    } catch (error) {
      signal?.throwIfAborted();
      results.push({ time: frame.time, description: "", vision_error: "frame file unreadable: " + String(error?.message ?? error), citation_hint: "" });
      continue;
    }
    signal?.throwIfAborted();
    const { headers, body } = buildVisionRequest(imageBytes, { ...opts, prompt });
    try {
      const resp = await fetch(baseUrl + "/chat/completions", {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        redirect: "error",
        signal: requestSignal(signal, VISION_TIMEOUT_MS),
      });
      if (!resp.ok) {
        await resp.body?.cancel().catch(() => {});
        throw new Error("vision HTTP " + resp.status);
      }
      const json = await resp.json();
      const description = parseChatCompletion(json);
      results.push({
        time: frame.time,
        description,
        vision_error: description ? null : "empty vision response",
        citation_hint: parseCitationHint(description),
      });
    } catch (error) {
      if (signal?.aborted) throw error; // caller cancelled
      results.push({ time: frame.time, description: "", vision_error: String(error?.message ?? error).slice(-160), citation_hint: "" });
    }
  }
  return results;
}
