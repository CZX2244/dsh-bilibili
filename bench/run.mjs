import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { makeClips } from "./fixtures.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const { values } = parseArgs({ options: {
  runs: { type: "string", default: "3" },
  out: { type: "string" },
  compare: { type: "boolean", default: false },
} });
const count = Number(values.runs);
if (!Number.isInteger(count) || count < 1 || count > 30) throw new Error("--runs must be 1 to 30");
const exec = (cmd, args, options = {}) => execFileSync(cmd, args, {
  cwd: root, windowsHide: true, timeout: 120000, maxBuffer: 16 * 1024 * 1024, ...options,
});
// The default run also works in source archives without Git metadata.
const revisions = [["candidate", null]];
if (values.compare) {
  const baseline = "10aa74c9ffe680e11b6f0705117f112a4ccfb0d8";
  try {
    const quiet = { stdio: ["ignore", "pipe", "pipe"] };
    assert.equal(exec("git", ["rev-parse", "--show-prefix"], quiet).toString().trim(), "");
    exec("git", ["cat-file", "-e", baseline + "^{commit}"], quiet);
  } catch {
    throw new Error("--compare needs a Git checkout containing v0.8.0 (" + baseline + "). Run without --compare to measure this source alone.");
  }
  revisions.unshift(["v0.8.0", baseline]);
}
const ffmpeg = exec("ffmpeg", ["-version"]).toString().split(/\r?\n/)[0];
assert.match(exec("ffmpeg", ["-hide_banner", "-filters"]).toString(), /\bblurdetect\b/, "FFmpeg with blurdetect is required");
async function fingerprint(src) {
  const hash = createHash("sha256");
  const dir = join(src, "lib");
  for (const name of (await readdir(dir)).filter(n => n.endsWith(".js")).sort()) {
    hash.update(name).update((await readFile(join(dir, name), "utf8")).replaceAll("\r\n", "\n"));
  }
  return hash.digest("hex");
}
const midpoint = values => {
  const sorted = [...values].sort((a, b) => a - b);
  return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;
};
const temp = await mkdtemp(join(tmpdir(), "dsh-bili-benchmark-"));
try {
  const sources = {};
  const report = { environment: { node: process.version, ffmpeg, platform: process.platform, arch: process.arch,
    runs: count }, clips: makeClips(temp), results: {} };
  for (const [label, ref] of revisions) {
    const directory = ref ? await mkdtemp(join(temp, label)) : root;
    if (ref) {
      const archive = exec("git", ["archive", "--format=tar", ref, "lib", "package.json"]);
      exec("tar", ["-xf", "-", "-C", directory], { input: archive });
    }
    sources[label] = directory;
    report.results[label] = { revision: ref ?? "working-tree",
      libSha256: await fingerprint(directory), samples: [] };
  }
  for (let round = 0; round < count; round++) {
    for (let j = 0; j < revisions.length; j++) {
      const [label] = revisions[(j + round) % revisions.length];
      const result = report.results[label];
      const data = exec(process.execPath, [join(root, "bench/measure.mjs"), sources[label], temp, join(temp, label + "-" + round)]);
      const { accuracy, ...sample } = JSON.parse(data.toString());
      if (round === 0) result.accuracy = accuracy;
      else assert.deepEqual(accuracy, result.accuracy, label + " results varied between runs");
      result.samples.push(sample);
    }
  }
  for (const [key, directory] of Object.entries(sources)) {
    const result = report.results[key];
    assert.equal(result.libSha256, await fingerprint(directory), "source changed during benchmark");
    result.median = Object.fromEntries(["extractionMs", "peakNodeKiB", "jpegBytes"].map(field =>
      [field, midpoint(result.samples.map(s => s[field]))]));
  }
  const json = JSON.stringify(report, null, 2) + "\n";
  if (values.out) await writeFile(resolve(values.out), json);
  console.log(json);
} finally {
  await rm(temp, { recursive: true, force: true });
}
