export const REFERER = "https://www.bilibili.com/";
export const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
export const REQUEST_TIMEOUT_MS = 15000;

/** Combine the caller's abort signal with a per-request timeout. */
export function requestSignal(signal, ms) {
  if (signal === undefined || signal === null) return AbortSignal.timeout(ms);
  return AbortSignal.any([signal, AbortSignal.timeout(ms)]);
}

export async function guarded(task, fallback, signal) {
  try { return await task(); } catch (error) {
    signal?.throwIfAborted();
    return fallback(String(error?.message ?? error));
  }
}

export function createSession(sessdata, signal) {
  const publicHeaders = {
    "User-Agent": USER_AGENT,
    Referer: REFERER,
    Accept: "application/json, text/plain, */*",
  };
  const apiHeaders = sessdata ? { ...publicHeaders, Cookie: "SESSDATA=" + sessdata } : publicHeaders;
  return { publicHeaders, apiHeaders, signal };
}
