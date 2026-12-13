import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { createScope } from "@deepseek-ai/dsh-scope";
import SystemPrompt, { renderPrompt } from "@deepseek-ai/dsh-system-prompt";
import Tools from "@deepseek-ai/dsh-tools";
import * as bilibili from "../lib/index.js";

test("Bilibili guidance follows each agent's current extract capability", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-bilibili-test-"));
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 200 }));
  const template = "{{literal_custom_summary}}";
  const summaryTemplate = join(dir, "summary.md");
  await writeFile(summaryTemplate, template);

  const ctx = new Context();
  t.after(async () => {
    await ctx.fiber.dispose();
    await rm(dir, { recursive: true, force: true });
  });
  ctx.provide("profileContext", { home: dir });
  await ctx.plugin(SystemPrompt, {});
  await ctx.plugin(Tools, {});
  if (typeof ctx.tools.setExecutor === "function") {
    const NativeExecutor = await import("@deepseek-ai/dsh-tool-executor-native");
    await ctx.plugin(NativeExecutor, {});
  }
  await ctx.plugin(bilibili, { summaryTemplate, framesDir: dir });

  const parent = { id: "main" };
  const child = { id: "child" };
  let parentScope, childScope;
  await ctx.plugin({
    inject: ["tools", "systemPrompt"],
    apply(inner) {
      parentScope = createScope(inner, parent);
      childScope = createScope(inner, child);
    },
  });

  async function expectGuidance(agent, visible) {
    const assembly = await ctx.systemPrompt.assemble({ scope: agent, agent });
    assert.equal(assembly.tools.some(tool => tool.name === "bilibili_extract"), visible, agent.id + " tool visibility");
    const prompt = renderPrompt(assembly);
    assert.equal(prompt.includes("Use the bilibili_extract tool"), visible, agent.id + " guidance");
    assert.equal(prompt.includes("transcript_cursor"), visible, agent.id + " pagination guidance");
    assert.equal(prompt.includes("transcript_query"), visible, agent.id + " keyword guidance");
    assert.equal(prompt.includes("include_danmaku"), visible, agent.id + " optional danmaku guidance");
    assert.equal(prompt.includes(template), visible, agent.id + " literal template");
  }

  // Child composition can narrow inherited tools before its first assembly.
  const resetChild = childScope.ctx.tools.restrict({ allow: [] });
  await expectGuidance(parent, true);
  await expectGuidance(child, false);

  // Having another Bilibili tool does not grant extraction guidance.
  resetChild();
  const resetLoginOnly = childScope.ctx.tools.restrict({ allow: ["bilibili_login"] });
  await expectGuidance(child, false);
  resetLoginOnly();

  const resetExtractOnly = childScope.ctx.tools.restrict({ allow: ["bilibili_extract"] });
  await expectGuidance(child, true);
  const extractOnlyPrompt = renderPrompt(await ctx.systemPrompt.assemble({ scope: child, agent: child }));
  assert.doesNotMatch(extractOnlyPrompt, /bilibili_login|bilibili_doctor/);
  resetExtractOnly();
  childScope.ctx.tools.restrict({ allow: [] });

  // On-demand policy can change on the same live agent between model steps.
  const unfold = parentScope.ctx.tools.restrict({ deny: ["bilibili_extract"] });
  await expectGuidance(parent, false);
  unfold();
  await expectGuidance(parent, true);
  await expectGuidance(child, false);
});

test("四套内置模板与默认回退在实际 DSH 提示词中生效", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "dsh-bili-templates-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  t.mock.method(globalThis, "fetch", async () => Response.json({ code: 0, data: {} }));
  for (const name of ["", "brief", "timeline", "content", "missing"]) {
    const file = n => fileURLToPath(new URL("../templates/" + n + ".md", import.meta.url));
    const expected = await readFile(file(!name || name === "missing" ? "summary" : name), "utf8");
    const ctx = new Context();
    try {
      ctx.provide("profileContext", { home });
      await ctx.plugin(SystemPrompt, {});
      await ctx.plugin(Tools, {});
      if (typeof ctx.tools.setExecutor === "function") {
        await ctx.plugin(await import("@deepseek-ai/dsh-tool-executor-native"), {});
      }
      await ctx.plugin(bilibili, { summaryTemplate: name ? file(name) : "", framesDir: home });
      const agent = { id: "template-test" };
      const rendered = renderPrompt(await ctx.systemPrompt.assemble({ scope: agent, agent }));
      assert.ok(rendered.includes(expected.trim()), "loaded template: " + name);
    } finally {
      await ctx.fiber.dispose();
    }
  }
});
