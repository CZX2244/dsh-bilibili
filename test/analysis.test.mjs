import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context } from "@deepseek-ai/cordis";
import SystemPrompt from "@deepseek-ai/dsh-system-prompt";
import Tools, { defineTool } from "@deepseek-ai/dsh-tools";
import * as plugin from "../lib/index.js";
import { createLoginStore, resolveDataDirectory } from "../lib/state.js";
import { frameRecords } from "../lib/records.js";
import { recheckPlan } from "../lib/frames.js";
import { canReadImage } from "../lib/evidence.js";

const bv = "BV1abcdefghJ";
const hasFfmpeg = spawnSync("ffmpeg", ["-version"], { windowsHide: true, stdio: "ignore" }).status === 0;
const mediaTest = { skip: !hasFfmpeg && "FFmpeg unavailable" };
const temp = async (t, contexts = []) => {
  const home = await mkdtemp(join(tmpdir(), "bili-analysis-"));
  t.after(async () => {
    // Disposing each profile waits for its background environment check.
    // Separate after hooks can otherwise remove the home while the cache is written.
    await Promise.all(contexts.map(ctx => ctx.fiber.dispose()));
    await rm(home, { recursive: true, force: true });
  });
  return home;
};

async function harness(t) {
  const contexts = [];
  const home = await temp(t, contexts);
  const store = createLoginStore(resolveDataDirectory(home));
  const stats = { sends: [], downloads: 0, xml: [], content: "初次价格3999" + "内容".repeat(13000) + "最终更正3299" };
  const ok = data => Response.json({ code: 0, data });
  t.mock.method(globalThis, "fetch", async (input, init = {}) => {
    const { pathname, hostname } = new URL(input);
    if (pathname === "/x/web-interface/view") return ok({ title: "教程", aid: 11, duration: 40,
      pages: [{ page: 1, cid: 123, duration: 40 }, { page: 2, cid: 456, duration: 40 }] });
    if (pathname === "/x/player/v2") return ok({ subtitle: { subtitles: [{ lan: "zh", subtitle_url: "https://subs.test/sub" }] } });
    if (pathname === "/sub") return Response.json({ body: [{ from: 0, to: 8, content: stats.content }] });
    if (hostname === "comment.bilibili.com") {
      stats.xml.push(pathname);
      return new Response('<d p="2,1">观众留言</d>');
    }
    if (pathname === "/x/player/playurl") return ok({ dash: { video: [{ id: 32, baseUrl: "https://media.test/clip.mp4" }] } });
    if (hostname === "media.test") {
      stats.downloads++;
      return new Response(stats.clip);
    }
    if (pathname === "/v1/chat/completions") {
      stats.sends.push(hostname);
      assert.match(JSON.parse(init.body).messages[0].content[1].image_url.url, /^data:image\/jpeg;base64,/);
      return Response.json({ choices: [{ message: { content: "按钮显示高级设置" } }] });
    }
    return ok({});
  });

  function video(fixed = false) {
    const path = join(home, "fixture.mp4");
    const made = spawnSync("ffmpeg", ["-y", "-f", "lavfi", "-i",
      (fixed ? "color=red:" : "testsrc2=") + "size=96x64:duration=40:rate=5", "-c:v", "mpeg4", "-movflags", "+faststart", path],
    { encoding: "utf8", windowsHide: true });
    assert.equal(made.status, 0, made.stderr);
    return readFile(path).then(bytes => { stats.clip = bytes; });
  }
  async function profile(name = "web", direct = false, config = {}) {
    const ctx = new Context();
    contexts.push(ctx);
    ctx.provide("sessionProjections", { register: async () => ({ stateOf: () => undefined }) });
    ctx.provide("profileContext", { name, home });
    await ctx.plugin(SystemPrompt, {});
    await ctx.plugin(Tools, {});
    await ctx.plugin(await import("@deepseek-ai/dsh-tool-registry-native"), {});
    if (direct) {
      ctx.provide("llm", { async resolveModelInfo() { return { inputModalities: ["image", "text"] }; } });
      ctx.provide("attachments", {});
      ctx.tools.register(defineTool({ name: "read_image", description: "test image route", parameters: { file_path: { type: "string" } },
        output: { schema: { type: "json" }, render: () => [] }, async execute() { throw new Error("the user rejected tool read_image"); } }));
    }
    await ctx.plugin(plugin, { framesDir: join(home, name), asrProvider: "none", detectScenes: false, sharpFrames: false,
      visionProvider: "openai-compatible", visionBaseUrl: "https://" + name + ".test/v1", ...config });
    const messages = [];
    const agent = { id: name, session: {}, options: { provider: "fixture", model: "model" },
      inbox: { nextStep: [], nextTurn: [] }, steer: message => messages.push(message) };
    const signal = new AbortController().signal;
    let seq = 0;
    async function call(name, args, expectError = false) {
      const id = "test" + (++seq);
      const result = (await ctx.tools.execute({
        agent, signal, calls: [{ type: "tool-call", id, name, arguments: JSON.stringify(args) }],
      })).results[0].result;
      assert.equal(result.isError, expectError, JSON.stringify(result.error));
      return result.value;
    }
    const event = (type, data = {}) => ctx.emit("session/event", agent.session, { type, data: { turn: 1, ...data } });
    const stop = async (kind = "stop") => {
      const chunk = { type: "finish", reason: { kind } };
      event("step/start");
      event("assistant/message", { stream: [{ type: "chunk", chunk }] });
      await ctx.serial("agent/turn-stopping", { turn: 1, signal, agent });
    };
    event("turn/start");
    return { messages, event, agent, stop, ctx,
      rejectImage: path => call("read_image", { file_path: path }, true),
      extract: args => call("bilibili_extract", { url: bv, ...args }),
      evidence: args => call("bilibili_evidence", { url: bv, ...args }) };
  }
  return { home, store, stats, profile, video };
}

test("DSH 弹幕仅在主动请求时读取一次，续读、查询和定向抓帧均跳过", async t => {
  const { profile, stats } = await harness(t);
  const web = await profile();
  await web.extract({ full_notes: true });
  assert.deepEqual(stats.xml, []);
  const selected = await web.extract({ include_danmaku: true, extract_frames: false });
  assert.equal(selected.danmaku.top_messages[0].text, "观众留言");
  assert.deepEqual(stats.xml, ["/123.xml"]);
  const args = { include_danmaku: true };
  for (const selection of [
    { transcript_cursor: selected.transcript_page.next_cursor },
    { transcript_query: "价格" }, { transcript_at: 0 }, { transcript_overview: true },
    { timestamps: [2], extract_frames: false },
  ]) {
    const result = await web.extract({ ...args, ...selection });
    assert.equal(result.danmaku.requested, false);
  }
  await web.extract({ extract_frames: false });
  assert.deepEqual(stats.xml, ["/123.xml"]);
  assert.equal(stats.downloads, 0);
});

test("DSH runtime: full notes deliver successive pages and only one steering message", async t => {
  const { profile, stats } = await harness(t);
  const web = await profile();
  const first = await web.extract({ full_notes: true });
  assert.equal(first.frames.enabled, false);
  assert.equal(first.transcript.text, first.transcript_page.body);
  assert.doesNotMatch(first.transcript.text, /最终更正/);
  assert.equal(stats.downloads, 0);
  assert.match(first.coverage, /未覆盖/);
  await web.stop("max-tokens");
  assert.equal(web.messages.length, 0);
  await web.stop();
  await web.stop();
  assert.equal(web.messages.length, 1);
  assert.equal(web.messages[0].source.kind, "dsh-bilibili");
  assert.ok(web.messages[0].content[0].text.includes(first.transcript_page.next_cursor));
  const next = await web.extract({ transcript_cursor: first.transcript_page.next_cursor });
  assert.match(next.coverage, /完整返回/);
  assert.match(next.transcript_page.body, /最终更正3299/);
  assert.doesNotMatch(next.coverage, /未覆盖/);
});

test("DSH 0.3 finish events, new instructions, pending input, other sessions and cancellation", async t => {
  const { profile } = await harness(t);
  const web = await profile();
  const cli = await profile("cli");
  await web.extract({ full_notes: true });
  await cli.stop();
  assert.equal(cli.messages.length, 0);
  web.agent.inbox.nextStep.push({});
  await web.stop();
  assert.equal(web.messages.length, 0);
  web.agent.inbox.nextStep.pop();
  await web.ctx.serial("agent/turn-stopping", { turn: 1, agent: web.agent, signal: AbortSignal.abort() });
  assert.equal(web.messages.length, 0);
  web.event("user/message", { id: "switch" });
  await web.stop();
  assert.equal(web.messages.length, 0);
  web.event("turn/end");
  web.event("turn/start");
  await web.extract({ full_notes: true });
  await web.stop();
  assert.equal(web.messages.length, 1);
});

test("局部提问、普通提取、已读完、并行分 P、失效游标不触发纠偏", async t => {
  const { profile, store } = await harness(t);
  const web = await profile();
  for (const args of [{ transcript_at: 1 }, { transcript_query: "价格" }, { transcript_overview: true }, { extract_frames: false }]) {
    const item = await web.extract(args);
    assert.equal(item.coverage, undefined);
    await web.stop();
  }
  const first = await web.extract({ full_notes: true });
  await web.extract({ full_notes: true, transcript_cursor: first.transcript_page.next_cursor });
  await web.stop();
  web.event("turn/start");
  await web.extract({ full_notes: true });
  await web.extract({ full_notes: true, url: "https://www.bilibili.com/video/" + bv + "?p=2" });
  await web.stop();
  web.event("turn/start");
  await web.extract({ full_notes: true });
  await store.write({ sessdata: "mock-login" });
  const broken = await web.extract({ full_notes: true, transcript_cursor: first.transcript_page.next_cursor });
  assert.equal(broken.success, false);
  assert.match(plugin.formatExtraction(broken), /未覆盖.*部分笔记/);
  await web.stop();
  assert.equal(web.messages.length, 0);
});

test("精确补抓保留一秒间隔、原点与各疑点的优先次序，排除旧位置和越界", () => {
  const rows = [{ requested_time: 0 }, { requested_time: 8 }];
  assert.deepEqual(recheckPlan(rows, 9, 3, [0]).map(item => item.time), [8, 7, 1]);
  assert.deepEqual(recheckPlan(rows, 9, 2, [3]).map(item => item.time), [0, 8]);
  assert.deepEqual(recheckPlan(rows, 0.7, 4, [0]), []);
});

test("24 小时从创建时间计，回填不续期，清理不影响用户文件", async t => {
  const home = await temp(t);
  let now = Date.now();
  const store = createLoginStore(resolveDataDirectory(home));
  const repo = frameRecords(store, null, bv, { cid: 7, page: 1 }, undefined, () => now);
  const frame = { time: 5, has_image: false, path: null, reason: "test" };
  await repo.add([frame]);
  const [entry] = await repo.list();
  const safe = join(store.directory, "evidence", "keep.json");
  await writeFile(safe, "{}");
  now += 86400000 - 1;
  await repo.save({ ...entry, fact: "changed" });
  assert.equal((await repo.list()).length, 1);
  now++;
  assert.deepEqual(await repo.list(), []);
  await assert.rejects(repo.save(entry), /过期/);
  assert.deepEqual(await readdir(join(store.directory, "evidence")), ["keep.json"]);
});

test("直接读图遵循模型输入能力和原生/PTC 根的工具可见性", async () => {
  const agent = { session: { requestHeader: () => ({ config: { provider: "p", model: "m" } }) } };
  const setup = ({ direct = false, program = false, modalities = ["image"], attachments = true } = {}) => ({
    tools: {
      get(name, scope) {
        assert.equal(scope, agent);
        if (name === "read_image" && direct) return {};
        if (name === "run_code" && program) return {};
        return undefined;
      },
    },
    get(name) {
      if (name === "attachments") return attachments ? {} : undefined;
      if (name === "llm") return { resolveModelInfo: async (p, m) => ({ inputModalities: p === "p" && m === "m" ? modalities : [] }) };
      return undefined;
    },
  });
  const exec = { agent, signal: new AbortController().signal };
  assert.equal(await canReadImage(setup({ direct: true }), exec), true);
  assert.equal(await canReadImage(setup(), exec), false);
  assert.equal(await canReadImage(setup({ program: true }), exec), true, "PTC only exposes run_code at the root");
  assert.equal(await canReadImage(setup({ direct: true, modalities: ["text"] }), exec), false);
  assert.equal(await canReadImage(setup({ direct: true, attachments: false }), exec), false);
  assert.equal(await canReadImage({ tools: { get() { throw new Error("no root"); } }, get: () => ({}) }, exec), false);
});

test("直读后仅对存疑帧请求辅助，跨 profile 回查及换号隔离", mediaTest, async t => {
  const { profile, stats, store, video } = await harness(t);
  await video();
  await store.write({ sessdata: "demo-a" });
  const web = await profile("web", true);
  const cli = await profile("cli");
  const captured = await web.extract({ timestamps: [12, 2, 5, 18, 24, 30, 36],
    frame_goals: ["操作", "按钮名", "颜色", "参数", "图例", "单位", "结果"] });
  assert.deepEqual(stats.xml, []);
  assert.equal(captured.frames.frames.length, 6);
  assert.ok(captured.frames.frames.every(f => f.has_image && f.evidence_id));
  const [frame, other] = captured.frames.frames;
  assert.ok(frame.has_image, JSON.stringify(captured.frames));
  assert.equal(frame.goal, "按钮名 / 颜色");
  assert.equal(other.goal, "操作");
  assert.equal(stats.sends.length, 0);
  assert.match(plugin.formatExtraction(captured), /frame_id/);
  const ids = [frame.evidence_id];
  const lookup = await cli.evidence({ action: "lookup", at: 2 });
  assert.equal(lookup.records.length, 1);
  assert.equal(lookup.records[0].status, "pending");
  assert.equal(lookup.records[0].image_available, true);
  assert.doesNotMatch(JSON.stringify(lookup), /demo-a|最终更正/);
  const describe = await cli.evidence({ action: "describe", frame_ids: ids });
  assert.equal(describe.descriptions[0].description, "按钮显示高级设置");
  assert.deepEqual(stats.sends, ["cli.test"]);
  assert.equal(stats.downloads, 1);
  const confirmation = { action: "confirm", frame_ids: ids, source: "assisted", status: "verified", fact: "高级设置" };
  assert.equal((await web.evidence(confirmation)).success, true);
  await web.rejectImage(other.path);
  assert.equal((await web.evidence({ action: "describe", frame_ids: [other.evidence_id] })).success, false);
  assert.deepEqual(stats.sends, ["cli.test"]);
  assert.equal((await cli.evidence({ action: "lookup", frame_ids: ids })).records[0].fact, "高级设置");
  assert.equal((await cli.evidence({ action: "lookup", url: "https://www.bilibili.com/video/" + bv + "?p=2" })).matches, 0);
  await rm(frame.path);
  const missing = (await web.evidence({ action: "lookup", frame_ids: ids })).records[0];
  assert.equal(missing.image_available, false);
  assert.equal(missing.status, "verified");
  assert.equal(missing.path, undefined);
  await cli.evidence({ action: "describe", frame_ids: ids });
  assert.equal(stats.sends.length, 1);
  await store.write(null);
  assert.equal((await cli.evidence({ action: "lookup" })).matches, 0);
  assert.equal((await web.evidence(confirmation)).success, false);
  await store.write({ sessdata: "demo-b" });
  assert.equal((await web.evidence({ action: "lookup" })).matches, 0);
});

test("辅助视觉与 FFmpeg 补抓共用缓存，每轮一次，重复申请与二次补抓被拒绝", mediaTest, async t => {
  const { profile, stats, video } = await harness(t);
  await video();
  const agent = await profile("web", false, { maxFrames: 2, visionMaxFrames: 1 });
  const first = await agent.extract({ timestamps: [6], frame_goals: ["核对参数"] });
  const frame = first.frames.frames[0];
  assert.equal(frame.description, "按钮显示高级设置");
  const request = { action: "recheck", frame_ids: [frame.evidence_id] };
  const extra = await agent.evidence(request);
  assert.ok(extra.success, JSON.stringify(extra));
  assert.deepEqual(extra.frames.frames.map(f => f.time), [5, 7]);
  assert.ok(extra.frames.frames.every(f => f.parent_id === frame.evidence_id && f.has_image));
  assert.equal(stats.downloads, 1);
  assert.equal(stats.sends.length, 2);
  assert.equal((await agent.evidence(request)).success, false);
  assert.equal((await agent.evidence({ ...request, frame_ids: [extra.frames.frames[0].evidence_id] })).success, false);
  assert.equal(stats.sends.length, 2);
  const update = await agent.evidence({ action: "confirm", frame_ids: request.frame_ids, status: "unverified",
    source: "assisted", fact: "15 与 50 有冲突" });
  assert.equal(update.status, "unverified");
  assert.equal((await agent.evidence({ action: "lookup", frame_ids: request.frame_ids })).records[0].status, "unverified");
});

test("静止画面不重复送图，未配置视觉时不发请求，失效图片无法送图", mediaTest, async t => {
  const { profile, stats, video } = await harness(t);
  await video(true);
  const web = await profile("web");
  const first = await web.extract({ timestamps: [5] });
  const frame = first.frames.frames[0];
  const frame_ids = [frame.evidence_id];
  const extra = await web.evidence({ action: "recheck", frame_ids });
  assert.equal(extra.frames.frames.filter(f => f.has_image).length, 0);
  assert.equal(stats.sends.length, 1);
  const cli = await profile("cli", false, { visionProvider: "none" });
  assert.equal((await cli.evidence({ action: "describe", frame_ids })).success, false);
  await writeFile(frame.path, "replaced");
  await web.evidence({ action: "describe", frame_ids });
  assert.equal(stats.sends.length, 1);
  assert.equal((await web.evidence({ action: "lookup", frame_ids })).records[0].image_available, false);
});

test("缺少可用文稿时，DSH 工具保留部分结果并标明缺口", async t => {
  const { profile, stats } = await harness(t);
  stats.content = "";
  const web = await profile();
  const value = await web.extract({ full_notes: true });
  assert.equal(value.success, true);
  assert.match(value.coverage, /未获取完整文稿/);
  await web.stop();
  assert.equal(web.messages.length, 0);
});

test("辅助结果晚于结论到达时保留结论，跨登录回填被拒绝", async t => {
  const home = await temp(t);
  const store = createLoginStore(resolveDataDirectory(home));
  const repo = frameRecords(store, null, bv, { cid: 1, page: 1 });
  const path = join(home, "sample.jpg");
  await writeFile(path, "test image");
  await repo.add([{ time: 3, has_image: true, path, reason: "test" }]);
  const [before] = await repo.list();
  await repo.save({ ...before, status: "verified", fact: "已确认" });
  await repo.markAssisted(before);
  const [after] = await repo.list();
  assert.equal(after.status, "verified");
  assert.equal(after.assisted, true);
  await store.write({ sessdata: "bogus" });
  await assert.rejects(repo.save(before), /登录/);
  await store.write(null);
  const fresh = frameRecords(store, await store.read(), bv, { cid: 1, page: 1 });
  assert.deepEqual(await fresh.list(), []);
});

test("抓帧目标数量不匹配时不提取，按时间只抓帧不触发续读", mediaTest, async t => {
  const { profile, video, stats } = await harness(t);
  const web = await profile("web", true);
  const result = await web.extract({ timestamps: [3, 10], frame_goals: ["A"] });
  assert.equal(result.success, false);
  assert.equal(stats.downloads, 0);
  await video();
  const targeted = await web.extract({ timestamps: [3], frame_goals: ["A"], full_notes: true });
  assert.equal(targeted.coverage, undefined);
  await web.stop();
  assert.equal(web.messages.length, 0);
  const args = { action: "describe", frame_ids: ["../outside"] };
  assert.equal((await web.evidence(args)).success, false);
  assert.deepEqual(stats.sends, []);
});

test("局部最后一页和跨会话续读不把未返回的前段冒充完整覆盖", async t => {
  const { profile } = await harness(t);
  const web = await profile();
  const first = await web.extract({ full_notes: true });
  web.event("turn/end");
  web.event("turn/start");
  const last = await web.extract({ full_notes: true, transcript_cursor: first.transcript_page.next_cursor });
  assert.match(last.coverage, /未覆盖 1–/);
  assert.doesNotMatch(last.coverage, /完整返回/);
  const query = await web.extract({ transcript_query: "价格", full_notes: true });
  assert.equal(query.coverage, undefined);
  await web.stop();
  assert.equal(web.messages.length, 0);
});

test("回查目录不可写时仍能交付原始抓帧", mediaTest, async t => {
  const { profile, video, store } = await harness(t);
  const web = await profile("web", true);
  await video();
  await store.write(null);
  await writeFile(join(store.directory, "evidence"), "unrelated file");
  const value = await web.extract({ timestamps: [2], frame_goals: ["图例"] });
  assert.equal(value.success, true);
  assert.equal(value.frames.frames[0].has_image, true);
  assert.match(value.frames.note, /回查受限/);
  assert.equal(await readFile(join(store.directory, "evidence"), "utf8"), "unrelated file");
});
