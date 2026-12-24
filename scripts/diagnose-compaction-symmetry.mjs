/**
 * Step-0 offline probe — compaction-domain vs context-domain byte symmetry.
 *
 * WHY (2026-12-24, cacheRead=0% on a real auto-compaction request): primary
 * requests run `experimental.chat.messages.transform` (src/hooks/messages-
 * transform.ts) and the zhipuai implicit cache caches the TRANSFORMED bytes.
 * The compaction request went out with the RAW database bytes plus one plugin
 * line pushed onto the compaction request's SYSTEM tail (the v2 bridge,
 * src/v2/entry.ts `event.system.push(...)`) — a line the primary requests
 * never carry. The prefix therefore breaks at the system tail (or, if the
 * transform would have rewritten anything, even earlier). This probe measures
 * where the first byte-level divergence lands and how large the re-prefill
 * surface is, BEFORE and AFTER the 0.17.1 candidate fix.
 *
 * Method (measurement-first, same pipeline both domains):
 *   1. Load the raw compaction-capture dump (checkpoint.raw.json — the bytes
 *      the compacting hook saw, i.e. the compaction request's message source).
 *   2. Run the REAL messages.transform handler over a deep clone → the
 *      CONTEXT domain (what primary requests send and what the cache holds).
 *   3. Model the COMPACTION domain twice (builders + bridge in
 *      ./compaction-symmetry-lib.js — the same primitives the unit tests
 *      pin):
 *        pre-fix  : raw messages untouched + the archive index line pushed as
 *                   the last SYSTEM part (the shipped ≤0.17.0 v2 behaviour);
 *        post-fix : the SHIPPED bridgeCompactionMessages() + the archive
 *                   index line as a TAIL MESSAGE in the stream.
 *   4. Serialize every domain request canonically and report first-difference
 *      byte offsets, the re-prefill surface (bytes from the first divergence
 *      to the request end) and its token estimate (src/shared/tokens.js).
 *
 * PRIVACY: the raw dump carries user content. This script NEVER prints
 * message/part text — only offsets, counts, sizes, segment names and sha256
 * digests. Do not loosen that when editing.
 *
 * Stub differences vs the live plugin (documented in the report): the
 * transform runs against a FRESH PluginState — no CCR entries, no tracked
 * edits / fresh-read markers, no pending context_compress request, empty
 * proactive-expansion throttle. In a live session those state faces can add
 * rewrite paths (path 4 stale markers, G9 annotations), so the probe gives a
 * LOWER BOUND on live divergence, not an upper bound.
 *
 * Run:  npx tsx scripts/diagnose-compaction-symmetry.mjs [--raw <path>]
 * (tsx resolves the src/*.ts imports; plain node cannot.)
 */

import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  analyzeMessagesSegment,
  archiveIndexLine,
  buildCompactionDomains,
  compareDomains,
  runBridgeDomain,
  runContextDomain,
  segmentRanges,
  sha256,
} from "./compaction-symmetry-lib.js";

function loadRaw(rawPath) {
  const parsed = JSON.parse(readFileSync(rawPath, "utf8"));
  if (!Array.isArray(parsed.messages)) throw new Error(`${rawPath}: no messages array`);
  return parsed;
}

async function main() {
  const args = process.argv.slice(2);
  const rawIdx = args.indexOf("--raw");
  // Default: the live capture the 2026-12-24 investigation used. Read-only —
  // the probe never writes into the real state directory.
  const rawPath = rawIdx >= 0 ? resolve(args[rawIdx + 1]) : resolve(process.cwd(), "../.deep-memory/checkpoint.raw.json");
  const raw = loadRaw(rawPath);
  const indexLine = archiveIndexLine(join(dirname(rawPath), "checkpoint.md"));

  const roles = {};
  for (const m of raw.messages) {
    const r = m?.info?.role ?? "unknown";
    roles[r] = (roles[r] ?? 0) + 1;
  }
  let partCount = 0;
  for (const m of raw.messages) partCount += Array.isArray(m?.parts) ? m.parts.length : 0;

  console.log("== compaction byte-symmetry probe ==");
  console.log(`raw dump      : ${rawPath}`);
  console.log(`capturedAt    : ${raw.capturedAt}  sessionID: ${raw.sessionID}`);
  console.log(`messages      : ${raw.messages.length} (${Object.entries(roles).map(([r, c]) => `${r}=${c}`).join(", ")}), parts=${partCount}`);

  const project = mkdtempSync(join(tmpdir(), "dm-symmetry-probe-"));
  try {
    const contextMessages = await runContextDomain(raw.messages);
    const seg = analyzeMessagesSegment(raw.messages, contextMessages);
    console.log("\n-- transform pipeline over raw bytes (context domain) --");
    if (seg.firstRewrittenIndex === -1) {
      console.log("transform rewrote NOTHING on this input (all 5 paths idle)");
    } else {
      console.log(`first rewritten message index : ${seg.firstRewrittenIndex} (0-based, of ${raw.messages.length})`);
      console.log(`first diff inside that message: byte ${seg.firstDiffByteOffsetWithin} of its serialization`);
      console.log(`messages touched by transform : ${seg.rewrittenCount}`);
      console.log(`breakage surface (raw→ctx)    : ${seg.breakageBytes} B ≈ ${seg.breakageTokens} token (est.)`);
    }

    const contextDomain = { system: [], tools: null, messages: contextMessages };
    const { preFix } = buildCompactionDomains({ rawMessages: raw.messages, contextMessages, indexLine });

    const before = compareDomains(contextDomain, preFix);
    console.log("\n-- PRE-FIX compaction vs context (shipped ≤0.17.0 behaviour) --");
    console.log(`first difference segment      : ${before.segment}`);
    console.log(`first difference byte offset  : ${before.firstDiffByteOffset} of ${before.contextTotalBytes} (ctx) / ${before.compactionTotalBytes} (comp)`);
    console.log(`system segment digests        : ctx=${sha256(JSON.stringify(contextDomain.system))} comp=${sha256(JSON.stringify(preFix.system))}`);
    console.log(`system segment byte length    : ${segmentRanges(contextDomain).system.length} (ctx) vs ${JSON.stringify(preFix.system).length} (comp)`);
    console.log(`re-prefill surface            : ${before.breakageBytes} B ≈ ${before.breakageTokens} token (est.)`);
    console.log(`verdict (pre-fix)             : 首差异偏移落在 ${before.segment}，破坏面 ≈ ${before.breakageTokens} token`);

    // Post-fix: drive the SHIPPED bridge (the exact function the compacting
    // hook runs) — not a hand model — so byte symmetry is measured, not assumed.
    const bridged = await runBridgeDomain(raw.messages);
    const bridgeSeg = analyzeMessagesSegment(contextMessages, bridged);
    const bridgeEqualTransform = bridgeSeg.firstRewrittenIndex === -1 && bridged.length === contextMessages.length;
    const postFixDomain = {
      system: [],
      tools: null,
      messages: [...bridged, { info: { role: "user" }, parts: [{ type: "text", text: indexLine }] }],
    };
    const after = compareDomains(contextDomain, postFixDomain);
    console.log("\n-- POST-FIX compaction vs context (0.17.1 bridge + stream tail line) --");
    console.log(`bridge output == context bytes: ${bridgeEqualTransform ? "YES (zero diff)" : `NO — first diff at message ${bridgeSeg.firstRewrittenIndex}`}`);
    console.log(`first difference segment      : ${after.segment}${after.segment === "messages" ? " (tail index line only)" : ""}`);
    console.log(`first difference byte offset  : ${after.firstDiffByteOffset} of ${after.contextTotalBytes}`);
    console.log(`re-prefill surface            : ${after.breakageBytes} B ≈ ${after.breakageTokens} token (tail-only NEW bytes)`);
    console.log(`verdict (post-fix)            : 首差异偏移落在 ${after.segment}${after.segment === "messages" ? "（尾部索引行）" : ""}，破坏面 ≈ ${after.breakageTokens} token`);
    console.log(`request digests               : ctx=${after.digestContext} comp=${after.digestCompaction}`);

    console.log("\n-- tools segment --");
    console.log("deep-memory mutates NO per-request tool bytes in either domain: tools are registered once via tool.transform/tool map; neither messages.transform nor compacting receives or returns a tools surface. Segment modelled host-identical (tools=null both sides). reeve-side check: if it rewrites the `subagent` tool description only in the context domain, the compaction request's tools bytes diverge — verify reeve's hook faces cover the compaction path too.");

    const pass = before.segment === "system" && after.segment === "messages" && bridgeEqualTransform;
    console.log(`\nprobe ${pass ? "PASS" : "FAIL"}: pre-fix first-diff in "${before.segment}", post-fix first-diff in "${after.segment}"${after.segment === "messages" ? " (tail index line)" : ""}, bridge==context: ${bridgeEqualTransform}`);
    if (!pass) process.exitCode = 1;
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isDirectRun) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
