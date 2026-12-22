#!/usr/bin/env node
/**
 * CLI smoke test for opencode-deep-memory 0.17 (compression-focused).
 *
 * Verifies the stripped-down surface: no memory layer (no system.transform,
 * no memory_* tools, no MEMORY.md), the compression tools, capture-time caps
 * through tool.execute.after, and no consolidation artifacts.
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const args = process.argv.slice(2);
let customProject = null;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--project" && args[i + 1]) {
    customProject = args[i + 1];
    i++;
  }
}

const tmpProject =
  customProject ?? fs.mkdtempSync(path.join(os.tmpdir(), "dm-smoke-"));
const tmpGlobal = fs.mkdtempSync(path.join(os.tmpdir(), "dm-smoke-global-"));

process.env["DEEP_MEMORY_GLOBAL_ROOT"] = tmpGlobal;

let pass = 0;
let fail = 0;

function check(label, cond, details = "") {
  if (cond) {
    console.log(`  ✓ ${label}`);
    pass++;
  } else {
    console.error(`  ✗ ${label} ${details}`);
    fail++;
  }
}

async function main() {
  console.log("=== opencode-deep-memory 0.17 smoke test ===");
  console.log(`projectPath: ${tmpProject}`);
  console.log();

  const mod = await import(`file://${path.resolve("dist/index.js")}`);
  const isOldFormat = typeof mod.default === "object" && typeof mod.default.server === "function";
  check("dist/index.js loads", isOldFormat || typeof mod.default === "function");
  const pluginFn = mod.default.server ?? mod.default;

  const input = {
    directory: tmpProject,
    project: { path: tmpProject },
    worktree: tmpProject,
    serverUrl: new URL("http://localhost:0"),
    client: { session: { create: async () => ({}), promptAsync: async () => undefined } },
    $: { unsafe: () => {} },
  };

  const hooks = await pluginFn(input);
  check("Plugin factory returns Hooks object", typeof hooks === "object" && hooks !== null);
  check("chat.params registered", typeof hooks["chat.params"] === "function");
  check("tool.execute.after registered", typeof hooks["tool.execute.after"] === "function");
  check("compacting registered", typeof hooks["experimental.session.compacting"] === "function");
  check("messages.transform registered", typeof hooks["experimental.chat.messages.transform"] === "function");
  // The memory layer is gone: the face must not exist at all.
  check("system.transform NOT registered (memory layer removed)", hooks["experimental.chat.system.transform"] === undefined);
  const toolNames = Object.keys(hooks.tool ?? {}).sort();
  check("tool has exactly 3 compression tools", toolNames.length === 3 && toolNames.join(",") === "context_compress,deep_expand,memory_expand", `got ${toolNames.join(",")}`);
  check("no memory_* tool registered", toolNames.every((n) => !n.startsWith("memory_search") && !n.startsWith("memory_store") && !n.startsWith("memory_forget") && !n.startsWith("memory_topic")));

  console.log();
  console.log("--- execute.after: capture-time transient cap ---");
  const bigOutput = Array.from({ length: 60 }, (_, i) => `noise line ${i}`).join("\n");
  const execBag = { title: "", output: bigOutput, metadata: undefined };
  await hooks["tool.execute.after"](
    { tool: "bash", sessionID: "smoke-1", callID: "smoke-call-1", args: { command: "ls" } },
    execBag,
  );
  check("transient bash output capped at capture time", execBag.output.includes("deep_expand("), execBag.output.slice(0, 120));
  check("full original dumped to .tool-outputs", fs.existsSync(path.join(tmpProject, ".deep-memory", ".tool-outputs")) && fs.readdirSync(path.join(tmpProject, ".deep-memory", ".tool-outputs")).length === 1);
  const cappedOnce = execBag.output;
  // Replay the RAW bytes under the SAME callID: isAlreadyCapped cannot catch
  // this (the bytes are uncapped), so only the callID one-shot guard can keep
  // it untouched. Replaying the already-capped bag would return at the marker
  // guard and test nothing about the callID guard.
  const replayBag = { title: "", output: bigOutput, metadata: undefined };
  await hooks["tool.execute.after"](
    { tool: "bash", sessionID: "smoke-1", callID: "smoke-call-1", args: { command: "ls" } },
    replayBag,
  );
  check("same callID replay of raw bytes is a no-op (callID one-shot guard)", replayBag.output === bigOutput, replayBag.output.slice(0, 120));
  // Determinism: raw bytes under a NEW callID cap to the same bytes.
  const deterministicBag = { title: "", output: bigOutput, metadata: undefined };
  await hooks["tool.execute.after"](
    { tool: "bash", sessionID: "smoke-1", callID: "smoke-call-1b", args: { command: "ls" } },
    deterministicBag,
  );
  check("re-capping raw bytes under a new callID is byte-identical (deterministic)", deterministicBag.output === cappedOnce);

  console.log();
  console.log("--- execute.after: summarize class cap boundary ---");
  const readBag = { title: "", output: bigOutput, metadata: undefined };
  await hooks["tool.execute.after"](
    { tool: "read", sessionID: "smoke-1", callID: "smoke-call-2", args: { path: "src/x.ts" } },
    readBag,
  );
  // bigOutput is ~829 bytes — well below DEFAULT_CAPS.read (50,000 code points).
  // Summarize outputs ARE capped once over that cap (see the next check).
  check("read below the 50k summarize cap stays untouched", readBag.output === bigOutput);
  const hugeRead = "src/x.ts\n" + "r".repeat(60_000);
  const hugeReadBag = { title: "", output: hugeRead, metadata: undefined };
  await hooks["tool.execute.after"](
    { tool: "read", sessionID: "smoke-1", callID: "smoke-call-read-big", args: { filePath: "src/x.ts" } },
    hugeReadBag,
  );
  check(
    "read above the 50k summarize cap IS capped at capture (deep_expand marker)",
    hugeReadBag.output !== hugeRead && hugeReadBag.output.includes("deep_expand("),
    `len=${hugeReadBag.output.length}`,
  );

  console.log();
  console.log("--- context_compress tool requests compression ---");
  const compressResult = await hooks.tool.context_compress.execute({ keep_recent: 5, summary: "Test summary of old content" });
  check("context_compress returns confirmation", JSON.stringify(compressResult).includes("Compression scheduled"));

  console.log();
  console.log("--- deep_expand restores CCR content ---");
  const expandResult = await hooks.tool.deep_expand.execute({ hash: "definitely-missing" });
  check("deep_expand reports expiry honestly", JSON.stringify(expandResult).includes("expired or hash not found"));

  console.log();
  console.log("--- storage layout (no memory artifacts) ---");
  check("project memory dir exists", fs.existsSync(path.join(tmpProject, ".deep-memory")));
  check("NO MEMORY.md created", !fs.existsSync(path.join(tmpProject, ".deep-memory", "MEMORY.md")));
  check("NO .pending-consolidation.json created", !fs.existsSync(path.join(tmpProject, ".pending-consolidation.json")));
  check("NO .schedule.json exists", !fs.existsSync(path.join(tmpProject, ".deep-memory", ".schedule.json")));
  check("NO legacy projects/<hash>/ dir", !fs.existsSync(path.join(tmpGlobal, "projects")));

  console.log();
  console.log("=== Summary ===");
  console.log(`passed: ${pass}`);
  console.log(`failed: ${fail}`);

  if (!customProject) {
    try {
      fs.rmSync(tmpProject, { recursive: true, force: true });
      fs.rmSync(tmpGlobal, { recursive: true, force: true });
    } catch { /* best-effort */ }
  }

  if (fail > 0) { console.error("\nSMOKE TEST FAILED"); process.exit(1); }
  else { console.log("\n✓ SMOKE TEST PASSED"); process.exit(0); }
}

main().catch((err) => {
  console.error("Smoke test crashed:", err);
  process.exit(1);
});
