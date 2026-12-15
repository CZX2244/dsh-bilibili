// One clean process and cache per revision and repetition. Only local fixture data.
import assert from "node:assert/strict";
import { mkdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { cuts, fineCut, fineFps, fps, jpegTime, scoreEvents } from "./fixtures.mjs";

const [src, fixtures, scratch] = process.argv.slice(2);
const load = name => import(pathToFileURL(join(src, "lib", name + ".js")));
const { extractAll, nearestSubtitleText } = await load("extractor");
const { formatExtraction } = await load("format");
const { selectKeyframeTimestamps } = await load("keyframes");
const opts = { url: "BV1testBENCH", maxFrames: 3, asrProvider: "none", visionProvider: "none" };
const ok = data => Response.json({ code: 0, data });
const durations = { cuts: 24, still: 24, short: 4, fine: 6, text: 6500 };
const clips = new Map();
for (const name of ["cuts", "still", "short", "fine"]) clips.set(name, await readFile(join(fixtures, name + ".mp4")));
const markers = Array.from({ length: 1300 }, (_, i) => "cue" + String(i).padStart(4, "0") + "#");
const long = markers.map((id, i) => ({ from: 5 * i, to: 5 * i + 4, content: id +
  (i === 420 ? "首次报价3999" : i === 1299 ? "终章更正3299" : "可复核的教学内容".repeat(5)) }));
const cues = [0, ...cuts].map((start, i) => ({ start, end: cuts[i] ?? 24, text: "画面" + i }));
const fineCues = [{ start: 0, end: fineCut, text: "旧界面" }, { start: fineCut, end: 6, text: "新界面" }];
const calls = { xml: 0, video: 0, subtitle: 0 };
let source;
const unexpected = [];
globalThis.fetch = async input => {
  const { pathname } = new URL(input);
  switch (pathname) {
    case "/x/web-interface/view": return ok({ title: "本地评测", aid: 9, cid: 11, duration: durations[source] });
    case "/x/web-interface/nav": return ok({});
    case "/x/player/v2": return ok({ subtitle: { subtitles: [{ lan: "zh", subtitle_url: "https://fixture.test/sub" }] } });
    case "/sub":
      calls.subtitle++;
      if (source === "text") return Response.json({ body: long });
      return Response.json({ body: (source === "cuts" ? cues : source === "fine" ? fineCues :
        [{ start: 0, end: durations[source], text: "静态画面" }]).map(s => ({ from: s.start, to: s.end, content: s.text })) });
    case "/x/v2/reply": return ok({ page: { count: 0 }, replies: [] });
    case "/11.xml": calls.xml++; return new Response("<i/>");
    case "/x/player/playurl": return ok({ durl: [{ url: "http://127.0.0.1:1/video.mp4" }] });
    case "/video.mp4": calls.video++; return new Response(clips.get(source));
    default: unexpected.push(pathname); throw new Error("unhandled mock fetch " + pathname);
  }
};
await mkdir(scratch);
const elapsed = {};
const images = [];
async function extract(label, clip, args, dir = label) {
  source = clip;
  const start = performance.now();
  const value = await extractAll({ ...opts, framesDir: join(scratch, dir), ...args });
  elapsed[label] = performance.now() - start;
  assert.ok(value.success && value.transcript.text, value.error ?? value.transcript?.note);
  const frames = value.frames.frames;
  // One historical revision returns no images for very short automatic capture.
  if (clip !== "text") {
    if (clip === "short" && !frames.length) {
      assert.equal(value.frames.strategy, "no timestamps selected");
    } else {
      assert.equal(value.frames.mode, "local", JSON.stringify(value.frames));
      assert.ok(frames.length, "no frames for " + label);
    }
    assert.ok(frames.every(f => f.has_image), JSON.stringify(frames));
    assert.ok(frames.length <= opts.maxFrames);
    images.push(...frames);
  }
  return value;
}

const auto = await extract("auto", "cuts", { sharpFrames: false });
const autoSharp = await extract("autoSharp", "cuts", {});
const aligned = await extract("aligned", "cuts", { timestamps: [3, 10, 17], sharpFrames: false });
const standard = await extract("standard", "cuts", { timestamps: [3, 10, 17] });
const fine = await extract("fine", "fine", { timestamps: [3], sharpFrames: false });
const short = await extract("short", "short", { detectScenes: false, sharpFrames: false });
const still = await extract("still", "still", { timestamps: [4, 12, 20], detectScenes: false });
const cold = { ...calls };
const again = await extract("warm", "still", { timestamps: [5, 13, 21], detectScenes: false }, "still");
const warmRequests = Object.fromEntries(Object.keys(calls).map(k => [k, calls[k] - cold[k]]));
const sections = [];
let cursor;
do {
  const value = await extract("page" + sections.length, "text", { extractFrames: false, transcriptRequest: { cursor } }, "text");
  sections.push(formatExtraction(value));
  cursor = value.transcript_page?.next_cursor;
  assert.ok(sections.length <= 10, "continuation did not terminate");
} while (cursor);
assert.deepEqual(unexpected, []);
const transcript = sections.join("\n");
const delivered = new Set(transcript.match(/cue\d{4}#/g));
const boundary = cuts.flatMap((t, i) => [[t - 0.01, i], [t, i + 1], [t + 0.01, i + 1]]);
const correct = boundary.filter(([t, i]) => nearestSubtitleText(t, cues) === cues[i].text).length;
const stillFrames = [...still.frames.frames, ...again.frames.frames];
const drift = stillFrames.map(f => Math.abs(f.time - f.requested_time));
const peakNodeKiB = process.resourceUsage().maxRSS;
const bytes = await Promise.all(images.map(f => stat(f.path).then(s => s.size)));
function score(value, expected = cuts, captions = cues, rate = fps) {
  const frames = value.frames.frames;
  const actual = frames.map(f => jpegTime(f.path, rate));
  assert.ok(actual.every(t => t < value.metadata.duration));
  const scene = t => captions.findIndex(s => s.start <= t && t < s.end);
  return { ...scoreEvents(actual, expected, rate), actual, seeks: frames.map(f => f.time),
    pairedScenes: expected.filter((t, i) => i < actual.length && scene(actual[i]) === scene(t)).length,
    captionsCorrect: frames.filter((f, i) => f.subtitle_text === captions[scene(actual[i])].text).length };
}
const accuracy = {
  auto: score(auto), autoSharp: score(autoSharp), aligned: score(aligned), standard: score(standard),
  fine: score(fine, [fineCut], fineCues, fineFps),
  short: score(short, [2], [{ start: 0, end: 4, text: "静态画面" }]),
  still: { frames: drift.length, exact: drift.filter(d => d < 1e-6).length,
    meanSeekErrorSec: drift.reduce((a, b) => a + b, 0) / drift.length },
  boundaries: { correct, total: boundary.length },
  long: { covered: markers.filter(id => delivered.has(id)).length, total: markers.length, pages: sections.length,
    correction: transcript.includes("终章更正3299") },
  longFallback: selectKeyframeTimestamps([], 7200, 6, [3, 18, 35, 46, 62, 98, 2100, 6950].map(time => ({ time }))).map(f => f.time),
  subsecond: [0.04, 0.25, 0.5, 0.96].map(duration => {
    const plan = selectKeyframeTimestamps([], duration, 3, [{ time: duration }, { time: 0.99 }]);
    return { duration, times: plan.map(f => f.time), valid: plan.length > 0 && plan.every(f => f.time >= 0 && f.time < duration) };
  }),
  calls, warmRequests, frames: images.length,
};
console.log(JSON.stringify({ accuracy, elapsed, extractionMs: Object.values(elapsed).reduce((a, b) => a + b),
  peakNodeKiB, jpegBytes: bytes.reduce((a, b) => a + b, 0) }));
