/** Sample the densest time windows and keep the result in playback order. */
export function pickDanmakuPeaks(samples, windowSec = 60, topWindows = 4, cap = 30) {
  if (!Array.isArray(samples) || windowSec <= 0 || topWindows < 1 || cap < 1) return [];
  const windows = new Map();
  for (const sample of samples) {
    if (!Number.isFinite(sample?.time) || sample.time < 0) continue;
    const index = Math.floor(sample.time / windowSec);
    if (!windows.has(index)) windows.set(index, []);
    windows.get(index).push(sample);
  }
  const peaks = [...windows.entries()]
    .sort(([a, first], [b, second]) => second.length - first.length || a - b)
    .slice(0, topWindows)
    .map(([, entries]) => entries);
  const picked = [];
  for (let index = 0; picked.length < cap; index++) {
    const before = picked.length;
    for (const window of peaks) {
      if (window[index]) picked.push(window[index]);
      if (picked.length >= cap) break;
    }
    if (picked.length === before) break;
  }
  return picked.sort((a, b) => a.time - b.time);
}
