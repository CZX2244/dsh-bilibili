import { createHash, randomUUID } from "node:crypto";
import { lstat, readFile, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { writePrivateJson } from "./state.js";

const TTL = 24 * 3600 * 1000;
const recordName = /^(\d+)-[a-f0-9]{64}-[a-f0-9-]{36}(\.vision)?\.json$/;
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const generation = login => login?.unavailable ? null :
  (login?.credential ? "login:" : "anonymous:") + (login?.revision ?? "initial");

export function shortFact(value, limit = 160) {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, limit) : "";
}

// One file per frame. The key includes the login generation (even after logout),
// never a cookie, profile name, or a user-provided file name.
export function frameRecords(store, login, bvid, info, signal, now = Date.now) {
  const directory = join(store.directory, "evidence");
  const key = generation(login);
  const scope = sha(JSON.stringify([key, bvid, info.page, info.cid]));
  const filename = (entry, suffix = "") => join(directory, entry.created + "-" + scope + "-" + entry.id + suffix + ".json");

  async function check(entry) {
    signal?.throwIfAborted();
    if (!key || generation(await store.read()) !== key) throw new Error("登录状态不可用或已改变，无法使用旧核查记录");
    const age = entry && now() - entry.created;
    if (entry && (!Number.isFinite(age) || age < 0 || age >= TTL)) throw new Error("核查记录已过期");
    signal?.throwIfAborted();
  }

  async function names() {
    await check();
    const dir = await lstat(directory).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!dir) return [];
    if (!dir.isDirectory()) throw new Error("核查目录不可用");
    const files = [];
    for (const item of await readdir(directory, { withFileTypes: true })) {
      const match = recordName.exec(item.name);
      if (!item.isFile() || !match) continue;
      const age = now() - Number(match[1]);
      if (age >= TTL) {
        await unlink(join(directory, item.name)).catch(() => {});
      } else if (!match[2] && age >= 0 && item.name.startsWith(match[1] + "-" + scope + "-")) {
        files.push(item.name);
      }
    }
    return files.sort().reverse();
  }

  async function list() {
    const result = [];
    for (const name of await names()) {
      signal?.throwIfAborted();
      const path = join(directory, name);
      const item = await readFile(path, "utf8").then(JSON.parse).catch(() => null);
      if (!item || typeof item.id !== "string" || !Number.isSafeInteger(item.created) || filename(item) !== path ||
          !Number.isFinite(item.time) || !Number.isFinite(item.requested_time)) continue;
      if (!item.assisted) item.assisted = await lstat(filename(item, ".vision")).then(f => f.isFile(), () => false);
      if (now() - item.created < TTL) result.push(item);
    }
    await check();
    return result;
  }

  async function save(entry) {
    await check(entry);
    await writePrivateJson(filename(entry), entry);
    await check(entry);
  }

  // A slow visual service must never overwrite a verdict from another profile.
  async function markAssisted(entry) {
    await check(entry);
    await writePrivateJson(filename(entry, ".vision"), { assisted: true }, { onlyIfAbsent: true });
    await check(entry);
  }

  async function add(frames) {
    await names();
    const batch = randomUUID();
    for (const frame of frames) {
      const created = now();
      const digest = frame.has_image ? sha(await readFile(frame.path, { signal })) : null;
      const entry = {
        id: randomUUID(), batch, created, time: frame.time, requested_time: frame.requested_time ?? frame.time,
        goal: shortFact(frame.goal), method: frame.reason, path: frame.path, digest,
        parent_id: frame.parent_id ?? null, assisted: Boolean(frame.description),
        status: digest ? "pending" : "unverified",
        fact: digest ? "" : "未获得可用的新画面",
      };
      await save(entry);
      frame.evidence_id = entry.id;
    }
  }

  async function image(entry) {
    await check(entry);
    if (!entry.digest || !entry.path || !(await lstat(entry.path))?.isFile()) throw new Error("原图不可用");
    const bytes = await readFile(entry.path, { signal });
    if (sha(bytes) !== entry.digest) throw new Error("原图已变更");
    await check(entry);
    return bytes;
  }

  async function summary(entry) {
    const { path, digest, created, ...publicFields } = entry;
    const available = digest && await image(entry).then(() => true, () => false);
    await check(entry);
    return { ...publicFields, created_at: new Date(created).toISOString(), expires_at: new Date(created + TTL).toISOString(),
      image_available: Boolean(available), ...(available ? { path } : {}) };
  }

  return { add, list, save, markAssisted, image, summary, check };
}
