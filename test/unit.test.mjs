// 运行：node --test test/unit.test.mjs （完整测试用 npm test）
// 网络相关（真实提取/ASR/ffmpeg）不在此套件内，保留为手动验证。

import { test } from "node:test";
import assert from "node:assert/strict";
import { selectKeyframeTimestamps, formatTime } from "../lib/keyframes.js";
import { parseSubtitleBody, nearestSubtitleText, guessStreamExt, parseWhisperTime, parseWhisperJson, resolveWhisperModel, parseSherpaText, parseSherpaResults, buildWhisperArgs, buildSherpaArgs, resolveVisionModel, buildVisionRequest, parseChatCompletion, DEFAULT_VISION_PROMPT, resolveVisionBaseUrl, resolveVisionPrompt, parseCitationHint, VISION_PROMPT_SHORT, pickNearestPeak, parseBlurMetadata, normalizeRequestedTimestamps, parseViewPoints } from "../lib/extractor.js";
import { formatExtraction, capTranscriptSmart, pickDanmakuPeaks, formatEnvironment, renderEnvReport, formatTranscriptWithTimestamps } from "../lib/format.js";
import { summarizeChecks, ASR_PROVIDERS } from "../lib/envcheck.js";
import { readFileSync } from "node:fs";
import semver from "semver";

const SUBTITLE_SEGS = [
  { start: 0, end: 5, text: "大家好今天聊聊" },
  { start: 30, end: 35, text: "如图所示的界面" },
];

const SCENE_PEAKS = [
  { time: 12, reason: "scene change", text: "" },
  { time: 33, reason: "scene change", text: "" },
  { time: 60, reason: "scene change", text: "" },
];

test("自动选帧：场景峰保留 + 排序 + 封顶", () => {
  const plan = selectKeyframeTimestamps(SUBTITLE_SEGS, 120, 5, SCENE_PEAKS);
  assert.equal(plan.length, 5, "capped at maxFrames");
  assert.ok(plan.some((p) => p.reason === "scene change"), "scene peaks kept");
  for (let i = 1; i < plan.length; i++) {
    assert.ok(plan[i].time > plan[i - 1].time, "sorted ascending");
  }
});

test("自动选帧：补齐（有场景峰时按空档补）", () => {
  const plan = selectKeyframeTimestamps(SUBTITLE_SEGS, 120, 5, SCENE_PEAKS);
  assert.ok(plan.some((p) => p.reason === "gap backfill"), "backfill present");
});

test("自动选帧：不做关键词猜测（语义判断交给主 Agent）", () => {
  const plan = selectKeyframeTimestamps(
    [{ start: 0, end: 5, text: "如图所示的界面展示对比数据，看这里，就是它" }],
    60, 3, [],
  );
  assert.ok(!plan.some((p) => p.reason.includes("subtitle")), "no keyword-based picks");
  assert.ok(plan.every((p) => p.reason === "even interval"), "only even backfill without scene signal");
});

test("无字幕：场景峰优先 + 均匀补齐", () => {
  const plan = selectKeyframeTimestamps([], 100, 3, SCENE_PEAKS);
  assert.equal(plan.length, 3, "capped");
  assert.ok(plan.some((p) => p.reason === "scene change"), "peaks kept");
});

test("全空输入不崩溃", () => {
  assert.deepEqual(selectKeyframeTimestamps([], 0, 6), []);
});

test("短视频没有场景峰时抓取中间帧", () => {
  assert.deepEqual(selectKeyframeTimestamps(undefined, 10, 3).map((frame) => frame.time), [5]);
});

test("formatTime", () => {
  assert.equal(formatTime(75), "1:15");
  assert.equal(formatTime(0), "0:00");
  assert.equal(formatTime(3661), "61:01");
});

test("parseSubtitleBody：跳空段 + 拼文", () => {
  const parsed = parseSubtitleBody({
    body: [
      { from: 0, to: 4, content: "第一句" },
      { from: 5, to: 9, content: "   " },
      { from: 10, to: 14, content: "第二句" },
    ],
  });
  assert.equal(parsed.segments.length, 2, "blank skipped");
  assert.equal(parsed.text, "第一句\n第二句");
  assert.deepEqual(parsed.segments[1], { start: 10, end: 14, text: "第二句" });
});

test("parseSubtitleBody：忽略无效段并按播放时间排列", () => {
  const { segments, text } = parseSubtitleBody({ body: [
    { from: "3", to: 4, content: "第二段" },
    null,
    { from: 1, to: 2, content: "第一段" },
    { from: 5, to: 4, content: "无效" },
  ] });
  assert.deepEqual(segments.map((item) => item.start), [1, 3]);
  assert.equal(text, "第一段\n第二段");
});

test("nearestSubtitleText：±2s 窗口", () => {
  assert.equal(nearestSubtitleText(32, SUBTITLE_SEGS), "如图所示的界面");
  assert.equal(nearestSubtitleText(70, SUBTITLE_SEGS), "", "far away -> empty");
  assert.equal(nearestSubtitleText(32, undefined), "", "no segments -> empty");
});

test("guessStreamExt", () => {
  assert.equal(guessStreamExt("https://x.com/a.m3u8?token=1"), ".m3u8");
  assert.equal(guessStreamExt("https://x.com/a.mp4"), ".mp4");
  assert.equal(guessStreamExt("https://x.com/a.m4s"), ".mp4");
  assert.equal(guessStreamExt("https://x.com/a.flv"), ".flv");
  assert.equal(guessStreamExt("https://x.com/unknown"), ".flv", "default flv");
});

test("formatExtraction：失败分支", () => {
  const text = formatExtraction({ success: false, error: "cannot parse" });
  assert.ok(text.includes("cannot parse"));
});

test("formatExtraction：成功摘要关键元素", () => {
  const value = {
    success: true, bvid: "BVTEST", elapsed_seconds: 1.2,
    metadata: { title: "测试视频", uploader: { name: "up" }, duration: 60, category: "科技", pages: 1, description: "-", stats: {} },
    transcript: { source: "subtitle", language: "zh", text: "你好", segments: [], total_segments: 1, note: "" },
    comments: { total: 0, fetched: 0, comments: [], note: "" },
    danmaku: { total: 0, top_messages: [], samples: [], note: "" },
    frames: { enabled: true, strategy: "requested timestamps", mode: "local", note: "cache", frames: [{ time: 12, reason: "requested timestamp", subtitle_text: "如图", has_image: true, path: "C:/t.jpg", error: null }], error: null },
  };
  const text = formatExtraction(value);
  assert.ok(text.includes("测试视频"), "title");
  assert.ok(text.includes("BVTEST"), "bvid");
  assert.ok(text.includes("read_image"), "read_image hint");
  assert.ok(text.includes("capture mode: local"), "mode line");
  assert.ok(text.includes("C:/t.jpg"), "frame path");
});

test("parseWhisperTime：MM:SS,mmm 与 HH:MM:SS,mmm", () => {
  assert.equal(parseWhisperTime("00:01:15,500"), 75.5);
  assert.equal(parseWhisperTime("01:15,500"), 75.5);
  assert.equal(parseWhisperTime("00:00:00,000"), 0);
  assert.equal(parseWhisperTime("bad"), undefined);
});

test("parseWhisperJson：offsets(毫秒) → 秒 + 跳空段", () => {
  const segs = parseWhisperJson({
    transcription: [
      { text: " 第一句 ", offsets: { from: 0, to: 520 } },
      { text: "第二句", offsets: { from: 1000, to: 2500 } },
      { text: "   ", offsets: { from: 2500, to: 2600 } },
    ],
  });
  assert.equal(segs.length, 2, "blank skipped");
  assert.deepEqual(segs[0], { start: 0, end: 0.52, text: "第一句" });
  assert.deepEqual(segs[1], { start: 1, end: 2.5, text: "第二句" });
});

test("parseWhisperJson：无 offsets 时回退解析 timestamps", () => {
  const segs = parseWhisperJson({
    transcription: [{ text: "你好", timestamps: { from: "00:00:03,000", to: "00:00:05,000" } }],
  });
  assert.deepEqual(segs, [{ start: 3, end: 5, text: "你好" }]);
});

test("resolveWhisperModel：低中高三档映射", () => {
  assert.ok(resolveWhisperModel("low", "", "").endsWith("ggml-small.bin"), "low → small");
  assert.ok(resolveWhisperModel("medium", "", "").endsWith("ggml-medium.bin"), "medium → medium");
  assert.ok(resolveWhisperModel("high", "", "").endsWith("ggml-large-v3.bin"), "high → large-v3");
  assert.ok(resolveWhisperModel("large-v3", "", "").endsWith("ggml-large-v3.bin"), "large-v3 literal");
});

test("resolveWhisperModel：目录拼接与字面路径", () => {
  assert.equal(resolveWhisperModel("medium", "D:/models", "").replace(/\\/g, "/"), "D:/models/ggml-medium.bin");
  assert.equal(resolveWhisperModel("C:/x/my.bin", "", ""), "C:/x/my.bin", "literal path kept");
  assert.equal(resolveWhisperModel("small", "", "D:/whisper/whisper-cli.exe").replace(/\\/g, "/"), "D:/whisper/models/ggml-small.bin");
  assert.equal(resolveWhisperModel("", "", ""), undefined, "empty → undefined");
});

test("parseSherpaText：带时间戳行（--> / - / 方括号）", () => {
  const segs = parseSherpaText([
    "00:00:00.000 --> 00:00:02.400: 第一句",
    "00:00:02.400 - 00:00:05.000  第二句",
    "[00:00:05.000 --> 00:00:07.000] 第三句",
  ].join("\n"));
  assert.equal(segs.length, 3);
  assert.deepEqual(segs[0], { start: 0, end: 2.4, text: "第一句" });
  assert.deepEqual(segs[1], { start: 2.4, end: 5, text: "第二句" });
  assert.deepEqual(segs[2], { start: 5, end: 7, text: "第三句" });
});

test("parseSherpaText：无时间戳回退为单段", () => {
  assert.deepEqual(parseSherpaText("你好 世界"), [{ start: 0, end: 0, text: "你好 世界" }]);
  assert.deepEqual(parseSherpaText(""), []);
});

test("resolveVisionModel：低中高三档映射与显式名透传", () => {
  assert.equal(resolveVisionModel("low"), "qwen3-vl:2b");
  assert.equal(resolveVisionModel("medium"), "qwen3-vl:4b");
  assert.equal(resolveVisionModel("high"), "qwen3-vl:8b");
  assert.equal(resolveVisionModel("large"), "qwen3-vl:8b", "large alias -> 8b");
  assert.equal(resolveVisionModel("qwen3-vl:4b"), "qwen3-vl:4b", "explicit 4b tag kept");
  assert.equal(resolveVisionModel("minicpm-v"), "minicpm-v", "explicit name kept");
  assert.equal(resolveVisionModel("gpt-4o-mini"), "gpt-4o-mini", "cloud id kept");
  assert.equal(resolveVisionModel(""), undefined, "empty -> undefined");
});

test("buildVisionRequest：base64 data URL + model/prompt + apiKey header", () => {
  const bytes = Buffer.from("fakejpeg");
  const req = buildVisionRequest(bytes, { model: "medium", prompt: "", apiKey: "" });
  assert.equal(req.body.model, "qwen3-vl:4b", "tier resolved (medium -> 4b)");
  assert.ok(req.body.messages[0].content[1].image_url.url.startsWith("data:image/jpeg;base64,"), "data url");
  assert.equal(req.body.messages[0].content[1].image_url.url, "data:image/jpeg;base64," + bytes.toString("base64"), "base64 correct");
  assert.equal(req.body.messages[0].content[0].text, DEFAULT_VISION_PROMPT, "default prompt used");
  assert.equal(req.headers.Authorization, undefined, "no key -> no auth header");

  const withKey = buildVisionRequest(bytes, { model: "gpt-4o-mini", prompt: "看图", apiKey: "sk-test" });
  assert.equal(withKey.body.model, "gpt-4o-mini", "explicit model kept");
  assert.equal(withKey.body.messages[0].content[0].text, "看图", "custom prompt used");
  assert.equal(withKey.headers.Authorization, "Bearer sk-test", "auth header present");
});

test("parseChatCompletion：OpenAI 格式解析与容错", () => {
  assert.equal(parseChatCompletion({ choices: [{ message: { content: " 画面描述 " } }] }), "画面描述");
  assert.equal(parseChatCompletion({ choices: [] }), "", "no choices -> empty");
  assert.equal(parseChatCompletion({}), "", "empty json -> empty");
  assert.equal(parseChatCompletion(null), "", "null -> empty");
});

test("resolveVisionBaseUrl：provider 默认地址与显式地址", () => {
  assert.equal(resolveVisionBaseUrl("ollama", ""), "http://localhost:11434/v1", "ollama default");
  assert.equal(resolveVisionBaseUrl("llama-cpp", ""), "http://localhost:8080/v1", "llama-cpp default");
  assert.equal(resolveVisionBaseUrl("openai-compatible", ""), "", "cloud needs explicit url");
  assert.equal(resolveVisionBaseUrl("ollama", "http://10.0.0.5:9999/v1/"), "http://10.0.0.5:9999/v1", "explicit url kept, trailing slash trimmed");
});

test("pickNearestPeak：取距离中心最近的场景峰", () => {
  const peaks = [{ time: 10 }, { time: 13.2 }, { time: 16 }];
  assert.equal(pickNearestPeak(peaks, 14).time, 13.2, "nearest peak picked");
  assert.equal(pickNearestPeak([], 14), null, "empty -> null");
  assert.equal(pickNearestPeak(peaks, NaN), null, "bad center -> null");
});

test("normalizeRequestedTimestamps：输出带 requested_time 原值", () => {
  const segs = [{ start: 0, end: 5, text: "第一句" }];
  const plan = normalizeRequestedTimestamps([3.2, 40], 120, 6, segs);
  assert.equal(plan.length, 2);
  assert.equal(plan[0].time, 3.2);
  assert.equal(plan[0].requested_time, 3.2, "requested_time keeps the original value");
  assert.equal(plan[0].reason, "requested timestamp");
  assert.equal(plan[0].text, "第一句", "subtitle caption still works");
  assert.equal(normalizeRequestedTimestamps([], 120, 6, segs), null);
  assert.equal(normalizeRequestedTimestamps([999], 120, 6, segs), null, "out of range -> null");
});

test("normalizeRequestedTimestamps：5 秒去重", () => {
  const plan = normalizeRequestedTimestamps([10.0, 10.2, 10.4, 40], 120, 6, []);
  assert.equal(plan.length, 2, "near duplicates dropped");
  assert.deepEqual(plan.map((p) => p.time), [10, 40], "keeps first of each cluster, sorted ascending");
  assert.deepEqual(plan.map((p) => p.requested_time), [10, 40], "requested_time survives dedupe");
});

test("parseBlurMetadata：解析模糊分并选出最清晰帧", () => {
  const text = [
    "frame:0 pts:0 pts_time:0",
    "lavfi.blur=40.5",
    "frame:1 pts:33 pts_time:0.0333125",
    "lavfi.blur=8.2",
    "frame:2 pts:66 pts_time:0.0666875",
    "lavfi.blur=12.1",
  ].join("\n");
  const entries = parseBlurMetadata(text, 100);
  assert.equal(entries.length, 3, "3 frames parsed");
  assert.deepEqual(entries[0], { time: 100, blur: 40.5 }, "time offset applied");
  const sharpest = [...entries].sort((a, b) => a.blur - b.blur)[0];
  assert.equal(sharpest.blur, 8.2, "min blur = sharpest");
  assert.equal(parseBlurMetadata("", 0).length, 0, "empty input");
});

test("capTranscriptSmart：长文稿保骨架（前部完整 + 时间索引）", () => {
  const segs = [];
  let text = "";
  for (let i = 0; i < 100; i++) {
    segs.push({ start: i * 60, end: i * 60 + 10, text: "第" + i + "段内容" });
    text += ("第" + i + "段内容").repeat(20);
  }
  const out = capTranscriptSmart(segs, text, 8000);
  assert.ok(out.length < text.length, "compressed");
  assert.ok(out.includes("全文时间索引"), "has time index");
  assert.ok(/\[0:00\]/.test(out), "index entries with timestamps");
  assert.ok(out.includes("[95:00]"), "late-section bucket head discoverable in index");
});

test("Issue #4：提示准确报告正文中实际省略的长度", () => {
  const text = "字".repeat(20_000);
  const output = capTranscriptSmart([{ start: 600, text: "后段索引" }], text, 8_000);
  const marker = /\n\n\[\.\.\. truncated (\d+) chars\]/.exec(output);
  assert.ok(marker);
  const kept = output.slice(0, marker.index);
  assert.ok(text.startsWith(kept));
  assert.equal(Number(marker[1]), text.length - kept.length);
  assert.match(output, /\[10:00\] 后段索引/);
  assert.equal(capTranscriptSmart([], "短文", 8_000), "短文");
  assert.equal(capTranscriptSmart([], text.slice(0, 8_000), 8_000), text.slice(0, 8_000));
  assert.match(formatExtraction({ success: true, metadata: { description: "x".repeat(501) } }), /truncated 1 chars/);
});

test("pickDanmakuPeaks：密度峰采样（片头弹幕不霸榜）", () => {
  const samples = [];
  for (let i = 0; i < 40; i++) samples.push({ time: i, text: "来了" + i });
  for (let i = 0; i < 10; i++) samples.push({ time: 300 + i, text: "高能" + i });
  const picked = pickDanmakuPeaks(samples, 60, 4, 30);
  assert.ok(picked.length <= 30, "capped");
  assert.ok(picked.some((s) => s.text.startsWith("高能")), "peak window included");
});

test("resolveVisionPrompt：优先级链与分模型选择", () => {
  assert.equal(resolveVisionPrompt("qwen3-vl:8b", "", {}), DEFAULT_VISION_PROMPT, "default family");
  assert.equal(resolveVisionPrompt("low", "", {}), VISION_PROMPT_SHORT, "low tier -> short");
  assert.equal(resolveVisionPrompt("qwen3-vl:2b", "", {}), VISION_PROMPT_SHORT, "2b model -> short");
  const mp = resolveVisionPrompt("minicpm-v:8b-2.6-q6_K", "", {});
  assert.ok(mp.includes("结论"), "minicpm family prompt used");
  const en = resolveVisionPrompt("moondream2", "", {});
  assert.ok(/citation: suitable/i.test(en), "moondream2 gets english prompt");
  // 用户覆盖优先级：显式模型名 > 档位 > 全局
  assert.equal(resolveVisionPrompt("qwen3-vl:4b", "全局覆盖", {}), "全局覆盖");
  assert.equal(resolveVisionPrompt("qwen3-vl:4b", "全局覆盖", { medium: "档位覆盖" }), "档位覆盖");
  assert.equal(resolveVisionPrompt("qwen3-vl:8b", "全局覆盖", { "qwen3-vl:8b": "精确覆盖" }), "精确覆盖");
  // 数字边界回归：32b 不得被 "2b" 子串误判为低档（不应拿到短提示词）
  assert.equal(resolveVisionPrompt("qwen3-vl:32b", "", {}), DEFAULT_VISION_PROMPT, "32b -> detailed prompt, not short");
  assert.equal(resolveVisionPrompt("medium", "", {}), DEFAULT_VISION_PROMPT, "4b medium -> detailed prompt");
});

test("resolveVisionPrompt：内容理解而非逐字转录（无 OCR 指令）", () => {
  const p8 = resolveVisionPrompt("qwen3-vl:8b", "", {});
  assert.ok(p8.includes("不要逐字转录"), "default prompt forbids transcription");
  const mp = resolveVisionPrompt("minicpm-v:8b-2.6-q6_K", "", {});
  assert.ok(mp.includes("不要逐字转录"), "minicpm prompt forbids transcription");
  const sh = resolveVisionPrompt("low", "", {});
  assert.ok(!/转录|转写/.test(sh), "short prompt has no transcription demand at all");
  const en = resolveVisionPrompt("moondream2", "", {});
  assert.ok(/do not transcribe/i.test(en), "english prompt forbids transcription");
});

test("parseCitationHint：中英标记解析与容错", () => {
  assert.equal(parseCitationHint("描述内容...\n配图建议：适合"), "suitable");
  assert.equal(parseCitationHint("描述...\n配图建议: 不适合"), "unsuitable");
  assert.equal(parseCitationHint("desc...\ncitation: suitable"), "suitable");
  assert.equal(parseCitationHint("desc...\ncitation: UNSUITABLE"), "unsuitable");
  assert.equal(parseCitationHint("没有标记"), "");
  assert.equal(parseCitationHint(""), "");
});

test("buildVisionRequest：分模型提示词进入请求体", () => {
  const bytes = Buffer.from("fakejpeg");
  const req = buildVisionRequest(bytes, { model: "moondream2", prompt: resolveVisionPrompt("moondream2", "", {}) });
  assert.ok(/citation: suitable/i.test(req.body.messages[0].content[0].text), "resolved prompt in body");
});

// —— 环境体检（envcheck / formatEnvironment / renderEnvReport）——

test("summarizeChecks：各状态计数，未知状态忽略", () => {
  const summary = summarizeChecks([
    { status: "ok" }, { status: "ok" }, { status: "warn" }, { status: "missing" },
    { status: "unreachable" }, { status: "info" }, { status: "error" }, { status: "bogus" },
  ]);
  assert.deepEqual(summary, { ok: 2, info: 1, warn: 1, missing: 1, unreachable: 1, error: 1 });
  assert.deepEqual(summarizeChecks(null), { ok: 0, info: 0, warn: 0, missing: 0, unreachable: 0, error: 0 });
});

test("formatEnvironment：只列需要行动的项目，全部通过时一行带过", () => {
  const env = {
    checked_at: "2026-01-01T00:00:00.000Z",
    summary: { ok: 1, warn: 1, missing: 1 },
    checks: [
      { id: "ffmpeg", label: "FFmpeg", status: "missing", detail: "未找到", hint: "安装指引" },
      { id: "bcut", label: "必剪 ASR", status: "warn", detail: "受限", hint: "" },
      { id: "bili-api", label: "B站主 API", status: "ok", detail: "可达", hint: "" },
      { id: "credentials", label: "登录凭证", status: "info", detail: "未登录", hint: "可扫码" },
    ],
  };
  const lines = formatEnvironment(env);
  assert.ok(lines[0].includes("2 issue(s)"), "header counts actionable issues only");
  assert.ok(lines.some((l) => l.includes("FFmpeg")), "missing listed");
  assert.ok(lines.some((l) => l.includes("必剪 ASR")), "warn listed");
  assert.ok(!lines.some((l) => l.includes("B站主 API")), "ok not listed");
  assert.ok(!lines.some((l) => l.includes("登录凭证")), "info not listed in extraction digest");

  const allOk = formatEnvironment({ checked_at: "x", checks: [{ id: "a", status: "ok" }] });
  assert.ok(allOk[0].includes("all pass"), "all-pass header");
  assert.ok(allOk[1].includes("全部通过"), "all-pass line");
  assert.deepEqual(formatEnvironment(null), [], "no env -> empty section");
});

test("renderEnvReport：doctor 面向用户输出，含处理建议与状态中文名", () => {
  const text = renderEnvReport({
    checked_at: "2026-01-01T00:00:00.000Z",
    summary: { ok: 1, missing: 1, info: 1 },
    checks: [
      { id: "ffmpeg", label: "FFmpeg", status: "missing", detail: "未找到", hint: "winget install Gyan.FFmpeg" },
      { id: "credentials", label: "登录凭证", status: "info", detail: "未登录", hint: "可扫码登录" },
      { id: "bili-api", label: "B站主 API", status: "ok", detail: "可达", hint: "" },
    ],
  });
  assert.ok(text.includes("缺失"), "status rendered in Chinese");
  assert.ok(text.includes("winget install Gyan.FFmpeg"), "hint shown");
  assert.ok(text.includes("通过 1 项"), "summary line");
  const allOk = renderEnvReport({ checked_at: "x", summary: { ok: 3 }, checks: [{ status: "ok" }] });
  assert.ok(allOk.includes("全部检查通过"), "all-ok message");
});

test("ASR_PROVIDERS：与 extractor 行为一致的枚举", () => {
  assert.deepEqual(ASR_PROVIDERS, ["bcut", "sherpa-onnx", "whisper-local", "auto", "none"]);
});


test("自动选帧：场景峰多于上限时分散到全片，而不是挤在片头", () => {
  const peaks = Array.from({ length: 40 }, (_, i) => ({ time: 3 + i * 7, reason: "scene change", text: "" }));
  const plan = selectKeyframeTimestamps([], 1200, 6, peaks);
  assert.equal(plan.length, 6);
  assert.ok(plan.filter((p) => p.time < 60).length <= 1, "at most one frame in the first minute");
  assert.ok(plan[plan.length - 1].time > 900, "last frame reaches the end of the video");
});

test("自动选帧：有场景峰时按最大空档补齐", () => {
  const plan = selectKeyframeTimestamps([], 600, 4, [{ time: 20, reason: "scene change", text: "" }]);
  assert.equal(plan.length, 4);
  assert.ok(plan.some((p) => p.reason === "gap backfill"));
  assert.ok(plan[plan.length - 1].time > 400, "backfill covers the tail");
});

test("buildWhisperArgs：-oj 搭配 -of，JSON 写到文件而不是 stdout", () => {
  const args = buildWhisperArgs({ modelPath: "m.bin", language: "zh", wavPath: "a.wav", outBase: "/tmp/x/whisper", threads: 4 });
  assert.deepEqual(args, ["-m", "m.bin", "-l", "zh", "-oj", "-of", "/tmp/x/whisper", "-np", "-f", "a.wav", "-t", "4"]);
  assert.ok(!buildWhisperArgs({ modelPath: "m", language: "zh", wavPath: "a", outBase: "o" }).includes("-t"));
});

test("buildSherpaArgs：按模型类型选 flag，wav 作为位置参数", () => {
  assert.deepEqual(
    buildSherpaArgs({ modelType: "sense-voice", model: "model.onnx", tokens: "tokens.txt", threads: 2, wavPaths: ["c0.wav", "c1.wav"] }),
    ["--sense-voice-model=model.onnx", "--tokens=tokens.txt", "--num-threads=2", "c0.wav", "c1.wav"],
  );
  assert.equal(buildSherpaArgs({ modelType: "paraformer", model: "p.onnx", tokens: "t", wavPaths: ["a.wav"] })[0], "--paraformer=p.onnx");
  assert.equal(buildSherpaArgs({ modelType: "zipformer2-ctc", model: "z.onnx", tokens: "t", wavPaths: ["a.wav"] })[0], "--zipformer-ctc-model=z.onnx");
  assert.throws(() => buildSherpaArgs({ modelType: "bogus", model: "m", tokens: "t", wavPaths: [] }), /unsupported sherpaModelType/);
});

test("parseSherpaResults：逐块 JSON 结果 → 带偏移的句段", () => {
  const stdout = [
    JSON.stringify({ lang: "<|zh|>", text: "大家好。今天", timestamps: [0.1, 0.3, 0.5, 0.6, 2.0, 2.2], tokens: ["大", "家", "好", "。", "今", "天"] }),
    JSON.stringify({ text: "第二块", timestamps: [1.0, 1.2, 1.4], tokens: ["第", "二", "块"] }),
    JSON.stringify({ text: "没有时间戳", timestamps: [], tokens: [] }),
  ].join("\n");
  const segs = parseSherpaResults(stdout, 30);
  assert.deepEqual(segs.map((s) => s.text), ["大家好。", "今天", "第二块", "没有时间戳"]);
  assert.equal(segs[0].start, 0.1);
  assert.equal(segs[2].start, 31, "second chunk offset by 30s");
  assert.equal(segs[3].start, 60, "untimed chunk falls back to its chunk window");
  assert.deepEqual(parseSherpaResults("Done!\nnot json"), []);
});

test("parseSherpaResults：BPE 词首符号转空格、特殊标签去掉", () => {
  const stdout = JSON.stringify({ text: "hello world", timestamps: [0, 0.2, 0.4], tokens: ["<|en|>", "\u2581hello", "\u2581world"] });
  assert.deepEqual(parseSherpaResults(stdout).map((s) => s.text), ["hello world"]);
});

test("DSH 兼容：engines.dsh 和工具 peer 依赖覆盖 0.3.x 与全部 0.4.x 版本", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const range = pkg.engines?.dsh;
  assert.equal(range, pkg.peerDependencies?.["@deepseek-ai/dsh-tools"]);
  const opts = { includePrerelease: true };
  for (const version of ["0.3.0-rc.2", "0.3.0-rc.5", "0.4.0-alpha.1", "0.4.0-alpha.2", "0.4.0-alpha.3", "0.4.0-rc.1", "0.4.0-rc.2", "0.4.0", "0.4.1-alpha.1", "0.4.2"]) {
    assert.equal(semver.satisfies(version, range, opts), true, version);
  }
  for (const version of ["0.1.0-rc.6", "0.2.2-rc.5", "0.5.0-0", "0.5.0"]) {
    assert.equal(semver.satisfies(version, range, opts), false, version);
  }
});

test("parseViewPoints：解析并排序原生章节，过滤无效条目", () => {
  const chapters = parseViewPoints([
    { from: 120, to: 200, content: "  第二章  " },
    { from: -1, to: 10, content: "无效时间" },
    { from: 10, to: 50, content: "" },
    { from: 0, to: "bad", content: "开场" },
  ]);
  assert.deepEqual(chapters, [
    { start: 0, end: 0, title: "开场" },
    { start: 120, end: 200, title: "第二章" },
  ]);
  assert.deepEqual(parseViewPoints(null), []);
});

test("formatTranscriptWithTimestamps：15s 锚点、>=4s 字幕空档与无时间戳回退", () => {
  const out = formatTranscriptWithTimestamps([
    { start: 0, end: 3, text: "第一句" },
    { start: 3.5, end: 14, text: "第二句" },
    { start: 16, end: 18, text: "跨过15秒" },
    { start: 24.4, end: 26, text: "静默演示" },
  ], "fallback");
  assert.deepEqual(out.split("\n"), [
    "[0:00] 第一句 第二句",
    "[0:16] 跨过15秒",
    "[0:24 · 字幕空档 6s] 静默演示",
  ]);
  assert.equal(formatTranscriptWithTimestamps([], "纯文本"), "纯文本");
  assert.equal(formatTranscriptWithTimestamps([{ start: 0, end: 0, text: "无时间戳" }], "无时间戳"), "无时间戳");
});

test("formatExtraction：输出 URL、日期、原生章节、时间戳文稿与按需视觉尾注", () => {
  const base = {
    success: true,
    bvid: "BV1TEST12345",
    extracted_at: "2026-12-12T03:00:00.000Z",
    metadata: {
      title: "测试",
      url: "https://www.bilibili.com/video/BV1TEST12345?p=2",
      uploader: { name: "up" },
      duration: 90,
      pubdate: 1796979600,
      category: "",
      pages: 2,
      page: 2,
      stats: {},
    },
    chapters: [{ start: 0, end: 45, title: "第一章" }, { start: 45, end: 90, title: "第二章" }],
    transcript: {
      source: "subtitle",
      language: "zh",
      text: "开场\n演示",
      segments: [{ start: 0, end: 2, text: "开场" }, { start: 20, end: 25, text: "演示" }],
      total_segments: 2,
      note: "",
    },
    frames: {
      enabled: true,
      strategy: "requested timestamps",
      mode: "local",
      frames: [{ time: 20, reason: "requested timestamp", has_image: true, path: "C:/f.jpg" }],
    },
  };
  const noVisionText = formatExtraction(base);
  assert.ok(noVisionText.includes("URL: https://www.bilibili.com/video/BV1TEST12345?p=2"));
  assert.ok(noVisionText.includes("Dates: published 2026-12-11 | extracted 2026-12-12"));
  assert.ok(!noVisionText.includes("Category: unknown"));
  assert.ok(noVisionText.includes("--- Native chapters ---"));
  assert.ok(noVisionText.includes("[0:00-0:45] 第一章"));
  assert.ok(noVisionText.includes("[0:00] 开场\n[0:20 · 字幕空档 18s] 演示"));
  assert.ok(!noVisionText.includes("配图建议=适合"));

  const withVision = {
    ...base,
    frames: {
      ...base.frames,
      frames: [{ time: 20, reason: "requested timestamp", has_image: true, path: "C:/f.jpg", description: "图表", citation_hint: "suitable" }],
    },
  };
  assert.ok(formatExtraction(withVision).includes("配图建议=适合"));
});

test("renderEnvReport：区分待处理与纯信息提示计数", () => {
  const healthyWithInfos = renderEnvReport({
    checked_at: "2026-12-12T00:00:00.000Z",
    summary: { ok: 6, info: 2 },
    checks: [
      { id: "ffmpeg", label: "FFmpeg", status: "ok", detail: "已安装" },
      { id: "vision", label: "视觉服务", status: "info", detail: "未启用" },
      { id: "credentials", label: "共享登录", status: "info", detail: "未登录", hint: "可扫码登录" },
    ],
  });
  assert.ok(healthyWithInfos.includes("通过 6 项，待处理 0 项，提示 2 项"));
  assert.ok(healthyWithInfos.includes("启用项全部通过"));
  assert.doesNotMatch(renderEnvReport({ checks: [] }), /全部通过/);
});

test("定向抓帧的简短显示保留帧证据，不重复文稿首页和续读提示", () => {
  const value = {
    success: true, metadata: {}, transcript: { text: "长".repeat(30000) },
    frames: { enabled: true, frames: [{ time: 104, subtitle_text: "关键数字", has_image: true, path: "shot.jpg" }] },
  };
  const text = formatExtraction(value, { framesOnly: true });
  assert.match(text, /关键数字.*shot.jpg/);
  assert.doesNotMatch(text, /transcript_cursor|长长长/);
  assert.match(formatExtraction(value), /transcript_cursor/);
});
