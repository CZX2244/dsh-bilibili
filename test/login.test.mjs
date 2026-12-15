import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Context } from "@deepseek-ai/cordis";
import SystemPrompt from "@deepseek-ai/dsh-system-prompt";
import Tools from "@deepseek-ai/dsh-tools";
import * as bilibili from "../lib/index.js";
import { createLoginStore, normalizeCredential, resolveDataDirectory } from "../lib/state.js";

const cookieA = "fake-cookie-a";
const cookieB = "fake-cookie-b";
const qrKey = "fake-qr-key";
const bv = "BV1abcdefghJ";

async function setup(t, subtitles = false) {
  const home = await mkdtemp(join(tmpdir(), "dsh-bili-login-"));
  const contexts = [];
  t.after(async () => {
    await Promise.all(contexts.map((ctx) => ctx.fiber.dispose()));
    await rm(home, { recursive: true, force: true });
  });
  const requests = [];
  t.mock.method(globalThis, "fetch", async (target, init = {}) => {
    init.signal?.throwIfAborted();
    const path = new URL(target).pathname;
    const cookie = new Headers(init.headers).get("cookie");
    requests.push({ path, cookie });
    if (path.endsWith("/qrcode/generate")) return Response.json({
      code: 0, data: { url: "https://www.bilibili.com/login?key=" + qrKey, qrcode_key: qrKey },
    });
    if (path.endsWith("/qrcode/poll")) return Response.json({
      code: 0, data: { code: 0, url: "https://www.bilibili.com/crossDomain?SESSDATA=" + cookieB + "&DedeUserID=42" },
    });
    if (path === "/x/web-interface/nav") return Response.json({ code: 0, data: { isLogin: Boolean(cookie), mid: 42 } });
    if (path === "/x/web-interface/view") return Response.json({ code: 0, data: { title: "测试", duration: 30, cid: 111, aid: 222 } });
    if (subtitles && path.endsWith("/player/v2")) {
      const subtitle_url = "https://subs.example.test/" + (cookie ? "private" : "public");
      return Response.json({ code: 0, data: { subtitle: { subtitles: [{ lan: "zh", subtitle_url }] } } });
    }
    if (path === "/private" || path === "/public") return Response.json({ body: [
      { from: 0, to: 3, content: path + "测试".repeat(14000) }, { from: 20, to: 25, content: "更正结果" },
    ] });
    if (path.endsWith(".xml")) return new Response("<i/>");
    return Response.json({ code: 0, data: {} });
  });
  async function profile(name, config = {}, ask) {
    const ctx = new Context();
    contexts.push(ctx);
    ctx.provide("profileContext", { home, name });
    ctx.provide("sessionProjections", { register: async () => ({ stateOf: () => undefined }) });
    const agent = { id: name };
    if (ask) ctx.provide("userQuestions", { ask });
    await ctx.plugin(SystemPrompt, {});
    await ctx.plugin(Tools, {});
    await ctx.plugin(await import("@deepseek-ai/dsh-tool-registry-native"), {});
    await ctx.plugin(bilibili, { framesDir: home, asrProvider: "none", extractFrames: false, ...config });
    return (name, args, suppliedAgent = agent) => ctx.tools.get("bilibili_" + name).execute(args, {
      agent: suppliedAgent, signal: new AbortController().signal,
    });
  }
  return { home, requests, profile, store: createLoginStore(resolveDataDirectory(home)) };
}

test("DSH 工具跨 profile 续读、关键词查找与退出登录后的缓存隔离", async (t) => {
  const { profile, requests } = await setup(t, true);
  const web = await profile("web");
  const cli = await profile("cli");
  await web("login", { action: "save", sessdata: cookieA });
  const first = await web("extract", { url: bv });
  const display = bilibili.formatExtraction(first);
  assert.match(display, /private/);
  assert.doesNotMatch(display, /更正结果/);
  const cursor = /transcript_cursor="([^"]+)"/.exec(display)[1];
  const next = await cli("extract", { url: bv, transcript_cursor: cursor });
  assert.match(bilibili.formatExtraction(next), /更正结果/);
  const lookup = await cli("extract", { url: bv, transcript_query: "更正" });
  assert.equal(lookup.transcript_page.mode, "search");
  assert.equal(requests.filter(r => r.path === "/private").length, 1);
  await cli("login", { action: "logout" });
  const expired = await web("extract", { url: bv, transcript_cursor: cursor });
  assert.equal(expired.success, false);
  assert.doesNotMatch(JSON.stringify(expired), /private|fake-cookie/);
  const fresh = await web("extract", { url: bv, transcript_at: 1 });
  assert.match(fresh.transcript.text, /public/);
  assert.doesNotMatch(fresh.transcript.text, /private/);
  assert.equal(requests.filter(r => r.path === "/public").length, 1);
});

test("先确认再迁移，所有 profile 切换账号、体检、退出与重启一致", async (t) => {
  const { home, requests, profile, store } = await setup(t);
  let question;
  const web = await profile("web", { sessdata: cookieA }, async ({ questions, agent }) => {
    assert.equal(agent.id, "web");
    question = questions[0];
    return { answers: [{ id: question.id, selected: [question.options[0].label] }] };
  });
  const other = await profile("other", { sessdata: "different-legacy-cookie" });
  assert.equal((await web("login", { action: "status" })).migration_available, true);
  const before = await web("doctor", { refresh: true });
  assert.match(before.checks.find((c) => c.id === "credentials").detail, /未迁移/);
  assert.equal(before.checks.find(c => c.id === "bcut").status, "info");
  assert.ok(requests.every(r => !r.path.includes("rubick-interface")));
  assert.equal((await web("extract", { url: bv })).success, true);
  assert.ok(requests.every((request) => request.cookie === null));
  assert.equal(await store.read(), null);

  const migrated = await web("login", { action: "migrate" });
  assert.equal(migrated.status, "migrated");
  assert.match(question.question, /所有 profile/);
  assert.doesNotMatch(JSON.stringify(question), /fake-cookie/);
  assert.equal((await store.read()).credential.sessdata, cookieA);
  assert.equal((await other("login", { action: "status" })).logged_in, true);
  await other("extract", { url: bv });
  assert.equal(requests.findLast((r) => r.path.endsWith("/view")).cookie, "SESSDATA=" + cookieA);
  assert.equal((await other("doctor", {})).checks.find((c) => c.id === "credential-validity").status, "ok");

  const start = await other("login", { action: "start" });
  assert.equal(start.status, "waiting_scan");
  assert.deepEqual((await readFile(start.qr_image_path)).subarray(0, 4), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const scanned = await other("login", { action: "poll", qrcode_key: start.qrcode_key });
  assert.equal(scanned.status, "success");
  assert.doesNotMatch(JSON.stringify(scanned), /fake-cookie/);
  await assert.rejects(stat(start.qr_image_path), { code: "ENOENT" });
  assert.equal((await web("login", { action: "status" })).dedeuserid, "42");
  await web("extract", { url: bv });
  assert.equal(requests.findLast((r) => r.path.endsWith("/view")).cookie, "SESSDATA=" + cookieB);

  const logout = await web("login", { action: "logout" });
  assert.equal(logout.cleared, true);
  const restarted = await profile("restarted", { sessdata: cookieA });
  assert.equal((await restarted("login", { action: "status" })).migration_available, false);
  assert.equal((await other("login", { action: "status" })).logged_in, false);
  await restarted("extract", { url: bv });
  assert.equal(requests.findLast((r) => r.path.endsWith("/view")).cookie, null);
  assert.ok((await other("doctor", {})).checks.every((c) => c.id !== "credential-validity"));
  assert.doesNotMatch(await readFile(join(home, "dsh-bilibili", "login-state.json"), "utf8"), /fake-cookie/);
  assert.doesNotMatch(await readFile(join(home, "dsh-bilibili", "doctor-cache.json"), "utf8"), /fake-cookie/);
});

test("没有确认界面或用户跳过时不使用旧登录", async (t) => {
  const { requests, profile, store } = await setup(t);
  const noUi = await profile("headless", { sessdata: cookieA });
  assert.equal((await noUi("login", { action: "migrate", confirm: true })).status, "needs_confirmation");
  const web = await profile("web", { sessdata: cookieB }, async ({ questions }) => ({
    answers: [{ id: questions[0].id, selected: ["暂不迁移"] }],
  }));
  assert.equal((await web("login", { action: "migrate" })).status, "skipped");
  await web("extract", { url: bv });
  assert.ok(requests.every((request) => request.cookie === null));
  assert.equal(await store.read(), null);
});

test("等待迁移答复时另一 profile 的退出优先", async (t) => {
  const { profile, store } = await setup(t);
  const other = await profile("other");
  const web = await profile("web", { sessdata: cookieA }, async ({ questions }) => {
    await other("login", { action: "logout" });
    return { answers: [{ id: questions[0].id, selected: [questions[0].options[0].label] }] };
  });
  assert.equal((await web("login", { action: "migrate" })).status, "skipped");
  assert.equal((await store.read()).credential, null);
});

test("旧文件和配置分别可选，首次并发迁移只有一次成功", async (t) => {
  const { home } = await setup(t);
  const file = join(home, "legacy.json");
  await writeFile(file, JSON.stringify({ sessdata: cookieA, dedeuserid: "256" }));
  const store1 = createLoginStore(resolveDataDirectory(home), file);
  const store2 = createLoginStore(resolveDataDirectory(home), file);
  const candidates = await store1.legacyCandidates(cookieB);
  assert.deepEqual(candidates.map((x) => x.credential.sessdata), [cookieB, cookieA]);
  assert.equal((await store1.legacyCandidates(cookieA)).length, 1);
  const result = await Promise.all(candidates.map(({ credential }, index) =>
    [store1, store2][index].write(credential, { onlyIfAbsent: true })));
  assert.equal(result.filter(Boolean).length, 1);
  assert.equal((await store1.read()).credential.sessdata, candidates[result.indexOf(true)].credential.sessdata);
  assert.equal((await createLoginStore(join(home, "different-home")).read()), null);
  if (process.platform !== "win32") assert.equal((await stat(join(store1.directory, "login-state.json"))).mode & 0o777, 0o600);
  assert.equal(resolveDataDirectory("~/other-home"), join(homedir(), "other-home", "dsh-bilibili"));
  assert.equal(normalizeCredential("cookie; other=1"), null);
});
