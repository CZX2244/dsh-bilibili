import { spawn } from "node:child_process";
import { open } from "node:fs/promises";
import { requestSignal } from "./request.js";

export function runFfmpeg(args, signal) {
  return runMediaCommand("ffmpeg", "ffmpeg", args, "ignore", "ignore", signal);
}

/**
 * Download the direct video stream to a local file with plain HTTP (GET).
 * Bounds: content-length pre-check plus an in-flight byte cap; a caller
 * abort cancels the read. The caller owns and cleans the private scratch file.
 */
export async function downloadStream(session, streamUrl, destPath, maxBytes) {
  let resp;
  try {
    resp = await fetch(streamUrl, {
      headers: session.publicHeaders,
      signal: requestSignal(session.signal, 600000),
    });
  } catch (error) {
    if (session.signal?.aborted) throw error;
    throw new Error("download request failed: " + (error?.message ?? error));
  }
  if (!resp.ok || !resp.body) {
    await resp.body?.cancel().catch(() => {});
    throw new Error("download HTTP " + resp.status);
  }
  const declared = Number(resp.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await resp.body.cancel().catch(() => {});
    throw new Error(
      "video too large (" + Math.round(declared / 1048576) + " MB > " +
      Math.round(maxBytes / 1048576) + " MB cap)",
    );
  }
  let handle;
  const reader = resp.body.getReader();
  let total = 0;
  try {
    handle = await open(destPath, "wx", 0o600);
    while (true) {
      session.signal?.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) throw new Error("video exceeded " + Math.round(maxBytes / 1048576) + " MB cap");
      await handle.writeFile(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    if (session.signal?.aborted) throw error;
    throw new Error("download interrupted: " + (error?.message ?? error));
  } finally {
    reader.releaseLock();
    await handle?.close();
  }
  session.signal?.throwIfAborted();
  if (total === 0) throw new Error("download returned an empty file");
  return total;
}

export function runFfmpegStderrToFile(args, stderrFd, signal) {
  return runMediaCommand("ffmpeg", "ffmpeg", args, "ignore", stderrFd, signal);
}

/** Wait until the child closes its handles so cleanup works on Windows after cancellation. */
function runMediaCommand(bin, label, args, stdoutFd, stderrFd, signal) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ["ignore", stdoutFd, stderrFd], windowsHide: true, signal });
    let spawnError;
    child.on("error", (error) => { spawnError = error; });
    child.on("close", (code) => {
      if (signal?.aborted) reject(signal.reason);
      else if (spawnError?.code === "ENOENT") reject(new Error(label + " binary not found: " + bin));
      else if (spawnError) reject(spawnError);
      else if (code === 0) resolve();
      else reject(new Error(label + " exited with code " + code));
    });
  });
}

export async function runAsrCommand(bin, label, args, output, errors, signal) {
  const stdout = await open(output, "wx");
  try {
    const stderr = await open(errors, "wx");
    try {
      await runMediaCommand(bin, label, args, stdout.fd, stderr.fd, signal);
    } finally {
      await stderr.close();
    }
  } finally {
    await stdout.close();
  }
}
