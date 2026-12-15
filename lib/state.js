import { randomUUID } from "node:crypto";
import { link, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const LEGACY_FILE = fileURLToPath(new URL("../.sessdata.json", import.meta.url));

export function resolveDataDirectory(profileHome) {
  let home = profileHome || process.env.DSH_HOME;
  if (!home?.trim()) home = join(homedir(), ".dsh");
  if (home === "~" || /^~[/\\]/.test(home)) home = join(homedir(), home.slice(2));
  return resolve(home, "dsh-bilibili");
}

// Publish a complete file in one step. Migration must never replace a newer
// login or logout, even when another profile acts while the question is open.
export async function writePrivateJson(path, data, { onlyIfAbsent = false } = {}) {
  await mkdir(dirname(path), { mode: 0o700, recursive: true });
  const temp = path + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temp, JSON.stringify(data), { encoding: "utf8", mode: 0o600, flag: "wx" });
    if (onlyIfAbsent) {
      try { await link(temp, path); } catch (error) {
        if (error?.code === "EEXIST") return false;
        throw error;
      }
    } else {
      await rename(temp, path);
    }
    return true;
  } finally {
    await rm(temp, { force: true }).catch(() => {});
  }
}

export function normalizeCredential(value, uid = "") {
  const sessdata = String(value ?? "").trim().replace(/^SESSDATA=/i, "").trim();
  if (!sessdata || /[^\x21-\x7e]|;/.test(sessdata)) return null;
  const dedeuserid = /^\d{1,20}$/.test(String(uid)) ? String(uid) : "";
  return { sessdata, dedeuserid };
}

export function createLoginStore(directory = resolveDataDirectory(), legacyFile = LEGACY_FILE) {
  const path = join(directory, "login-state.json");
  const read = async () => {
    try {
      const state = JSON.parse(await readFile(path, "utf8"));
      const credential = state.credential === null ? null
        : normalizeCredential(state.credential?.sessdata, state.credential?.dedeuserid);
      if (typeof state.revision !== "string" || !state.revision || (state.credential !== null && !credential)) {
        throw new Error("invalid login state");
      }
      const savedAt = typeof state.saved_at === "string" && Number.isFinite(Date.parse(state.saved_at)) ? state.saved_at : "";
      return { revision: state.revision, credential, saved_at: savedAt };
    } catch (error) {
      if (error?.code === "ENOENT") return null;
      return { revision: "unavailable", credential: null, unavailable: true };
    }
  };

  async function legacyCandidates(configuredCookie) {
    const candidates = [];
    const configured = normalizeCredential(configuredCookie);
    if (configured) candidates.push({ source: "当前 profile 配置", credential: configured });
    try {
      const data = JSON.parse(await readFile(legacyFile, "utf8"));
      const credential = normalizeCredential(data?.sessdata, data?.dedeuserid);
      if (credential && credential.sessdata !== configured?.sessdata) {
        candidates.push({ source: "旧插件的本地登录文件", credential });
      }
    } catch { /* unavailable legacy files are skipped */ }
    return candidates;
  }

  async function write(credential, options) {
    return writePrivateJson(path, {
      revision: randomUUID(), credential, saved_at: new Date().toISOString(),
    }, options);
  }

  return { directory, read, legacyCandidates, write };
}
