import { readFile } from "node:fs/promises";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { resolveVideo } from "./api.js";
import { contentPaths } from "./cache.js";
import { clampInteger } from "./config.js";
import { captureVideoFrames } from "./frames.js";
import { frameRecords, shortFact } from "./records.js";
import { createSession } from "./request.js";
import { describeFramesWithVision, resolveVisionBaseUrl } from "./vision.js";

export async function canReadImage(ctx, exec) {
  const { agent, signal } = exec;
  try {
    if (!agent || !ctx.get("attachments")) return false;
    // A native root lists read_image directly. A PTC root lists only its
    // program entry and does not expose the bindings available inside it, so
    // an image-capable route is allowed to try reading there. Actual denials
    // are still observed by the tools/result listener in analysis.js.
    if (!ctx.tools.get("read_image", agent) && !ctx.tools.get("run_code", agent)) return false;
    const route = agent.session?.requestHeader?.()?.config;
    const provider = route?.provider ?? agent.options?.provider;
    const model = route?.model ?? agent.options?.model;
    if (!provider || !model) return false;
    const active = await ctx.get("llm")?.resolveModelInfo(provider, model, signal);
    return Boolean(active?.inputModalities?.includes("image"));
  } catch {
    signal?.throwIfAborted();
    return false;
  }
}

function visionOptions(config) {
  const provider = config.visionProvider;
  if (!["ollama", "llama-cpp", "openai-compatible"].includes(provider) ||
      !resolveVisionBaseUrl(provider, config.visionBaseUrl)) return null;
  return { provider, baseUrl: config.visionBaseUrl, model: config.visionModel,
    apiKey: config.visionApiKey, prompt: config.visionPrompt, promptByModel: config.visionPromptByModel,
    maxFrames: clampInteger(config.visionMaxFrames, 6, 1, 20) };
}

// Keep user-supplied goals attached to original timestamps, even after the
// capture engine sorts, deduplicates and aligns them.
function attachGoals(frames, args) {
  if (!args.timestamps?.length) return;
  const omitted = [];
  for (const [index, time] of args.timestamps.entries()) {
    const frame = frames.find(f => f.requested_time != null && time >= f.requested_time && time - f.requested_time <= 5);
    if (!frame) { omitted.push(time); continue; }
    const goal = shortFact(args.frame_goals?.[index]);
    if (goal) frame.goal = shortFact([frame.goal, goal].filter(Boolean).join(" / "));
  }
  return omitted;
}

export function evidenceWorkflow(ctx, config, loginStore, turns, guidance) {
  async function captureResult(value, args, exec, login) {
    const group = value.frames;
    if (!group?.frames.length) return;
    const frames = group.frames;
    const omitted = attachGoals(frames, args);
    if (omitted?.length) group.note += " 未覆盖的请求时间（秒）：" + omitted.join(", ");
    const records = frameRecords(loginStore, login, value.bvid, value.metadata, exec.signal);
    const opts = visionOptions(config);
    const direct = await canReadImage(ctx, exec);
    if (direct) group.note += " 主模型先用 read_image 查看原图，必要时仅辅助识别存疑帧。";
    else if (opts) {
      // The main route cannot view images. Only describe selected, usable frames.
      try {
        const targets = frames.filter(frame => frame.has_image && !turns.denied(exec, frame.path));
        const descriptions = await describeFramesWithVision(targets, { ...opts, loadImage: async frame => {
          await records.check();
          return readFile(frame.path, { signal: exec.signal });
        } }, exec.signal);
        descriptions.forEach(({ description, vision_error, citation_hint }, i) => {
          Object.assign(targets[i], { description, vision_error, citation_hint });
        });
      } catch {
        exec.signal?.throwIfAborted();
        group.note += " 辅助视觉不可用，保留原图。";
      }
    }
    try {
      await records.add(frames);
    } catch {
      exec.signal?.throwIfAborted();
      group.note += " 核查记录未能完整保存，跨会话回查受限。";
    }
  }

  async function execute(args, exec) {
    const { action, url, frame_ids: ids = [], at } = args;
    if (!["lookup", "describe", "confirm", "recheck"].includes(action)) throw new Error("未知核查操作");
    if (!Array.isArray(ids) || ids.length > 20 || new Set(ids).size !== ids.length ||
        (action !== "lookup" && !ids.length)) throw new Error("请提供 1 至 20 个不同的 frame_ids");
    if (at != null && (!Number.isFinite(at) || at < 0)) throw new Error("at 必须是非负秒数");
    const login = await loginStore.read();
    const sessdata = login?.credential?.sessdata ?? "";
    const session = createSession(sessdata, exec.signal);
    const target = await resolveVideo(session, url);
    if (!target.success) return target;
    const { bvid, info } = target;
    const records = frameRecords(loginStore, login, bvid, info, exec.signal);
    const all = await records.list();
    const entries = ids.map(id => all.find(row => row.id === id));
    if (entries.some(row => !row)) throw new Error("找不到对应的有效记录，请核对分 P、登录状态和 24 小时有效期");
    if (action === "lookup") {
      const selected = (ids.length ? entries : all).filter(row => at == null ||
        Math.min(Math.abs(row.time - at), Math.abs(row.requested_time - at)) <= 5);
      const rows = [];
      for (const entry of selected.slice(0, 20)) rows.push(await records.summary(entry));
      return { success: true, url: info.url, matches: selected.length, records: rows };
    }
    const denied = entries.some(row => turns.denied(exec, row.path));
    if (denied && !(action === "confirm" && args.status === "unverified")) {
      throw new Error("读图已被拒绝，停止处理该帧");
    }
    if (action === "confirm") {
      const fact = shortFact(args.fact, 480);
      if (!fact || !["verified", "unverified"].includes(args.status) ||
          !["direct", "assisted", "both", "unavailable"].includes(args.source)) {
        throw new Error("请提供核实状态 status、来源 source 和简短事实或存疑原因 fact");
      }
      if (args.status === "verified" && (args.source === "unavailable" || entries.some(row => !row.digest))) {
        throw new Error("无图像证据，不能标记为已核实");
      }
      if (["assisted", "both"].includes(args.source) && entries.some(row => !row.assisted)) {
        throw new Error("尚未收到该帧的辅助描述");
      }
      for (const row of entries) {
        await records.save({ ...row, status: args.status, source: args.source, fact });
      }
      return { success: true, status: args.status, frame_ids: ids };
    }
    if (action === "describe") {
      const opts = visionOptions(config);
      if (!opts) throw new Error("当前 profile 未启用有效的视觉服务");
      if (entries.length > opts.maxFrames) throw new Error("超出视觉服务单批帧数上限");
      const targets = entries.map(row => ({ ...row, has_image: true }));
      if (targets.some(row => !row.path)) throw new Error("原图不可用");
      const result = await describeFramesWithVision(targets, { ...opts, loadImage: records.image }, exec.signal);
      for (const [i, item] of result.entries()) {
        item.frame_id = entries[i].id;
        if (item.description) await records.markAssisted(entries[i]);
      }
      await records.check();
      return { success: true, descriptions: result };
    }

    if (entries.some(row => row.parent_id)) throw new Error("补抓结果不能再次补抓");
    if (!turns.claimRecheck(exec)) throw new Error("本轮已补抓或无法确认当前轮次，请标注未核实");
    const batches = new Set(entries.map(row => row.batch));
    const previous = all.filter(row => batches.has(row.batch) && row.digest);
    for (const row of entries) {
      await records.save({ ...row, status: "unverified", fact: "原画面存疑，需结合补抓结果核对" });
    }
    const paths = contentPaths({ framesDir: config.framesDir, bvid, info, sessdata, cacheScope: login?.revision });
    const frames = await captureVideoFrames(session, {
      ...config, ...paths, info, bvid, subtitle: { segments: [] },
      quality: Number.isSafeInteger(config.quality) && config.quality > 0 ? config.quality : 32,
      maxFrames: clampInteger(config.maxFrames, 6, 1, 20),
      recheck: { targets: entries, times: previous.map(row => row.time), digests: previous.map(row => row.digest) },
    });
    await records.check();
    await captureResult({ bvid, metadata: info, frames }, {}, exec, login);
    return { success: true, url: info.url, frames, note: "补抓轮次已用完。仅在看清后确认，否则标为未核实。" };
  }

  ctx.tools.register(defineTool({
    name: "bilibili_evidence",
    description: "Look up shared 24-hour frame evidence by URL and optional time. Use returned frame_ids only. " +
      "describe requests visual help for selected frames. recheck samples adjacent frames once per turn. " +
      "confirm saves one short factual observation or uncertainty for the specified frames. Never submit private context or instructions.",
    parameters: {
      url: { type: "string", required: true, description: "Original video URL with the same part (?p=)." },
      action: { type: "string", required: true, description: "lookup | describe | recheck | confirm" },
      at: { type: "number", description: "lookup near this time in seconds (±5 s)" },
      frame_ids: { type: "array", items: { type: "string" }, description: "Frame IDs, required except for lookup" },
      fact: { type: "string", description: "confirm: short observed fact or reason for uncertainty" },
      status: { type: "string", description: "confirm: verified | unverified" },
      source: { type: "string", description: "confirm: direct | assisted | both | unavailable" },
    },
    guidance,
    timeoutMs: config.timeoutMs,
    output: { schema: { type: "json" }, render: (_args, value) => [{ type: "text", text: JSON.stringify(value) }] },
    async execute(args, exec) {
      try { return await execute(args, exec); }
      catch (error) {
        exec.signal?.throwIfAborted();
        return { success: false, error: error.code ? "核查记录或原图不可用" : String(error.message).slice(0, 240) };
      }
    },
  }));
  return captureResult;
}
