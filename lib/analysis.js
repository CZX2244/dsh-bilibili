import { randomUUID } from "node:crypto";
import { resolve } from "node:path";

function imageKey(file) {
  const path = resolve(file);
  return process.platform === "win32" ? path.toLowerCase() : path;
}

// Scope progress to the live turn. A shared subtitle cache says nothing about
// which pages have actually been delivered to this agent.
export function trackAnalysis(ctx) {
  const turns = new WeakMap();
  const current = exec => turns.get(exec.agent?.session);

  ctx.on("session/event", (session, { type, data }) => {
    if (type === "turn/start") {
      turns.set(session, { turn: data.turn, denied: new Set() });
      return;
    }
    const state = turns.get(session);
    if (!state || (data?.turn != null && data.turn !== state.turn)) return;
    if (type === "turn/end") turns.delete(session);
    if (type === "user/message" && state.progress && data.id !== state.reminder) state.superseded = true;
    if (type === "step/start") state.finish = null;
    // DSH 0.1 publishes chunks separately, 0.2 stores them on the message.
    if (type === "assistant/chunk" && data.chunk?.type === "finish") state.finish = data.chunk.reason?.kind;
    if (type === "assistant/message") {
      if (data.stream) state.finish = data.stream.findLast(item => item.chunk?.type === "finish")?.chunk.reason?.kind;
      if (data.interrupted || data.message?.content?.some(item => item.type === "tool-call")) state.finish = null;
    }
  });
  ctx.on("session/disposed", session => { turns.delete(session); });

  ctx.on("tools/result", (exec, result) => {
    const state = current(exec);
    if (!state) return;
    const args = exec.arguments ?? {};
    if (exec.name === "read_image" && result.isError && typeof args.file_path === "string") {
      const error = [result.error?.message, result.error?.info?.code, ...result.content.map(block => block.text)].join(" ");
      if (/reject|denied|forbidden|permission|not allowed|cancel|EACCES|EPERM|拒绝|取消/i.test(error)) {
        state.denied.add(imageKey(args.file_path));
      }
    }
    if (exec.name !== "bilibili_extract" || exec.parent) return;
    const value = result.value;
    const page = value?.transcript_page;
    const prev = state.progress;
    const continuing = Boolean(args.transcript_cursor && args.transcript_cursor === prev?.cursor);
    if (result.isError || !value?.success || exec.signal?.aborted) {
      if (continuing || args.full_notes) state.failed = true;
      return;
    }
    if (prev && value.metadata?.url !== prev.url) state.ambiguous = true;
    if (!value.coverage || !page || page.mode !== "full") return;
    // Ignore wrappers that suppressed or truncated the model-facing page.
    if (!result.content?.some(block => block.type === "text" && block.text.includes(page.body))) {
      state.failed = true;
      return;
    }
    if (page.start && (!continuing || prev.end !== page.start)) return;
    if (prev && !page.start && prev.first === page.next_cursor) return; // repeated first page
    state.failed = false;
    state.progress = {
      url: value.metadata.url, end: page.end, total: page.total,
      first: page.start ? prev.first : page.next_cursor, cursor: page.next_cursor,
    };
  });

  ctx.on("agent/turn-stopping", ({ agent, turn, signal }) => {
    const state = turns.get(agent.session);
    const progress = state?.progress;
    if (!progress?.cursor || state.turn !== turn || state.finish !== "stop" || state.reminder ||
        state.failed || state.superseded || state.ambiguous || signal?.aborted ||
        agent.inbox?.nextStep?.length || agent.inbox?.nextTurn?.length || !agent.steer) return;
    const id = randomUUID();
    state.reminder = id;
    // Do not put untrusted video text or an input URL into a steering message.
    const text = "【B 站全片笔记续读提醒】已返回文稿 1–" + progress.end + " / " + progress.total +
      "，请调用 bilibili_extract，url=" + progress.url + "，full_notes=true，transcript_cursor=" +
      progress.cursor + "。继续读到末尾，核对更正并更新初稿。若无法续读，标明未覆盖范围。";
    agent.steer({ id, role: "user", source: { kind: "dsh-bilibili" }, content: [{ type: "text", text }] });
  });

  function annotate(args, exec, value) {
    const previous = current(exec)?.progress;
    const continuation = args.transcript_cursor && previous?.cursor === args.transcript_cursor;
    if ((!args.full_notes && !continuation) || args.timestamps?.length || args.transcript_query ||
        args.transcript_at != null || args.transcript_overview) return;
    const page = value.transcript_page;
    if (!value.success || !page) {
      value.coverage = continuation
        ? "仅覆盖文稿 1–" + previous.end + "，未覆盖 " + (previous.end + 1) + "–" + previous.total + "。请交付部分笔记。"
        : "未获取完整文稿，须注明未覆盖范围。";
      return;
    }
    const start = continuation && previous.end === page.start ? 0 : page.start;
    const gaps = [];
    if (start) gaps.push("1–" + start);
    if (page.end < page.total) gaps.push((page.end + 1) + "–" + page.total);
    value.coverage = "本次全片任务已返回文稿 " + (start + 1) + "–" + page.end + " / " + page.total +
      (gaps.length ? "，未覆盖 " + gaps.join("、") + "。请继续读取；中断时标为部分笔记。" : "，文稿已完整返回，请核对后文更正。");
  }

  return {
    annotate,
    denied: (exec, path) => Boolean(path && current(exec)?.denied.has(imageKey(path))),
    claimRecheck(exec) {
      const state = current(exec);
      if (!state || state.rechecked || exec.signal?.aborted) return false;
      state.rechecked = true;
      return true;
    },
  };
}
