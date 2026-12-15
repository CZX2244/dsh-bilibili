import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rename, readdir, readFile, lstat, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { writePrivateJson } from "./state.js";

const TRANSCRIPT_CACHE_TTL_MS = 24 * 3600 * 1000;
const inFlight = new Map();

function validTranscript(value, kind) {
  const { text, source, segments, total_segments, chapters } = value ?? {};
  if (!Array.isArray(segments) || !segments.length || segments.length !== total_segments) return false;
  const timed = (start, end) => Number.isFinite(start) && start >= 0 && Number.isFinite(end) && end >= start;
  if (!segments.every(s => s && timed(s.start, s.end) && typeof s.text === "string" && s.text.trim())) return false;
  if (text !== segments.map(s => s.text).join("\n")) return false;
  if (kind === "asr") return ["whisper-local", "sherpa-onnx", "bcut-asr"].includes(source);
  return source === "subtitle" && Array.isArray(chapters) &&
    chapters.every(c => c && timed(c.start, c.end) && typeof c.title === "string");
}

async function readTranscript(path, kind) {
  try {
    const info = await lstat(path);
    // Filesystem timestamps can have sub-millisecond precision.
    const age = Date.now() - Math.floor(info.mtimeMs);
    if (!info.isFile() || age < 0 || age >= TRANSCRIPT_CACHE_TTL_MS) return null;
    const value = JSON.parse(await readFile(path, "utf8"));
    return validTranscript(value, kind) ? value : null;
  } catch {
    return null;
  }
}

// Coalesce concurrent misses within this process. Cancelling a waiter must
// not stop the owner's download, or leave the waiter blocked on a long ASR job.
async function waitForOwner(promise, signal) {
  if (!signal) return promise;
  let abort;
  const cancelled = new Promise((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([promise, cancelled]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export async function cachedTranscript(path, kind, signal, load) {
  signal?.throwIfAborted();
  const pending = inFlight.get(path);
  if (pending) {
    try {
      return structuredClone(await waitForOwner(pending.promise, signal));
    } catch (error) {
      signal?.throwIfAborted();
      if (!pending.signal?.aborted) throw error;
      return cachedTranscript(path, kind, signal, load);
    }
  }
  const promise = (async () => {
    const cached = await readTranscript(path, kind);
    signal?.throwIfAborted();
    if (cached) return cached;
    const value = await load();
    signal?.throwIfAborted();
    if (validTranscript(value, kind)) {
      await writePrivateJson(path, value).catch(() => {}); // read-only cache is non-fatal
    }
    signal?.throwIfAborted();
    return value;
  })();
  inFlight.set(path, { promise, signal });
  try {
    return await promise;
  } finally {
    inFlight.delete(path);
  }
}

// Only prune our known transcript filenames under the current BV/CID.
// Do not follow user symlinks or touch frames, login files or retained videos.
export async function pruneTranscripts(contentDir) {
  const root = join(contentDir, "cache");
  if (!(await lstat(root).catch(() => null))?.isDirectory()) return;
  const list = dir => readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const scope of await list(root)) {
    if (!scope.isDirectory() || !/^(anonymous|[a-f0-9]{64})$/.test(scope.name)) continue;
    const dir = join(root, scope.name);
    for (const entry of await list(dir)) {
      if (!entry.isFile() || !/^(subtitle|transcript-[a-f0-9]{64})\.json$/.test(entry.name)) continue;
      const path = join(dir, entry.name);
      const info = await lstat(path).catch(() => null);
      if (info && Date.now() - Math.floor(info.mtimeMs) >= TRANSCRIPT_CACHE_TTL_MS && !inFlight.has(path)) {
        await unlink(path).catch(() => {});
      }
    }
  }
}

export function contentPaths({ framesDir, bvid, info, sessdata, cacheScope }) {
  const baseDir = resolve(String(framesDir ?? "").trim() || join(tmpdir(), "dsh-bilibili"));
  const contentDir = join(baseDir, bvid, String(info.cid));
  const scopeKey = sessdata ? createHash("sha256").update(String(cacheScope ?? sessdata)).digest("hex") : "anonymous";
  const cacheDir = join(contentDir, "cache", scopeKey);
  return { contentDir, cacheDir };
}

export async function makeWorkDirectory(parent, prefix) {
  await mkdir(parent, { mode: 0o700, recursive: true });
  return mkdtemp(join(parent, prefix));
}

export async function publishCacheFile(temp, path) {
  try {
    await mkdir(dirname(path), { mode: 0o700, recursive: true });
    await rename(temp, path);
  } catch { /* a usable extraction need not fail if the cache cannot be written */ }
}
