import assert from "node:assert/strict";
import test from "node:test";
import { pickSharpestTime, selectKeyframeTimestamps } from "../lib/keyframes.js";
import { fps, fineFps, writeClock, readClock, scoreEvents } from "../bench/fixtures.mjs";

test("评测时钟能区分逐帧编号，缺失和损坏必须报错", () => {
  const pixels = Buffer.alloc(320 * 192);
  assert.throws(() => readClock(pixels), /unreadable/);
  for (const index of [0, 1, 32, 103, 174, 239, 1023]) {
    writeClock(pixels, index);
    assert.equal(readClock(pixels), index / fps);
  }
  assert.throws(() => writeClock(pixels, 1024), /overflow/);
  assert.throws(() => readClock(pixels.subarray(1)), /size/);
});

test("切换前一帧不算命中，重复帧和相邻目标不能重复计分", () => {
  assert.deepEqual(scoreEvents([2.9, 5, 5, 6.1], [3, 5, 6]), { hits: 2, captured: 4, expected: 3 });
  assert.equal(scoreEvents([3.1], [3, 3.1]).hits, 1);
  assert.equal(scoreEvents([], [2]).hits, 0);
  assert.equal(scoreEvents([4.2], [4]).hits, 0);
  assert.equal(scoreEvents([3.2], [3.24], fineFps).hits, 0);
  assert.equal(scoreEvents([3.28], [3.24], fineFps).hits, 1);
  assert.equal(scoreEvents([3.32], [3.24], fineFps).hits, 0);
});

test("清晰度相同取最近位置，明确场景切换才禁止退回上一幕", () => {
  const previous = { time: 3.2, blur: 1 };
  const same = [{ time: 4, blur: 2 }, { time: 3.24, blur: 2 }, { time: 3.6, blur: 2 }];
  const all = [previous, ...same];
  assert.equal(pickSharpestTime(all, 3.24), 3.2);
  assert.equal(pickSharpestTime(all, 3.24, true), 3.24);
  assert.equal(pickSharpestTime(same, 3.65), 3.6);
  assert.equal(pickSharpestTime([previous], 3.24, true), null);
  assert.equal(pickSharpestTime([{ time: 1, blur: NaN }], 1), null);
  assert.equal(pickSharpestTime([], 1), null);
});

test("短于一秒的片段不允许使用片尾或越界的场景候选", () => {
  for (const duration of [0.04, 0.25, 0.5, 0.96]) {
    const out = selectKeyframeTimestamps([], duration, 3, [{ time: duration }, { time: 0.99 }]);
    assert.deepEqual(out.map(f => f.time), [duration / 2]);
  }
});
