import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { extractAll } from "../lib/extractor.js";
import { formatExtraction } from "../lib/format.js";
import { cuts, fineCut, fineFps, jpegTime, makeClips } from "../bench/fixtures.mjs";

const bv = "BV1abcdefghJ";
const video = "https://www.bilibili.com/video/" + bv;
const media = "https://media.example.test";
const json = (value) => Response.json(value);
const success = (data) => json({ code: 0, data });

function fixture(t, overrides = {}) {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (target, init = {}) => {
    const url = new URL(target);
    init.signal?.throwIfAborted();
    requests.push({ host: url.hostname, path: url.pathname, params: url.searchParams, headers: new Headers(init.headers), redirect: init.redirect });
    const custom = await overrides.fetch?.(url, init);
    if (custom) return custom;
    if (url.hostname === "b23.tv") return new Response(null, { status: 302, headers: { Location: video + "?p=2" } });
    if (url.pathname === "/x/web-interface/view") {
      return success({ title: "两段视频", aid: 9, cid: 11, duration: 32, pages: [
        { page: 1, cid: 11, duration: 12, part: "第一段" },
        { page: 2, cid: 22, duration: 20, part: "第二段" },
      ] });
    }
    if (url.pathname === "/x/web-interface/nav") return success({});
    if (url.pathname === "/x/player/v2") {
      const cid = url.searchParams.get("cid");
      return success({ subtitle: { subtitles: [{ lan: "zh", subtitle_url: media + "/subs/" + cid }] } });
    }
    if (url.pathname.startsWith("/subs/")) {
      return json({ body: [{ from: 1, to: 3, content: "字幕 " + basename(url.pathname) }] });
    }
    if (url.pathname === "/x/v2/reply") {
      return success({ page: { count: 1 }, replies: [{ member: { uname: "观众" }, content: { message: "评论" } }] });
    }
    if (url.hostname === "comment.bilibili.com") return new Response('<d p="1,1">弹幕 ' + url.pathname + '</d>');
    if (url.pathname === "/x/player/playurl") {
      const base = overrides.mediaBase ?? media;
      const cid = url.searchParams.get("cid");
      return success({ dash: {
        audio: [{ baseUrl: base + "/audio-" + cid + ".m4s" }],
        video: [80, 32, 16].map((id) => ({ id, baseUrl: base + "/video-" + cid + "-" + id + ".mp4" })),
      } });
    }
    throw new Error("Unexpected fixture request: " + url.pathname);
  });
  return requests;
}

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), "dsh-bili-extract-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("普通提取只取评论，弹幕按次开启，关闭时不请求也不显示", async (t) => {
  const requests = fixture(t);
  const options = { url: video, framesDir: await tempDir(t), extractFrames: false };
  for (const flag of [{}, { includeDanmaku: true }, { includeDanmaku: false }, {}, { includeDanmaku: "false" }]) {
    const before = requests.length;
    const result = await extractAll({ ...options, ...flag });
    const optedIn = flag.includeDanmaku === true;
    const xml = requests.slice(before).filter(r => r.host === "comment.bilibili.com");
    assert.equal(xml.length, optedIn ? 1 : 0);
    assert.equal(result.danmaku.requested, optedIn);
    assert.equal(result.danmaku.samples.length, optedIn ? 1 : 0);
    const text = formatExtraction(result);
    assert.match(text, /Hot comments/);
    assert.match(text, /字幕 11/);
    if (optedIn) assert.ok(text.includes("弹幕 /11.xml"));
    else assert.doesNotMatch(text, /danmaku|弹幕/i);
  }
});

test("弹幕空样本与未请求明确区分，保留视频元数据中的原始统计", async (t) => {
  fixture(t, { fetch(url) {
    if (url.pathname === "/x/web-interface/view") return success({ aid: 9, cid: 11, stat: { danmaku: 18 } });
    if (url.hostname === "comment.bilibili.com") return new Response("<i/>");
  } });
  const opts = { url: video, framesDir: await tempDir(t), extractFrames: false };
  const skipped = await extractAll(opts);
  assert.equal(skipped.metadata.stats.danmaku, 18);
  assert.doesNotMatch(formatExtraction(skipped), /danmaku/i);
  const empty = await extractAll({ ...opts, includeDanmaku: true });
  assert.equal(empty.danmaku.requested, true);
  assert.match(formatExtraction(empty), /Danmaku: no samples/);
});

test("弹幕接口失败不影响文稿和评论，只有主动请求时才报告失败", async (t) => {
  fixture(t, { fetch: url => url.hostname === "comment.bilibili.com" ? new Response(null, { status: 503 }) : undefined });
  const opts = { url: video, framesDir: await tempDir(t), extractFrames: false };
  const result = await extractAll({ ...opts, includeDanmaku: true });
  assert.equal(result.success, true);
  assert.match(formatExtraction(result), /Danmaku unavailable: danmaku HTTP 503/);
  assert.match(result.transcript.text, /字幕 11/);
  assert.equal(result.comments.fetched, 1);
  assert.doesNotMatch(formatExtraction(await extractAll(opts)), /danmaku|弹幕/i);
});

test("分 P 直链和短链使用同一 CID，评论依然属于整条投稿", async (t) => {
  const requests = fixture(t);
  const options = { framesDir: await tempDir(t), extractFrames: false, asrProvider: "none", sessdata: "fixture-cookie", includeDanmaku: true };
  const first = await extractAll({ ...options, url: bv });
  const second = await extractAll({ ...options, url: video + "?p=2" });
  const short = await extractAll({ ...options, url: "https://b23.tv/sample" });
  assert.equal(first.metadata.page, 1);
  assert.equal(first.metadata.duration, 12);
  assert.match(first.transcript.text, /11/);
  assert.equal(second.metadata.pages, 2);
  assert.equal(second.metadata.page, 2);
  assert.equal(second.metadata.duration, 20);
  assert.match(second.transcript.text, /22/);
  assert.match(formatExtraction(second), /P2 — 第二段/);
  assert.equal(short.transcript.text, second.transcript.text);
  assert.deepEqual(short.danmaku.top_messages, second.danmaku.top_messages);
  assert.deepEqual(requests.filter(r => r.host === "comment.bilibili.com").map(r => r.path), ["/11.xml", "/22.xml", "/22.xml"]);
  assert.equal(second.comments.comments[0].content, "评论");
  assert.ok(requests.filter((r) => r.path === "/x/v2/reply").every((r) => r.params.get("oid") === "9"));
  for (const request of requests) {
    assert.equal(request.headers.has("cookie"), request.host === "api.bilibili.com");
    if (request.headers.has("cookie")) assert.equal(request.redirect, "error");
  }
  assert.ok(requests.some((r) => r.host === "b23.tv" && r.redirect === "manual"));
});

test("分 P 非法或不存在会报错，短链只跟随受支持的站点", async (t) => {
  const requests = fixture(t, {
    fetch: (url) => url.hostname === "b23.tv" ? new Response(null, { status: 302, headers: { Location: media + "/unrelated" } }) : undefined,
  });
  assert.match((await extractAll({ url: video + "?p=0" })).error, /positive integer/);
  assert.match((await extractAll({ url: video + "?p=3" })).error, /P3/);
  assert.equal((await extractAll({ url: "https://b23.tv/sample" })).success, false);
  assert.deepEqual(requests.map((r) => r.host), ["api.bilibili.com", "b23.tv"]);
});

test("字幕为空才转写，转写缓存按分 P 和配置隔开", async (t) => {
  const framesDir = await tempDir(t);
  let submitted = 0;
  fixture(t, {
    fetch(url, init) {
      if (url.pathname === "/x/player/v2") return success({
        need_login_subtitle: true,
        view_points: [
          { from: 0, to: 10, content: "序幕" },
          { from: 10, to: 20, content: "正文" },
        ],
      });
      if (url.pathname.endsWith("/task")) {
        const { resource } = JSON.parse(init.body);
        submitted++;
        return success({ task_id: resource.includes("22") ? "P2" : "P1" });
      }
      if (url.pathname.endsWith("/task/result")) return success({ state: 4, result: JSON.stringify({
        utterances: [null, { start_time: null, end_time: 0, transcript: "无效" },
          { start_time: 1_000, end_time: 2_000, transcript: url.searchParams.get("task_id") }],
      }) });
    },
  });
  const options = { framesDir, extractFrames: false, asrProvider: "bcut" };
  const first = await extractAll({ ...options, url: video });
  const second = await extractAll({ ...options, url: video + "?p=2" });
  const again = await extractAll({ ...options, url: video + "?p=2" });
  assert.equal(first.transcript.text, "P1");
  assert.equal(second.transcript.text, "P2");
  assert.deepEqual(second.transcript, again.transcript);
  assert.equal("chapters" in second.transcript, false);
  assert.deepEqual(second.chapters, [
    { start: 0, end: 10, title: "序幕" },
    { start: 10, end: 20, title: "正文" },
  ]);
  assert.equal(second.metadata.url, video + "?p=2");
  assert.ok(Number.isFinite(Date.parse(second.extracted_at)));
  assert.equal(submitted, 2);
  const formattedSecond = formatExtraction(second);
  assert.match(formattedSecond, /require login/);
  assert.doesNotMatch(formattedSecond, /video has no subtitle track/);
  assert.match(formattedSecond, /--- Native chapters ---/);
  await extractAll({ ...options, url: video + "?p=2", asrProvider: "auto" });
  assert.equal(submitted, 3);
  const disabled = await extractAll({ ...options, url: video + "?p=2", asrProvider: "none" });
  assert.equal(disabled.transcript.text, "");
});

test("评论失败时保留字幕，弹幕采样覆盖 200 条之后的高峰", async (t) => {
  fixture(t, { fetch(url) {
    if (url.pathname === "/x/v2/reply") return json({ code: -1, message: "comment service unavailable" });
    if (url.hostname === "comment.bilibili.com") return new Response(
      '<d p="1,1">开场</d>'.repeat(200) + '<d p="630,1">后段高峰</d>'.repeat(220),
    );
  } });
  const value = await extractAll({ url: video, extractFrames: false, framesDir: await tempDir(t), includeDanmaku: true });
  assert.ok(value.transcript.text);
  assert.match(formatExtraction(value), /Comments unavailable: comments failed/);
  assert.ok(value.danmaku.timeline_samples.some((sample) => sample.text === "后段高峰"));
  assert.match(formatExtraction(value), /10:30 后段高峰/);
});

test("取消时停止重试和 ASR 后续降级", async (t) => {
  const controller = new AbortController();
  const cancel = new Error("user cancelled");
  const requests = fixture(t, { fetch(url) {
    if (url.pathname === "/x/player/v2") return success({});
    if (url.pathname.endsWith("/task")) {
      controller.abort(cancel);
      throw cancel;
    }
  } });
  await assert.rejects(extractAll({ url: video, framesDir: await tempDir(t), extractFrames: false, asrProvider: "auto", signal: controller.signal }), cancel);
  assert.equal(requests.filter((r) => r.path === "/x/player/playurl").length, 1);
});

test("取消视频下载后丢弃临时文件，并停止抓帧", async (t) => {
  const framesDir = await tempDir(t);
  const controller = new AbortController();
  const cancelled = new Error("frame download cancelled");
  let reads = 0;
  fixture(t, { fetch(url) {
    if (!url.pathname.startsWith("/video-")) return;
    return new Response(new ReadableStream({
      pull(stream) {
        if (++reads === 1) stream.enqueue(new Uint8Array([1, 2, 3]));
        else {
          controller.abort(cancelled);
          stream.error(cancelled);
        }
      },
    }));
  } });
  await assert.rejects(extractAll({ url: video, framesDir, timestamps: [1], signal: controller.signal }), cancelled);
  assert.equal(reads, 2);
  assert.deepEqual(await readdir(join(framesDir, bv, "11")), ["cache"]);
  assert.deepEqual(await readdir(join(framesDir, bv, "11", "cache", "anonymous")), ["subtitle.json"]);
});

test("本地 ASR 缺少 FFmpeg 时不请求音频", async (t) => {
  const requests = fixture(t, { fetch: (url) => url.pathname === "/x/player/v2" ? success({}) : undefined });
  const value = await extractAll({
    url: video, framesDir: await tempDir(t), asrProvider: "whisper-local", extractFrames: false,
    envReport: { checks: [{ id: "ffmpeg", status: "missing", label: "FFmpeg" }] },
  });
  assert.match(value.transcript.note, /missing FFmpeg/);
  assert.ok(requests.every((r) => r.path !== "/x/player/playurl"));
});

const hasFfmpeg = spawnSync("ffmpeg", ["-version"], { stdio: "ignore", windowsHide: true }).status === 0;

test("FFmpeg 实际验证本地缓存、并发图片、远程回退与视觉失败", { skip: !hasFfmpeg && "FFmpeg unavailable" }, async (t) => {
  const framesDir = await tempDir(t);
  const clips = new Map();
  for (const [cid, color] of [[11, "red"], [22, "blue"]]) {
    const clip = join(framesDir, `clip-${cid}.mp4`);
    const generated = spawnSync("ffmpeg", ["-y", "-f", "lavfi", "-i", `color=${color}:size=64x64:duration=4`,
      "-c:v", "mpeg4", "-movflags", "+faststart", clip], { encoding: "utf8", windowsHide: true });
    assert.equal(generated.status, 0, generated.stderr);
    clips.set(cid, await readFile(clip));
  }
  let remoteRequests = 0;
  const server = createServer((req, res) => {
    remoteRequests++;
    const cid = Number(/video-(\d+)/.exec(req.url)?.[1]);
    const bytes = clips.get(cid);
    if (!bytes) { res.writeHead(404).end(); return; }
    const from = Number(/bytes=(\d+)-/.exec(req.headers.range ?? "")?.[1] ?? 0);
    const headers = { "Content-Type": "video/mp4", "Content-Length": bytes.length - from, "Accept-Ranges": "bytes" };
    if (req.headers.range) headers["Content-Range"] = `bytes ${from}-${bytes.length - 1}/${bytes.length}`;
    res.writeHead(req.headers.range ? 206 : 200, headers).end(bytes.subarray(from));
  });
  await new Promise((resolve, reject) => server.listen(0, "127.0.0.1", resolve).once("error", reject));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  let failDownload = false;
  const requests = fixture(t, {
    mediaBase: `http://127.0.0.1:${server.address().port}`,
    fetch(url) {
      if (url.hostname === "127.0.0.1") {
        if (failDownload) return new Response(null, { status: 502 });
        return new Response(clips.get(Number(/video-(\d+)/.exec(url.pathname)?.[1])));
      }
      if (url.pathname === "/v1/chat/completions") return new Response(null, { status: 503 });
    },
  });
  const opts = { url: video, framesDir, timestamps: [1], detectScenes: false, sharpFrames: false };
  // An old BV-only download must never be used for either part.
  const first = await extractAll(opts);
  await writeFile(join(framesDir, bv, "video.mp4"), clips.get(11));
  const [second, concurrent] = await Promise.all([extractAll({ ...opts, url: video + "?p=2" }), extractAll(opts)]);
  assert.deepEqual([first.frames.mode, second.frames.mode, concurrent.frames.mode], ["local", "local", "local"]);
  assert.match(concurrent.frames.note, /cached/);
  const paths = [first, second, concurrent].map((value) => value.frames.frames[0].path);
  assert.equal(new Set(paths).size, 3);
  assert.notDeepEqual(await readFile(paths[0]), await readFile(paths[1]));
  assert.deepEqual(await readFile(paths[0]), await readFile(paths[2]));
  assert.equal(requests.filter((r) => r.host === "127.0.0.1").length, 2);
  assert.equal(requests.filter((r) => r.path === "/x/player/playurl").length, 2, "reuse video without fetching a new signed URL");
  assert.ok(requests.some((r) => r.path === "/video-22-32.mp4"));
  assert.deepEqual(await readdir(dirname(paths[0])), ["frame_001.jpg"]);

  // A clock rollback must not extend a temporary cache's 24 h lifetime.
  const cachePath = join(framesDir, bv, "11", "cache", "anonymous", "video-32.mp4");
  const future = new Date(Date.now() + 3600_000);
  await utimes(cachePath, future, future);
  assert.match((await extractAll({ ...opts, keepVideo: true })).frames.note, /cached/);
  const refreshed = await extractAll(opts);
  assert.equal(refreshed.frames.mode, "local");
  assert.match(refreshed.frames.note, /downloaded/);
  assert.equal(requests.filter(r => r.host === "127.0.0.1").length, 3);

  failDownload = true;
  const fallback = await extractAll({ ...opts, quality: 80, visionProvider: "openai-compatible", visionBaseUrl: media + "/v1" });
  assert.equal(fallback.frames.mode, "remote");
  assert.match(fallback.frames.note, /HTTP 502/);
  assert.ok(fallback.frames.frames[0].has_image);
  assert.match(fallback.frames.frames[0].vision_error, /503/);
  assert.ok(remoteRequests > 0);
  failDownload = false;
  const overCap = await extractAll({ ...opts, maxDownloadMb: 0.0001 });
  assert.equal(overCap.frames.mode, "remote");
  assert.match(overCap.frames.note, /exceeded/);
  assert.ok(overCap.frames.frames[0].has_image);
});

test("原生字幕缓存跨调用复用，24 小时过期，清理限定文稿，损坏后重取", async (t) => {
  const framesDir = await tempDir(t);
  let count = 0;
  fixture(t, { fetch(url) {
    if (url.pathname === "/x/player/v2") return success({
      view_points: [{ from: 0, to: 10, content: "原生章节" }],
      subtitle: { subtitles: [{ lan: "zh", subtitle_url: media + "/subs/11" }] },
    });
    if (url.pathname.startsWith("/subs/")) return json({ body: [{ from: 1, to: 2, content: "版本" + (++count) }] });
  } });
  const opts = { url: video, framesDir, extractFrames: false };
  const first = await extractAll(opts);
  const cacheDir = join(framesDir, bv, "11", "cache", "anonymous");
  const file = join(cacheDir, "subtitle.json");
  const now = Date.now();
  const day = 24 * 3600 * 1000;
  const almostExpired = new Date(now - day + 60_000);
  await utimes(file, almostExpired, almostExpired);
  const before = await stat(file);
  // A fresh Node process may resolve the same CID, but cannot fetch any subtitles.
  const restarted = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { extractAll } from "${new URL("../lib/extractor.js", import.meta.url)}";
    globalThis.fetch = async url => {
      if (new URL(url).pathname !== "/x/web-interface/view") process.exit(5);
      return Response.json({ code: 0, data: { cid: 11, duration: 12 } });
    };
    const result = await extractAll({ url: "${bv}", framesDir: process.argv[1], transcriptRequest: { at: 1 } });
    console.log(result.transcript.text);
  `, framesDir], { encoding: "utf8", windowsHide: true });
  assert.equal(restarted.status, 0, restarted.stderr);
  assert.match(restarted.stdout, /版本1/);
  const again = await extractAll(opts);
  assert.equal(count, 1);
  assert.deepEqual(again.chapters, first.chapters);
  assert.equal((await stat(file)).mtimeMs, before.mtimeMs);
  const expired = new Date(now - day);
  const orphan = join(cacheDir, "transcript-" + "a".repeat(64) + ".json");
  const keep = join(cacheDir, "video-32.mp4");
  for (const path of [keep, orphan]) await writeFile(path, "keep");
  for (const path of [file, orphan, keep]) await utimes(path, expired, expired);
  assert.equal((await extractAll(opts)).transcript.text, "版本2");
  await assert.rejects(stat(orphan), { code: "ENOENT" });
  assert.equal(await readFile(keep, "utf8"), "keep");
  for (const bad of ["not-json", '{"text":"错误","source":"subtitle","segments":[null],"total_segments":1}']) {
    await writeFile(file, bad);
    const repaired = await extractAll(opts);
    assert.match(repaired.transcript.text, /^版本/);
    assert.equal(JSON.parse(await readFile(file, "utf8")).text, repaired.transcript.text);
  }
  assert.equal(count, 4);
});

test("只读或不可用缓存不阻塞提取，不缓存失败或空字幕", async (t) => {
  const framesDir = await tempDir(t);
  let attempts = 0;
  fixture(t, { fetch(url) {
    if (url.pathname.startsWith("/subs/") && ++attempts === 1) return new Response(null, { status: 502 });
  } });
  const opts = { framesDir, url: video, asrProvider: "none", extractFrames: false };
  assert.match((await extractAll(opts)).transcript.note, /502/);
  assert.equal((await extractAll(opts)).transcript.text, "字幕 11");
  const blocked = join(framesDir, "not-a-directory");
  await writeFile(blocked, "untouched");
  assert.equal((await extractAll({ ...opts, framesDir: blocked })).transcript.text, "字幕 11");
  assert.equal(await readFile(blocked, "utf8"), "untouched");
  assert.equal(attempts, 3);
});

test("并发补读只请求一次原生字幕，取消等待者不影响其他请求", async (t) => {
  const framesDir = await tempDir(t);
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const requests = fixture(t, { async fetch(url) {
    if (url.pathname.startsWith("/subs/")) {
      started.resolve();
      await release.promise;
    }
  } });
  const opts = { framesDir, url: video, transcriptRequest: { at: 0 } };
  const owner = extractAll(opts);
  await started.promise;
  const controller = new AbortController();
  const waiter = extractAll({ ...opts, signal: controller.signal });
  const third = extractAll(opts);
  await new Promise(resolve => setTimeout(resolve, 20));
  controller.abort(new Error("stop waiting"));
  try { await assert.rejects(waiter, /stop waiting/); } finally { release.resolve(); }
  for (const value of await Promise.all([owner, third])) {
    assert.match(value.transcript.text, /字幕 11/);
    assert.equal(value.frames.enabled, false);
  }
  assert.equal(requests.filter(r => r.path.startsWith("/subs/")).length, 1);
  assert.ok(requests.every(r => !r.path.endsWith("/playurl") && !r.path.endsWith("/reply") && !r.path.endsWith(".xml")));
});

test("原生字幕按登录版本隔离，换号或退出后不能用旧游标", async (t) => {
  const framesDir = await tempDir(t);
  let fetched = 0;
  const requests = fixture(t, { fetch(url) {
    if (url.pathname.startsWith("/subs/")) {
      fetched++;
      return json({ body: [{ from: 0, to: 5, content: "测试".repeat(17000) + "尾部更正" }] });
    }
  } });
  const opts = { framesDir, url: video, sessdata: "fixture", cacheScope: "login-1", extractFrames: false };
  const first = await extractAll(opts);
  const cursor = first.transcript_page.next_cursor;
  assert.ok(cursor);
  assert.ok(formatExtraction(first).includes(cursor));
  assert.doesNotMatch(formatExtraction(first), /尾部更正/);
  const continuation = { ...opts, transcriptRequest: { cursor }, extractFrames: true };
  const second = await extractAll(continuation);
  assert.match(formatExtraction(second), /尾部更正/);
  assert.equal(second.frames.enabled, false);
  assert.equal(fetched, 1);
  for (const changes of [{ cacheScope: "login-2" }, { sessdata: "" }, { url: video + "?p=2" }]) {
    const changed = await extractAll({ ...continuation, ...changes });
    assert.equal(changed.success, false);
    assert.match(changed.error, /不匹配/);
  }
  assert.equal(fetched, 4);
  assert.equal(requests.filter(r => r.path.endsWith("/reply")).length, 1);
  assert.equal(requests.filter(r => r.path.endsWith(".xml")).length, 0);
});

test("无效分段参数不触发媒体请求，未命中不会误报无字幕", async (t) => {
  const opts = { url: video, framesDir: await tempDir(t) };
  const requests = fixture(t);
  for (const transcriptRequest of [{ at: -5 }, { cursor: "x" }, { query: " " }, { at: 0, query: "test" }]) {
    assert.equal((await extractAll({ ...opts, transcriptRequest })).success, false);
  }
  assert.equal(requests.length, 0);
  assert.equal((await extractAll({ ...opts, transcriptRequest: { at: 12 } })).success, false);
  const result = await extractAll({ ...opts, transcriptRequest: { query: "missing" } });
  assert.match(formatExtraction(result), /未匹配到字幕/);
  assert.doesNotMatch(formatExtraction(result), /No transcript available/);
  assert.ok(requests.every(r => !r.path.endsWith("/playurl")));
});

test("保留原生章节，即使字幕和语音转写都失败", async (t) => {
  fixture(t, { fetch(url) {
    if (url.pathname === "/x/player/v2") return success({ view_points: [{ from: 0, to: 11, content: "第一章" }] });
    if (url.pathname.endsWith("/task")) return new Response(null, { status: 503 });
  } });
  const result = await extractAll({ url: video, framesDir: await tempDir(t), extractFrames: false });
  assert.equal(result.success, true);
  assert.equal(result.chapters[0].title, "第一章");
  assert.match(formatExtraction(result), /No transcript available.*ASR fallback failed.*503/);
});

test("FFmpeg 实际 JPEG 在切换后，静止画面不提前，保留 25 fps 定位精度", { skip: !hasFfmpeg && "FFmpeg unavailable" }, async (t) => {
  const root = await tempDir(t);
  const clips = makeClips(root);
  let source;
  fixture(t, { async fetch(url) {
    if (url.pathname === "/x/web-interface/view") return success({ aid: 9, cid: 11, duration: clips[source].duration });
    if (url.pathname.endsWith(".mp4")) return new Response(await readFile(join(root, source + ".mp4")));
  } });
  async function frames(name, args) {
    source = name;
    const value = await extractAll({ url: bv, framesDir: join(root, name), maxFrames: 3, ...args });
    assert.equal(value.frames.mode, "local");
    assert.ok(value.frames.frames.every(f => f.has_image));
    return value.frames.frames;
  }
  const [fine] = await frames("fine", { timestamps: [3], sharpFrames: false });
  assert.equal(fine.requested_time, 3);
  assert.equal(jpegTime(fine.path, fineFps), fineCut);
  const still = await frames("still", { timestamps: [4, 12, 20], detectScenes: false });
  assert.deepEqual(still.map(f => f.time), [4, 12, 20]);
  for (const args of [{}, { timestamps: [3, 10, 17] }]) {
    const selected = await frames("cuts", args);
    assert.equal(selected.length, cuts.length);
    selected.forEach((f, i) => {
      const actual = jpegTime(f.path);
      assert.ok(actual >= cuts[i] && actual <= cuts[i] + 1.5, JSON.stringify({ actual, f }));
      assert.equal(f.time, actual);
    });
  }
});

test("FFmpeg 支持 blurdetect 时在模糊画面附近选择清晰帧", { skip: !hasFfmpeg && "FFmpeg unavailable" }, async (t) => {
  const run = args => spawnSync("ffmpeg", ["-hide_banner", ...args], { encoding: "utf8", windowsHide: true });
  if (!run(["-filters"]).stdout.includes("blurdetect")) {
    t.diagnostic("legacy FFmpeg build without blurdetect");
    return;
  }
  const framesDir = await tempDir(t);
  const path = join(framesDir, "blur-test.mp4");
  const clip = run(["-y", "-f", "lavfi", "-i", "testsrc2=size=128x128:rate=10:duration=3",
    "-vf", "boxblur=5:enable='lt(t,1)'", "-c:v", "mpeg4", "-q:v", "2", path]);
  assert.equal(clip.status, 0, clip.stderr);
  const bytes = await readFile(path);
  fixture(t, { fetch(url) { if (url.pathname.endsWith(".mp4")) return new Response(bytes); } });
  const result = await extractAll({ url: bv, framesDir, timestamps: [0.5], detectScenes: false, sharpFrames: true });
  const frame = result.frames.frames[0];
  assert.ok(frame.has_image, JSON.stringify(result.frames));
  assert.match(frame.reason, /sharpest/);
  assert.ok(frame.time >= 1 && frame.time <= 2);
  assert.equal(frame.requested_time, 0.5);
});
