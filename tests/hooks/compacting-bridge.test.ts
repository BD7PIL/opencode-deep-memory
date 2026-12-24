/**
 * Tests for the 0.17.1 compaction byte-symmetry bridge.
 *
 * Two layers, mirroring the probe (scripts/diagnose-compaction-symmetry.mjs):
 *
 *  (a) the symmetry core (scripts/compaction-symmetry-lib.ts) driven by a
 *      SYNTHETIC fixture — the real checkpoint.raw.json dump carries user
 *      content and must never enter the repository, so the same measurements
 *      are pinned here on constructed data;
 *  (b) the compacting hook's output contract when a message surface exists:
 *      the archive-index line rides the MESSAGE STREAM tail (never
 *      output.context — that was the system/prompt-tail push that broke the
 *      provider cache prefix), output.prompt stays unset, and the bridged
 *      prefix is byte-identical to what the context-domain transform produces.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createPluginState } from "../../src/hooks/shared-state.js";
import { createCompactingHandler, bridgeCompactionMessages } from "../../src/hooks/compacting.js";
import { mockHostClient } from "../helpers/mock-host.js";
import {
  analyzeMessagesSegment,
  archiveIndexLine,
  buildCompactionDomains,
  classifyOffset,
  compareDomains,
  firstDiffOffset,
  runBridgeDomain,
  runContextDomain,
  segmentRanges,
  serializeMessages,
  serializeRequest,
  type SymmetryMessage,
} from "../../scripts/compaction-symmetry-lib.js";

function tmpProject(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "dm-symmetry-test-"));
}

const OUTPUT_LINE = "identical output line\n";

/**
 * Synthetic conversation whose transform DOES rewrite history: twelve
 * identical bash tool calls (same input signature + output hash) — the deep
 * pipeline dedup-marks every older copy; the tool-only assistants also take
 * the pairing pin ("(tool call)"). All data constructed here — no capture
 * content.
 */
function duplicateToolFixture(sessionID = "s-sym"): SymmetryMessage[] {
  const messages: SymmetryMessage[] = [
    { info: { id: "m0", role: "user", sessionID }, parts: [{ type: "text", text: "run the survey" }] },
    { info: { id: "m1", role: "assistant", sessionID }, parts: [{ type: "text", text: "Starting." }] },
  ];
  for (let i = 2; i < 14; i++) {
    messages.push({
      info: { id: `m${i}`, role: "assistant", sessionID },
      parts: [
        {
          type: "tool",
          tool: "bash",
          callID: `c${i}`,
          state: { status: "completed", input: { command: "same-cmd" }, output: OUTPUT_LINE.repeat(40) },
        },
      ],
    });
  }
  return messages;
}

describe("symmetry core primitives", () => {
  it("firstDiffOffset finds the first divergent byte and reports -1 on equality", () => {
    expect(firstDiffOffset("abc", "abc")).toBe(-1);
    expect(firstDiffOffset("abc", "abd")).toBe(2);
    expect(firstDiffOffset("abc", "abcx")).toBe(3); // length divergence
    expect(firstDiffOffset("", "x")).toBe(0);
  });

  it("classifyOffset maps offsets into the system/tools/messages ranges", () => {
    const request = { system: ["sys"], tools: null, messages: [{ info: { role: "user" }, parts: [] }] };
    const ranges = segmentRanges(request);
    expect(classifyOffset(ranges, ranges.system.start)).toBe("system");
    expect(classifyOffset(ranges, ranges.tools.start)).toBe("tools");
    expect(classifyOffset(ranges, ranges.messages.start)).toBe("messages");
    // An offset past every range (tail growth) classifies as messages.
    expect(classifyOffset(ranges, ranges.messages.start + ranges.messages.length + 5)).toBe("messages");
  });

  it("serializeRequest emits the canonical segment skeleton", () => {
    const s = serializeRequest({ system: ["a"], tools: null, messages: [] });
    expect(s.startsWith('{"system":')).toBe(true);
    expect(s.includes(',"tools":')).toBe(true);
    expect(s.includes(',"messages":')).toBe(true);
  });

  it("analyzeMessagesSegment locates the first rewritten message and its in-message offset", async () => {
    const raw = duplicateToolFixture();
    const transformed = await runContextDomain(raw);
    const seg = analyzeMessagesSegment(raw, transformed);
    // The pairing pin touches the first tool-only assistant (index 2); the
    // dedup pass marks the older duplicates after it.
    expect(seg.firstRewrittenIndex).toBe(2);
    expect(seg.firstDiffByteOffsetWithin).toBeGreaterThan(0);
    expect(seg.rewrittenCount).toBeGreaterThanOrEqual(2);
    expect(seg.breakageBytes).toBeGreaterThan(0);
    expect(seg.breakageTokens).toBeGreaterThan(0);
  });

  it("analyzeMessagesSegment reports no divergence for untouched input", async () => {
    const raw: SymmetryMessage[] = [
      { info: { id: "m0", role: "user", sessionID: "s" }, parts: [{ type: "text", text: "tiny" }] },
    ];
    const transformed = await runContextDomain(raw);
    const seg = analyzeMessagesSegment(raw, transformed);
    expect(seg.firstRewrittenIndex).toBe(-1);
    expect(seg.breakageTokens).toBe(0);
  });
});

describe("compaction domain symmetry (synthetic fixture)", () => {
  it("pre-fix first difference lands in the system segment with a large re-prefill", async () => {
    const raw = duplicateToolFixture();
    const contextMessages = await runContextDomain(raw);
    const contextDomain = { system: [], tools: null, messages: contextMessages };
    const { preFix } = buildCompactionDomains({
      rawMessages: raw,
      contextMessages,
      indexLine: archiveIndexLine("/proj/.deep-memory/checkpoint.md"),
    });
    const before = compareDomains(contextDomain as never, preFix as never);
    // The shipped ≤0.17.0 v2 bridge pushed the index line onto event.system:
    // the first divergence is the system tail, and everything after it —
    // effectively the whole request — re-prefills.
    expect(before.segment).toBe("system");
    expect(before.breakageTokens).toBeGreaterThan(100);
  });

  it("post-fix the bridge output equals the context bytes and only the tail index line diverges", async () => {
    const raw = duplicateToolFixture();
    const contextMessages = await runContextDomain(raw);
    const bridged = await runBridgeDomain(raw);
    // Byte symmetry by construction: the shipped bridge must reproduce the
    // context domain's serialized bytes exactly.
    expect(serializeMessages(bridged)).toEqual(serializeMessages(contextMessages));

    const contextDomain = { system: [], tools: null, messages: contextMessages };
    const indexLine = archiveIndexLine("/proj/.deep-memory/checkpoint.md");
    const { postFix } = buildCompactionDomains({ rawMessages: raw, contextMessages, indexLine });
    const after = compareDomains(contextDomain as never, postFix as never);
    // Only the appended tail message diverges — new bytes, no prefix re-fill.
    expect(after.segment).toBe("messages");
    expect(after.firstDiffByteOffset).toBeGreaterThanOrEqual(segmentRanges(contextDomain as never).messages.start);
    expect(after.breakageTokens).toBeLessThan(50); // the index line only
    expect(after.breakageTokens).toBeGreaterThan(0);

    // And the tail message really is the archive-index line.
    const tail = postFix.messages[postFix.messages.length - 1] as { parts: Array<{ text?: string }> };
    expect(tail.parts[0]?.text).toContain("Prior conversation archived to");
  });

  it("bridgeCompactionMessages mutates the given array in place (no return value needed)", async () => {
    const raw = duplicateToolFixture();
    const messages = structuredClone(raw) as SymmetryMessage[];
    await bridgeCompactionMessages({ messages, state: createPluginState(), client: {}, projectPath: tmpProject() });
    const seg = analyzeMessagesSegment(raw, messages);
    expect(seg.firstRewrittenIndex).toBe(2);
  });
});

describe("createCompactingHandler with a message surface (0.17.1 contract)", () => {
  let projectPath: string;

  beforeEach(() => {
    projectPath = tmpProject();
  });

  afterEach(() => {
    fs.rmSync(projectPath, { recursive: true, force: true });
  });

  it("appends the archive-index line to the message stream and leaves output.context untouched", async () => {
    const fixture = duplicateToolFixture("s1");
    const client = mockHostClient({ messages: structuredClone(fixture) as never });
    const handler = createCompactingHandler({ client: client as never, projectPath, state: createPluginState() });

    const output = {
      context: [] as string[],
      prompt: undefined as string | undefined,
      messages: structuredClone(fixture) as SymmetryMessage[],
    };
    await handler({ sessionID: "s1" }, output as never);

    // SDK contract preserved: prompt never set (checkpoint-only downgrade)…
    expect(output.prompt).toBeUndefined();
    // …and the index line does NOT ride the system/prompt context any more.
    expect(output.context).toHaveLength(0);

    // The line is the LAST message of the stream, appended AFTER the bridge.
    const msgs = output.messages as SymmetryMessage[];
    expect(msgs).toHaveLength(fixture.length + 1);
    const tail = msgs[msgs.length - 1] as { info: { role: string }; parts: Array<{ type: string; text: string }> };
    expect(tail.info.role).toBe("user");
    expect(tail.parts[0]?.type).toBe("text");
    expect(tail.parts[0]?.text).toContain("Prior conversation archived to");
    expect(tail.parts[0]?.text).toMatch(/checkpoint\.md$/);

    // checkpoint.md written — the handoff function is intact.
    expect(fs.existsSync(path.join(projectPath, ".deep-memory", "checkpoint.md"))).toBe(true);
  });

  it("bridged prefix is byte-identical to what the context-domain transform produces", async () => {
    const fixture = duplicateToolFixture("s1");
    const client = mockHostClient({ messages: structuredClone(fixture) as never });
    const handler = createCompactingHandler({ client: client as never, projectPath, state: createPluginState() });

    const output = { context: [] as string[], messages: structuredClone(fixture) as SymmetryMessage[] };
    await handler({ sessionID: "s1" }, output as never);

    // Independent reference run of the context domain over the same input.
    const contextMessages = await runContextDomain(structuredClone(fixture) as never);
    const msgs = output.messages as SymmetryMessage[];
    const bridgedPrefix = msgs.slice(0, contextMessages.length);
    expect(serializeMessages(bridgedPrefix)).toEqual(serializeMessages(contextMessages));
  });

  it("capture failure never blocks the bridge (independent concerns, never throws)", async () => {
    const fixture = duplicateToolFixture("s-err");
    const client = {
      session: {
        messages: vi.fn().mockRejectedValue(new Error("SDK failure")),
        create: vi.fn(),
        promptAsync: vi.fn(),
      },
    };
    const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
    const handler = createCompactingHandler({
      client: client as never,
      projectPath,
      state: createPluginState(),
      logger: logger as never,
    });

    const output = { context: [] as string[], messages: structuredClone(fixture) as SymmetryMessage[] };
    await expect(handler({ sessionID: "s-err" }, output as never)).resolves.toBeUndefined();

    // Step 0 ran before the capture: the surface carries the transform's
    // rewrites (pairing pin on the first tool-only assistant), no index line
    // (no checkpoint to point at), context still empty.
    const msgs = output.messages as SymmetryMessage[];
    const second = msgs[2] as { parts: Array<{ type: string; text?: string }> };
    expect(second.parts.some((p) => p.type === "text" && p.text === "(tool call)")).toBe(true);
    expect(msgs).toHaveLength(fixture.length);
    expect(output.context).toHaveLength(0);
    expect(fs.existsSync(path.join(projectPath, ".deep-memory", "checkpoint.md"))).toBe(false);
  });

  it("without shared state the bridge is skipped but the index line still lands in the stream", async () => {
    const fixture = duplicateToolFixture("s-nostate");
    const client = mockHostClient({ messages: structuredClone(fixture) as never });
    const handler = createCompactingHandler({ client: client as never, projectPath });

    const output = { context: [] as string[], messages: structuredClone(fixture) as SymmetryMessage[] };
    await handler({ sessionID: "s-nostate" }, output as never);

    // No state → no bridge → the prefix messages stay RAW (pin not applied).
    const msgs = output.messages as SymmetryMessage[];
    const second = msgs[2] as { parts: Array<{ type: string }> };
    expect(second.parts).toHaveLength(1); // no "(tool call)" text part added
    // The handoff line still rides the stream tail.
    expect(msgs).toHaveLength(fixture.length + 1);
    const tail = msgs[msgs.length - 1] as { parts: Array<{ text?: string }> };
    expect(tail.parts[0]?.text).toContain("Prior conversation archived to");
    expect(output.context).toHaveLength(0);
  });

  it("legacy fallback (no message surface): the index line still reaches output.context", async () => {
    const fixture = duplicateToolFixture("s-legacy");
    const client = mockHostClient({ messages: structuredClone(fixture) as never });
    const handler = createCompactingHandler({ client: client as never, projectPath, state: createPluginState() });

    const output = { context: [] as string[], prompt: undefined as string | undefined };
    await handler({ sessionID: "s-legacy" }, output as never);

    // v1 SDK hosts have no messages surface — the documented fallback keeps
    // the handoff working through output.context.
    expect(output.context).toHaveLength(1);
    expect(output.context[0]).toContain("Prior conversation archived to");
    expect(output.prompt).toBeUndefined();
  });
});

/**
 * Type-level companion: the compaction handler still accepts the plain SDK
 * output face ({context, prompt}) — the message surface is optional, so v1
 * hosts without it stay assignable.
 */
describe("CompactionOutput structural surface", () => {
  it("accepts an output without a messages field", () => {
    const out: import("../../src/hooks/compacting.js").CompactionOutput = { context: [] };
    expect(out.messages).toBeUndefined();
    expect(out.context).toEqual([]);
  });
});
