import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export const fps = 10;
export const cuts = [3.2, 10.3, 17.4];
export const fineCut = 3.24;
export const fineFps = 25;
const width = 320;
const height = 192;
const stripe = width * (height - 16);
const frameBytes = width * height;

function ffmpeg(args, input) {
  return execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", ...args],
    { input, windowsHide: true, timeout: 60000, maxBuffer: 32 * 1024 * 1024 });
}

// Each bit and its inverse occupy separate 16x16 blocks, robust to JPEG compression.
export function writeClock(pixels, index) {
  if (!Number.isInteger(index) || index < 0 || index >= 1024) throw new RangeError("clock overflow");
  for (let bit = 0; bit < 10; bit++) {
    const value = (index >> bit) & 1 ? 235 : 16;
    for (let p = stripe + bit * 32; p < frameBytes; p += width) {
      pixels.fill(value, p, p + 16);
      pixels.fill(251 - value, p + 16, p + 32);
    }
  }
}

export function readClock(pixels, rate = fps) {
  if (pixels.length !== frameBytes) throw new Error("unexpected picture size");
  let index = 0;
  for (let bit = 0; bit < 10; bit++) {
    const p = stripe + width * 8 + bit * 32 + 8;
    const delta = pixels[p] - pixels[p + 16];
    if (Math.abs(delta) < 100) throw new Error("unreadable frame clock");
    if (delta > 0) index |= 1 << bit;
  }
  return index / rate;
}

export function jpegTime(path, rate = fps) {
  return readClock(ffmpeg(["-i", path, "-frames:v", "1", "-pix_fmt", "gray", "-f", "rawvideo", "-"]), rate);
}

export function makeClips(directory) {
  const png = fileURLToPath(new URL("../assets/screenshots/03-keyframes-vision.png", import.meta.url));
  const slide = ffmpeg(["-i", png, "-vf", "scale=320:192", "-frames:v", "1", "-pix_fmt", "gray", "-f", "rawvideo", "-"]);
  const clips = {};
  for (const [name, duration, rate, changes] of [
    ["cuts", 24, fps, cuts], ["still", 24, fps, []], ["short", 4, fps, []], ["fine", 6, fineFps, [fineCut]],
  ]) {
    const path = join(directory, name + ".mp4");
    const raw = Buffer.alloc(frameBytes * duration * rate);
    for (let n = 0; n < duration * rate; n++) {
      const pixels = raw.subarray(n * frameBytes, (n + 1) * frameBytes);
      if (name === "still") {
        // An unchanging slide is a control for tied sharpness scores, with no clock.
        slide.copy(pixels);
      } else {
        const scene = changes.filter(t => n >= Math.round(t * rate)).length;
        pixels.fill(scene % 2 ? 222 : 28);
        for (let y = 32; y < 144; y += 16) {
          const from = width * y + 32 + scene * 16;
          for (let row = 0; row < 8; row++) pixels.fill(122, from + row * width, from + row * width + 128);
        }
        writeClock(pixels, n);
      }
    }
    ffmpeg(["-f", "rawvideo", "-pix_fmt", "gray", "-s", "320x192", "-r", String(rate), "-i", "-",
      "-c:v", "mpeg4", "-pix_fmt", "yuv420p", "-g", "1", "-q:v", "2", "-threads", "1", path], raw);
    const decoded = ffmpeg(["-i", path, "-pix_fmt", "gray", "-f", "rawvideo", "-"]);
    if (decoded.length !== raw.length) throw new Error("fixture frame count mismatch");
    if (name !== "still") {
      for (let n = 0; n < duration * rate; n++) {
        const frame = decoded.subarray(n * frameBytes, (n + 1) * frameBytes);
        if (readClock(frame, rate) !== n / rate) throw new Error("corrupt clock at frame " + n);
      }
    }
    clips[name] = { duration, rate, changes, sha256: createHash("sha256").update(readFileSync(path)).digest("hex") };
  }
  return clips;
}

// Match distinct events one-to-one. An early frame still shows the previous scene.
export function scoreEvents(actual, expected, rate = fps) {
  const remaining = [...actual].sort((a, b) => a - b);
  let hits = 0;
  for (const t of expected) {
    const i = remaining.findIndex(x => x >= t && x - t <= 1 / rate + 1e-8);
    if (i < 0) continue;
    hits++;
    remaining.splice(i, 1);
  }
  return { hits, expected: expected.length, captured: actual.length };
}
