import z from "@deepseek-ai/schemastery";

const EXTRACT_DEFAULTS = {
  commentLimit: 20,
  maxFrames: 6,
  extractFrames: true,
  downloadVideo: true,
  keepVideo: false,
  maxVideoMinutes: 30,
  maxDownloadMb: 800,
  quality: 32,
  detectScenes: true,
  sceneThreshold: 0.4,
  sharpFrames: true,
  asrProvider: "bcut",
  whisperBin: "whisper-cli",
  whisperModel: "medium",
  whisperModelDir: "",
  whisperLanguage: "zh",
  whisperThreads: 0,
  sherpaBin: "",
  sherpaModel: "",
  sherpaModelType: "sense-voice",
  sherpaTokens: "",
  sherpaThreads: 0,
  visionProvider: "none",
  visionBaseUrl: "",
  visionModel: "medium",
  visionApiKey: "",
  visionPrompt: "",
  visionPromptByModel: {},
  visionMaxFrames: 6,
  framesDir: "",
};

export const DEFAULT_CONFIG = {
  ...EXTRACT_DEFAULTS,
  sessdata: "",
  summaryTemplate: "",
  timeoutMs: 300000,
};

// Derive the Cordis schema and extraction allowlist from the same defaults.
// Never copy the configured legacy cookie into an extraction session.
function schemaFor(value) {
  if (typeof value === "number") return z.number().default(value);
  if (typeof value === "boolean") return z.boolean().default(value);
  if (typeof value === "string") return z.string().default(value);
  return z.dict(z.string()).default(value);
}

export const Config = z.object(Object.fromEntries(
  Object.entries(DEFAULT_CONFIG).map(([key, value]) => [key, schemaFor(value)]),
));

export function extractionConfig(config) {
  return Object.fromEntries(Object.keys(EXTRACT_DEFAULTS).map(key => [key, config[key]]));
}

export function clampInteger(value, fallback, min, max) {
  const n = Number(value);
  const configured = Number(fallback);
  const selected = Number.isInteger(n) ? n : Number.isInteger(configured) ? configured : min;
  return Math.min(Math.max(selected, min), max);
}
