import assert from "node:assert/strict";
import test from "node:test";
import { transcriptPage, formatTranscriptWithTimestamps, TRANSCRIPT_CAP } from "../lib/transcript.js";
import { nearestSubtitleText, parseSubtitleBody, parseViewPoints, normalizeRequestedTimestamps } from "../lib/extractor.js";

const segments = Array.from({ length: 1300 }, (_, i) => ({
  start: i * 5, end: i * 5 + 4,
  text: (i === 420 ? "首次报价 RTX 3999" : i === 1299 ? "更正 RTX 3299" : "第" + i + "条") + "示例内容".repeat(12),
}));
const transcript = { source: "subtitle", segments, text: segments.map(s => s.text).join("\n") };

test("完整读取可逐页无损拼合，包含最后一条更正", () => {
  const original = formatTranscriptWithTimestamps(segments, transcript.text);
  let cursor;
  let result = "";
  let pages = 0;
  do {
    const page = transcriptPage(transcript, { cursor });
    assert.equal(page.start, result.length);
    assert.equal(page.total, original.length);
    assert.ok(page.body.length && page.body.length <= TRANSCRIPT_CAP);
    result += page.body;
    assert.equal(page.end, result.length);
    cursor = page.next_cursor;
    pages++;
  } while (cursor);
  assert.ok(pages > 2);
  assert.equal(result, original);
  assert.match(result, /更正 RTX 3299/);
});

test("超长单句不会切开 emoji，过期、跨分 P、跨查询游标不能混拼", () => {
  const text = "a".repeat(TRANSCRIPT_CAP - 1) + "🍎" + "b".repeat(200);
  const first = transcriptPage({ text }, {}, "P1");
  const cursor = first.next_cursor;
  assert.equal(first.body.length, TRANSCRIPT_CAP - 1);
  const next = transcriptPage({ text }, { cursor }, "P1");
  assert.equal(first.body + next.body, text);
  assert.throws(() => transcriptPage({ text }, { cursor: cursor.split(".")[0] + ".2" }, "P1"), /不匹配/);
  assert.match(transcriptPage({ text }, { overview: true }).body, /🍎/);
  assert.throws(() => transcriptPage({ text }, { cursor }, "P2"), /不匹配/);
  assert.throws(() => transcriptPage({ text: text + "更新" }, { cursor }, "P1"), /文稿已变化/);
  assert.throws(() => transcriptPage(transcript, { cursor, query: "报价" }, "P1"), /不匹配/);
});

test("关键词检索返回所有匹配和前后文，保留分隔，速览覆盖首尾", () => {
  const search = transcriptPage(transcript, { query: "rtx" });
  assert.match(search.body, /第418条.*首次报价/s);
  assert.match(search.body, /未展示的上下文.*更正 RTX 3299/s);
  assert.doesNotMatch(search.body, /第500条|字幕空档/);
  assert.equal(transcriptPage(transcript, { query: "不存在" }).body, "");
  const around = transcriptPage(transcript, { at: 2100 });
  assert.match(around.body, /首次报价/);
  assert.doesNotMatch(around.body, /第400条|更正/);
  const summary = transcriptPage(transcript, { overview: true });
  assert.match(summary.body, /第0条.*更正 RTX 3299/s);
  assert.ok(summary.body.length < 6000);
});

test("多处命中支持带原条件继续翻页，查询之间不共享游标", () => {
  const first = transcriptPage(transcript, { query: "示例" });
  assert.ok(first.next_cursor);
  const next = transcriptPage(transcript, { query: "示例", cursor: first.next_cursor });
  assert.equal(next.start, first.end);
  assert.throws(() => transcriptPage(transcript, { cursor: first.next_cursor }), /不匹配/);
});

test("相邻字幕应选中当前画面实际对应的那一句，不把无效时间变成零秒", () => {
  assert.equal(nearestSubtitleText(5.5, segments), segments[1].text);
  assert.equal(nearestSubtitleText(4.8, segments), segments[1].text);
  assert.equal(normalizeRequestedTimestamps([null, false, "  "], 20, 2, []), null);
  for (const from of [null, undefined, "", "  "]) {
    assert.deepEqual(parseViewPoints([{ from, to: 3, content: "缺少时间" }]), []);
    assert.deepEqual(parseSubtitleBody({ body: [{ from, to: 2, content: "错误" }] }).segments, []);
  }
  const cues = [{ start: 20, end: 21, text: "字幕2" }, { start: 0, end: 2, text: "字幕1" }];
  assert.equal(formatTranscriptWithTimestamps(cues, ""), "[0:00] 字幕1\n[0:20 · 字幕空档 18s] 字幕2");
  assert.equal(cues[0].start, 20);
});

test("字幕首尾相接时，切换瞬间的画面采用刚开始的新字幕", () => {
  const a = { start: 0, end: 3.2, text: "旧界面" };
  const b = { start: 3.2, end: 8, text: "新界面" };
  for (const cues of [[a, b], [b, a]]) {
    assert.equal(nearestSubtitleText(3.19, cues), a.text);
    assert.equal(nearestSubtitleText(3.2, cues), b.text);
    assert.equal(nearestSubtitleText(3.21, cues), b.text);
    assert.equal(nearestSubtitleText(10, cues), b.text);
    assert.equal(nearestSubtitleText(10.01, cues), "");
  }
});

test("跨字幕的关键词可检索，缺少时间信息时不编造定位", () => {
  const cues = [{ start: 10, end: 11, text: "建议售" }, { start: 11, end: 14, text: "价已更正" }];
  const hit = transcriptPage({ segments: cues, text: "建议售\n价已更正" }, { query: "售价" });
  assert.match(hit.body, /建议售\n\[0:11\] 价已更正/);
  const untimed = { segments: [{ start: 0, end: 0, text: "只有文稿" }], text: "只有文稿" };
  assert.equal(transcriptPage(untimed, { at: 0 }).body, "");
  assert.equal(transcriptPage(untimed, { overview: true }).body, "只有文稿");
  assert.equal(nearestSubtitleText(1, untimed.segments), "");
});
