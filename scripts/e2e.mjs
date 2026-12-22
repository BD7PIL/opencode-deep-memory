#!/usr/bin/env node
/**
 * 0.17 E2E test — the compression surface through plugin hooks (memory layer removed).
 * Run: node scripts/e2e.mjs [--project /tmp/dm-e2e-test]
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const args = process.argv.slice(2);
let customProject = null;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--project" && args[i + 1]) { customProject = args[i + 1]; i++; }
}

const tmpProject = customProject ?? fs.mkdtempSync(path.join(os.tmpdir(), "dm-e2e-"));
const tmpGlobal = fs.mkdtempSync(path.join(os.tmpdir(), "dm-e2e-global-"));

process.env["DEEP_MEMORY_GLOBAL_ROOT"] = tmpGlobal;

let pass = 0, fail = 0;
function check(label, cond, details = "") {
  if (cond) { console.log(`  \u2713 ${label}`); pass++; }
  else { console.error(`  \u2717 ${label} ${details}`); fail++; }
}

function makeClient(toastSpy) {
  return {
    session: {
      create: async () => ({ data: { id: "mock-sub-001" } }),
      promptAsync: async () => undefined,
      messages: async (opts) => {
        if (opts?.query?.limit === 1) {
          return {
            data: [{ info: { role: "assistant" }, parts: [{ type: "text", text: [
              "## Decisions",
              "- [decision] Consolidated decision 1",
              "- [decision] Consolidated decision 2",
              "- [decision] Consolidated decision 3",
              "- [decision] Consolidated decision 4",
              "- [decision] Consolidated decision 5",
              "## Constraints",
              "- [constraint] Consolidated constraint 1",
              "- [constraint] Consolidated constraint 2",
              "- [constraint] Consolidated constraint 3",
              "## Gotchas",
              "- [gotcha] Consolidated gotcha 1",
              "- [gotcha] Consolidated gotcha 2",
              "- [gotcha] Consolidated gotcha 3",
            ].join("\n") }] }],
          };
        }
        const msgs = [];
        for (let i = 0; i < 15; i++) msgs.push({ info: { role: "assistant" }, parts: [{ type: "text", text: `msg${i}` }] });
        return { data: msgs };
      },
    },
    tui: { showToast: toastSpy ?? (async () => undefined) },
    $: { unsafe: () => {} },
    config: { get: async () => ({ data: { model: "anthropic/claude-sonnet-4-5" } }) },
  };
}

function toolCtx(sessionID) {
  return { sessionID: sessionID ?? "e2e-sess", messageID: "msg-1", agent: "general", directory: tmpProject, worktree: tmpProject, abort: new AbortController().signal, metadata: () => {}, ask: async () => {} };
}

async function main() {
  console.log("=== opencode-deep-memory 0.17 E2E test ===");
  console.log(`projectPath: ${tmpProject}`);
  console.log();

  const mod = await import(`file://${path.resolve("dist/index.js")}`);
  const pluginFn = mod.default.server ?? mod.default;

  async function loadHooks(client) {
    delete globalThis["__deepMemoryCachedHooks"];
    return pluginFn({
      directory: tmpProject, project: { path: tmpProject }, worktree: tmpProject,
      serverUrl: new URL("http://localhost:0"), client: client ?? makeClient(), $: { unsafe: () => {} },
    });
  }

  // ─── Layer 1: reasoning preserved (O15/O19 deprecated — D2 ②③) ───
  console.log("--- Layer 1: reasoning preserved ---");
  const h1 = await loadHooks();
  const msgs = [
    { info: { role: "user" }, parts: [{ type: "text", text: "hi" }] },
    { info: { role: "assistant" }, parts: [{ type: "text", text: "hello" }] },
    { info: { role: "user" }, parts: [{ type: "text", text: "setup" }] },
    { info: { role: "assistant" }, parts: [{ type: "thinking", text: "thinking..." }, { type: "text", text: "answer." }] },
  ];
  for (let i = 0; i < 6; i++) msgs.push({ info: { role: "user" }, parts: [{ type: "text", text: `q${i}` }] }, { info: { role: "assistant" }, parts: [{ type: "text", text: `a${i}` }] });
  const out1 = { messages: JSON.parse(JSON.stringify(msgs)) };
  await h1["experimental.chat.messages.transform"]({}, out1);
  const thinkingMsg = out1.messages.find(m => m.parts?.some?.(p => p.type === "thinking"));
  const decisionIntact = Boolean(thinkingMsg && thinkingMsg.parts.some(p => p.type === "text" && p.text === "answer."));
  check("thinking parts preserved in compressible zone (O15/O19 gone)", Boolean(thinkingMsg));
  check("decision text next to thinking parts byte-identical", decisionIntact);
  console.log();

  // ─── Layer 2: path A (summary provided) ──────────────────────────
  console.log("--- Layer 2: path A (summary provided) ---");
  const h2 = await loadHooks();
  const rA = await h2.tool.context_compress.execute({ keep_recent: 5, summary: "Existing path" }, toolCtx("e2e-a"));
  check("returns Compression scheduled", JSON.stringify(rA).includes("Compression scheduled"));
  check("uses existing path", JSON.stringify(rA).includes("captured in your summary"));
  console.log();

  // ─── Layer 2: path B (no summary, subagent spawn + toast) ────────
  console.log("--- Layer 2: path B (subagent spawn + spawn toast) ---");
  const toasts2 = [];
  const h3 = await loadHooks(makeClient(async (t) => { toasts2.push(t); }));
  const rB = await h3.tool.context_compress.execute({ keep_recent: 5 }, toolCtx("e2e-b"));
  check("returns Compression scheduled", JSON.stringify(rB).includes("Compression scheduled"));
  check("spawn toast fired", toasts2.some(t => t?.body?.message?.includes("spawned")), JSON.stringify(toasts2));
  console.log();

  // ─── Layer 2: subagent result applied + applied toast ────────────
  console.log("--- Layer 2: subagent result + applied toast ---");
  const toasts2a = [];
  const h4 = await loadHooks(makeClient(async (t) => { toasts2a.push(t); }));
  await h4.tool.context_compress.execute({ keep_recent: 3 }, toolCtx("e2e-c"));
  const msgs2 = [];
  for (let i = 0; i < 10; i++) msgs2.push({ info: { role: "user" }, parts: [{ type: "text", text: `q${i}` }] }, { info: { role: "assistant" }, parts: [{ type: "text", text: `a${i}` }] });
  const out2 = { messages: JSON.parse(JSON.stringify(msgs2)) };
  await h4["experimental.chat.messages.transform"]({ sessionID: "e2e-c" }, out2);
  const summaryBlock = out2.messages.find(m => m.parts?.some?.(p => p.type === "text" && p.text?.includes("[compressed-block")));
  check("subagent summary injected", summaryBlock !== undefined, `found=${!!summaryBlock}`);
  check("applied toast fired", toasts2a.some(t => t?.body?.message?.includes("context compressed")), `toasts=${toasts2a.length}`);
  console.log();

  // ─── Layer 3 (0.17): capture-time cap through tool.execute.after ─────
  console.log("--- Layer 3: execute.after capture-time cap ---");
  const h5 = await loadHooks();
  const bigOutput = Array.from({ length: 60 }, (_, i) => `noise line ${i}`).join("\n");
  const execBag = { title: "", output: bigOutput, metadata: undefined };
  await h5["tool.execute.after"](
    { tool: "bash", sessionID: "e2e-cap", callID: "call-cap-1", args: { command: "cat big.log" } },
    execBag,
  );
  check("bash output capped with deep_expand marker", execBag.output.includes("deep_expand("));
  check("original dumped to .tool-outputs", fs.existsSync(path.join(tmpProject, ".deep-memory", ".tool-outputs")));
  const cappedOnce = execBag.output;
  // Replay the RAW bytes under the SAME callID so the callID one-shot guard is
  // the only thing that can keep the bag unchanged (the marker guard never
  // fires on raw bytes).
  const replayBag = { title: "", output: bigOutput, metadata: undefined };
  await h5["tool.execute.after"](
    { tool: "bash", sessionID: "e2e-cap", callID: "call-cap-1", args: { command: "cat big.log" } },
    replayBag,
  );
  check("same callID replay of raw bytes is a no-op (callID one-shot guard)", replayBag.output === bigOutput);
  const deterministicBag = { title: "", output: bigOutput, metadata: undefined };
  await h5["tool.execute.after"](
    { tool: "bash", sessionID: "e2e-cap", callID: "call-cap-1b", args: { command: "cat big.log" } },
    deterministicBag,
  );
  check("re-capping raw bytes under a new callID is byte-identical (deterministic)", deterministicBag.output === cappedOnce);
  const readBag = { title: "", output: bigOutput, metadata: undefined };
  await h5["tool.execute.after"](
    { tool: "read", sessionID: "e2e-cap", callID: "call-cap-2", args: { path: "src/a.ts" } },
    readBag,
  );
  // bigOutput is ~829 bytes, well below the 50k summarize cap; this locks the
  // below-cap boundary only. The over-cap read cap is checked next.
  check("read output below the 50k summarize cap stays untouched", readBag.output === bigOutput);
  const hugeRead = "src/a.ts\n" + "r".repeat(60_000);
  const hugeReadBag = { title: "", output: hugeRead, metadata: undefined };
  await h5["tool.execute.after"](
    { tool: "read", sessionID: "e2e-cap", callID: "call-cap-read-big", args: { filePath: "src/a.ts" } },
    hugeReadBag,
  );
  check(
    "read output above the 50k summarize cap IS capped at capture (deep_expand marker)",
    hugeReadBag.output !== hugeRead && hugeReadBag.output.includes("deep_expand("),
    `len=${hugeReadBag.output.length}`,
  );
  console.log();

  // ─── Layer 3 (0.17): compacting writes checkpoint artifacts ────────
  console.log("--- Layer 3: compacting checkpoint capture ---");
  const h6 = await loadHooks(makeClient());
  const compMessages = [];
  compMessages.push({ info: { id: "m0", role: "user", sessionID: "e2e-comp" }, parts: [{ type: "text", text: "Ship the release by Friday and keep the API stable" }] });
  for (let i = 1; i < 6; i++) compMessages.push({ info: { id: `m${i}`, role: "assistant", sessionID: "e2e-comp" }, parts: [{ type: "text", text: `working ${i}` }] });
  const compClient = makeClient();
  compClient.session.messages = async () => ({ data: compMessages });
  const h6b = await loadHooks(compClient);
  const compOut = { context: [], prompt: undefined };
  await h6b["experimental.session.compacting"]({ sessionID: "e2e-comp" }, compOut);
  check("checkpoint.md written by compacting", fs.existsSync(path.join(tmpProject, ".deep-memory", "checkpoint.md")));
  check("checkpoint.raw.json written by compacting", fs.existsSync(path.join(tmpProject, ".deep-memory", "checkpoint.raw.json")));
  check("no truncation line when under cap", !fs.readFileSync(path.join(tmpProject, ".deep-memory", "checkpoint.md"), "utf8").includes("已截断"));
  check("compaction handoff context pushed", compOut.context.some(c => c.includes("Prior conversation archived")));
  console.log();

  // ─── Toast: only subagent operations ────────────────────────────
  console.log("--- Toast: subagent-only policy ---");
  const allToasts = [];
  const h7 = await loadHooks(makeClient(async (t) => { allToasts.push(t); }));
  await h7.tool.context_compress.execute({ keep_recent: 5 }, toolCtx("e2e-toast"));
  check("no compression stat toasts", allToasts.every(t => !t?.body?.message?.includes("stripped")));
  check("no injection stat toasts", allToasts.every(t => !t?.body?.message?.includes("injected")));
  console.log();

  // ─── Summary ────────────────────────────────────────────────────
  console.log("=== Summary ===");
  console.log(`passed: ${pass}`);
  console.log(`failed: ${fail}`);

  if (!customProject) {
    try { fs.rmSync(tmpProject, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(tmpGlobal, { recursive: true, force: true }); } catch {}
  }

  if (fail > 0) { console.error("\nE2E TEST FAILED"); process.exit(1); }
  else { console.log("\n\u2713 E2E TEST PASSED"); process.exit(0); }
}

main().catch((err) => { console.error("E2E test crashed:", err); process.exit(1); });
