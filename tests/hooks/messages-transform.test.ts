import { describe, it, expect, beforeEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createMessagesTransformHandler } from "../../src/hooks/messages-transform.js";
import { createToolExecuteAfterHandler } from "../../src/hooks/tool-execute-after.js";
import {
  createPluginState,
  type PluginState,
} from "../../src/hooks/shared-state.js";
import { COMPRESSION_DEFAULTS } from "../../src/shared/compression-config.js";

/**
 * Minimal mock message type matching the hook's expected shape.
 * Parts are `any[]` in the hook signature, so we use `unknown[]` here.
 */
interface MockMessage {
  info: { id: string; role: string; time: { created: number } };
  parts: unknown[];
}

/**
 * Minimal mock message factory matching the hook's expected shape.
 */
const mockMessage = (role: string, parts: unknown[], id?: string): MockMessage => ({
  info: { id: id ?? "msg-1", role, time: { created: 0 } },
  parts,
});

/** Build N filler messages to exceed the KEEP_RECENT (8) threshold. */
function fillerMessages(n: number): MockMessage[] {
  return Array.from({ length: n }, (_, i) =>
    mockMessage("assistant", [{ type: "text", text: `filler-${i}` }], `filler-${i}`),
  );
}

/**
 * Build messages for stripping tests: 3 protected head + target + 8 tail.
 * Total = 12, so stripping range = [3, 3] (one message processed).
 * Returns [messages, targetIndex] where targetIndex = 3.
 */
function buildStripTestMessages(
  targetParts: unknown[],
  targetId: string,
): { messages: MockMessage[]; targetIdx: number } {
  const head = [
    mockMessage("user", [{ type: "text", text: "system prompt" }], "head-0"),
    mockMessage("user", [{ type: "text", text: "first user msg" }], "head-1"),
    mockMessage("assistant", [{ type: "text", text: "first assistant" }], "head-2"),
  ];
  const target = mockMessage("assistant", targetParts, targetId);
  const tail = fillerMessages(8);
  return { messages: [...head, target, ...tail], targetIdx: 3 };
}

/** Helper to cast output for the handler. */
function makeOutput(msgs: MockMessage[]) {
  return { messages: msgs } as { messages: MockMessage[] };
}

describe("createMessagesTransformHandler", () => {
  let state: PluginState;
  let logger: { debug: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn>; info: ReturnType<typeof vi.fn>; trace: ReturnType<typeof vi.fn>; for: ReturnType<typeof vi.fn>; traceDir: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    state = createPluginState();
    logger = {
      debug: vi.fn(),
      error: vi.fn(),
      warn: vi.fn(),
      info: vi.fn(),
      trace: vi.fn(),
      for: vi.fn().mockReturnThis(),
      traceDir: vi.fn().mockReturnValue(null),
    };
  });

  // 1. Empty messages array → no-op
  it("no-ops on empty messages array", async () => {
    const handler = createMessagesTransformHandler(state, undefined, "/tmp", logger as never);
    const output = makeOutput([]);
    await handler({} as never, output as never);
    expect(output.messages.length).toBe(0);
    expect(logger.debug).not.toHaveBeenCalled();
  });

  // 2. ≤8 messages → no-op
  it("no-ops when messages.length <= 8", async () => {
    const handler = createMessagesTransformHandler(state, undefined, "/tmp", logger as never);
    const msgs = fillerMessages(8);
    // Add reasoning to a message — should NOT be cleared
    msgs[0] = mockMessage("assistant", [
      { type: "reasoning", text: "deep thoughts", metadata: {} },
    ], "r-1");
    const output = makeOutput(msgs);
    await handler({} as never, output as never);
    const parts = output.messages[0].parts as Record<string, unknown>[];
    expect(parts[0]["text"]).toBe("deep thoughts");
    expect(logger.debug).not.toHaveBeenCalled();
  });

  // CACHE DISCIPLINE — "NOT on the list: tool-OUTPUT capping": a mid-history
  // COMPLETED tool output passes this transform byte-identical no matter how
  // large (capping lives at capture time in tool.execute.after). Locks the
  // exclusion half of the header: if anyone re-wires capToolOutput /
  // capTransientCapture into this transform (the 0.17-removed per-turn
  // cache-breaker), this goes red.
  it("never truncates a mid-history COMPLETED tool output (output capping is not on the CACHE DISCIPLINE list)", async () => {
    const handler = createMessagesTransformHandler(state, undefined, "/tmp", logger as never);
    const bigOutput = Array.from({ length: 3000 }, (_, i) => `log line ${i}: ${"x".repeat(20)}`).join("\n");
    expect(bigOutput.length).toBeGreaterThan(48_000); // exceeds every DEFAULT_CAPS entry
    const bigToolMsg = mockMessage("assistant", [{
      type: "tool", tool: "bash", callID: "c-big",
      state: { status: "completed", input: { command: "make all" }, output: bigOutput },
    }], "big-tool");
    // Heavy fillers so the pipeline's own ~4000-token protected tail stays in
    // the last few messages — the big output sits deep in the cleanable zone.
    const heavyFiller = (i: number) =>
      mockMessage("assistant", [{ type: "text", text: `filler-${i} ${"y".repeat(2500)}` }], `fill-${i}`);
    const messages: MockMessage[] = [
      mockMessage("user", [{ type: "text", text: "system prompt" }], "head-0"),
      mockMessage("user", [{ type: "text", text: "first user msg" }], "head-1"),
      mockMessage("assistant", [{ type: "text", text: "first assistant" }], "head-2"),
      bigToolMsg,
      ...Array.from({ length: 9 }, (_, i) => heavyFiller(i)),
    ];
    const output = makeOutput(messages);
    await handler({} as never, output as never);

    expect(output.messages.length).toBe(13); // nothing removed
    const outState = (output.messages[3].parts as Record<string, unknown>[])[0]["state"] as Record<string, unknown>;
    expect(outState["output"]).toBe(bigOutput); // byte-identical, uncapped
    const serialized = JSON.stringify(output.messages);
    expect(serialized).not.toContain("truncated at capture time");
    expect(serialized).not.toContain("[OUTDATED");
    expect(serialized).not.toContain("deep_expand(");
  });

  // Protected head/tail boundary lock for path 2: PROTECTED_HEAD=3 and
  // KEEP_RECENT=8. With 12 messages the cleanable zone is exactly [3, 4):
  //   index 2 = last protected-head message → injection must SURVIVE
  //             (PROTECTED_HEAD=2 would remove it)
  //   index 3 = only cleanable-zone message  → injection must be REMOVED
  //   index 4 = first protected-tail message → injection must SURVIVE
  //             (KEEP_RECENT=7 would remove it)
  // The head also carries a >100-char tool error (kept verbatim since O17).
  it("locks first-3/last-8 byte-inviolate boundaries: index 2 and index 4 injections survive, zone index 3 removed", async () => {
    const handler = createMessagesTransformHandler(state, undefined, "/tmp", logger as never);
    const longError = "e".repeat(200);
    const msgs: MockMessage[] = [
      mockMessage("user", [{ type: "text", text: "head-0" }], "head-0"),
      mockMessage("assistant", [{ type: "tool", callID: "h-tool", state: { status: "error", error: longError } }], "head-1"),
      mockMessage("assistant", [{ type: "text", text: "<system-reminder>head-edge noise</system-reminder>" }], "head-edge"),
      mockMessage("assistant", [{ type: "text", text: "<system-reminder>zone noise</system-reminder>" }], "zone-noise"),
      mockMessage("assistant", [{ type: "text", text: "<system-reminder>tail-edge noise</system-reminder>" }], "tail-edge"),
      ...fillerMessages(7),
    ];
    expect(msgs.length).toBe(12); // zone = [PROTECTED_HEAD=3, len-KEEP_RECENT=4)
    const output = makeOutput(msgs);
    await handler({} as never, output as never);

    expect(output.messages).toHaveLength(11); // only the zone injection was removed
    const serialized = JSON.stringify(output.messages);
    expect(serialized).toContain("head-edge noise"); // index 2 survived
    expect(serialized).not.toContain("zone noise"); // index 3 removed
    expect(serialized).toContain("tail-edge noise"); // index 4 survived
    const h1Tool = (output.messages[1].parts as Array<Record<string, unknown>>)[0];
    expect((h1Tool["state"] as Record<string, unknown>)["error"]).toBe(longError); // NOT truncated
    expect(logger.debug).toHaveBeenCalledWith("messages.transform: stripped", { system_neutralized: 1 });
  });

  it("keeps old tool errors byte-identical in every zone (O17 removed): head, zone and tail are never truncated", async () => {
    // O17 truncation is gone: a >100-char error string must come back
    // byte-identical from the protected head, the cleanable zone, and the
    // protected tail. A reintroduced per-zone clip (or the old path-4 loop)
    // turns this red.
    const handler = createMessagesTransformHandler(state, undefined, "/tmp", logger as never);
    const longError = "e".repeat(200);
    const toolErrorMsg = (callID: string, id: string) => mockMessage("assistant", [
      { type: "text", text: "assistant prose" },
      { type: "tool", callID, state: { status: "error", error: longError } },
    ], id);
    const msgs: MockMessage[] = [
      mockMessage("user", [{ type: "text", text: "h0" }], "h0"),
      toolErrorMsg("head-tool", "h1"),
      mockMessage("assistant", [{ type: "text", text: "h2" }], "h2"),
      toolErrorMsg("zone-tool", "zone"),
      ...Array.from({ length: 8 }, (_, i) => toolErrorMsg(`tail-tool-${i}`, `tail-${i}`)),
    ];
    expect(msgs.length).toBe(12);
    const output = makeOutput(msgs);
    const before = JSON.stringify(output.messages);
    await handler({} as never, output as never);

    const errAt = (idx: number) => {
      const part = (output.messages[idx].parts as Record<string, unknown>[]).find((p) => p["type"] === "tool") as Record<string, unknown>;
      return (part["state"] as Record<string, unknown>)["error"] as string;
    };
    expect(errAt(1)).toBe(longError); // head
    expect(errAt(3)).toBe(longError); // cleanable zone — used to be clipped here
    for (let idx = 4; idx <= 11; idx++) expect(errAt(idx)).toBe(longError); // tail
    expect(JSON.stringify(output.messages)).toBe(before);
    expect(JSON.stringify(output.messages)).not.toContain("... [truncated]");
    expect(logger.debug).not.toHaveBeenCalledWith("messages.transform: stripped", expect.anything());
  });

  // 3. User messages NEVER touched (even if old)
  it("never touches user messages even if old", async () => {
    const handler = createMessagesTransformHandler(state, undefined, "/tmp", logger as never);
    const msgs = [
      mockMessage("user", [{ type: "text", text: "user query" }], "u-1"),
      ...fillerMessages(8),
    ];
    const output = makeOutput(msgs);
    await handler({} as never, output as never);
    const parts = output.messages[0].parts as Record<string, unknown>[];
    expect(parts[0]["text"]).toBe("user query");
  });

  // 4. Reasoning preserved in the protected tail AND the prunable zone
  it("preserves reasoning everywhere (O15 deprecated — boundary ②/③)", async () => {
    const handler = createMessagesTransformHandler(state, undefined, "/tmp", logger as never);
    const recent = mockMessage("assistant", [
      { type: "reasoning", text: "recent reasoning", metadata: {} },
    ], "recent-1");
    const { messages: msgs, targetIdx } = buildStripTestMessages(
      [{ type: "reasoning", text: "old reasoning", metadata: {} }],
      "old-1",
    );
    // Place recent at the end (protected tail)
    msgs.push(recent);
    const output = makeOutput(msgs);
    await handler({} as never, output as never);

    const oldParts = output.messages[targetIdx].parts as Record<string, unknown>[];
    const recentParts = output.messages[msgs.length - 1].parts as Record<string, unknown>[];
    expect(oldParts.length).toBe(1);
    expect(oldParts[0]["text"]).toBe("old reasoning");
    expect(recentParts.length).toBe(1);
    expect(recentParts[0]["text"]).toBe("recent reasoning");
    expect(logger.debug).not.toHaveBeenCalledWith(
      expect.stringContaining("stripped"),
      expect.anything(),
    );
  });

  // 5. Old reasoning parts kept entirely (O15 removed — no aging strip path)
  it("keeps old reasoning parts intact (O15 deprecated)", async () => {
    const handler = createMessagesTransformHandler(state, undefined, "/tmp", logger as never);
    const { messages: msgs, targetIdx } = buildStripTestMessages(
      [{ type: "reasoning", text: "some reasoning", metadata: {} }],
      "r-1",
    );
    const output = makeOutput(msgs);
    await handler({} as never, output as never);
    const parts = output.messages[targetIdx].parts as Record<string, unknown>[];
    expect(parts.length).toBe(1);
    expect(parts[0]["text"]).toBe("some reasoning");
    expect(logger.debug).not.toHaveBeenCalledWith(
      expect.stringContaining("stripped"),
      expect.anything(),
    );
  });

  // 6. openrouter.reasoning_details metadata no longer stripped (O15 removed)
  it("keeps reasoning metadata (openrouter.reasoning_details survives)", async () => {
    const handler = createMessagesTransformHandler(state, undefined, "/tmp", logger as never);
    const reasoningMeta = { openrouter: { reasoning_details: [{ text: "chain of thought" }] } };
    const { messages: msgs, targetIdx } = buildStripTestMessages(
      [{ type: "reasoning", text: "old", metadata: reasoningMeta }],
      "r-1",
    );
    const output = makeOutput(msgs);
    await handler({} as never, output as never);
    const parts = output.messages[targetIdx].parts as Record<string, unknown>[];
    expect(parts.length).toBe(1);
    const meta = parts[0]["metadata"] as Record<string, unknown>;
    expect((meta["openrouter"] as Record<string, unknown>)["reasoning_details"]).toBeDefined();
  });

  // 7. System injection messages removed entirely (not replaced with sentinel)
  it("removes system-injected messages entirely", async () => {
    const handler = createMessagesTransformHandler(state, undefined, "/tmp", logger as never);
    const { messages: msgs, targetIdx } = buildStripTestMessages(
      [{ type: "text", text: "<system-reminder>Do the thing</system-reminder>" }],
      "sys-1",
    );
    const output = makeOutput(msgs);
    await handler({} as never, output as never);
    // After removal, the message at targetIdx is filler-0 (shifted up)
    const shiftedMsg = output.messages[targetIdx] as unknown as { info: { role: string }; parts: unknown[] };
    expect(shiftedMsg.info.role).toBe("assistant");
    expect((shiftedMsg.parts[0] as Record<string, unknown>).text).toBe("filler-0");
    expect(logger.debug).toHaveBeenCalledWith(
      "messages.transform: stripped",
      { system_neutralized: 1 },
    );
  });

  // 7a2. Path 2 removal is assistant-only (header/doc contract): an
  // injected-looking message with a non-assistant role (e.g. "tool") in the
  // cleanable zone must survive.
  it("removes only assistant system-injected messages — a role:'tool' injected-looking message survives", async () => {
    const handler = createMessagesTransformHandler(state, undefined, "/tmp", logger as never);
    const { messages: msgs, targetIdx } = buildStripTestMessages(
      [{ type: "text", text: "<system-reminder>tool-role noise</system-reminder>" }],
      "tool-inject",
    );
    msgs[targetIdx].info.role = "tool";
    const output = makeOutput(msgs);
    await handler({} as never, output as never);
    expect(output.messages).toHaveLength(12);
    const kept = output.messages[targetIdx];
    expect(kept.info.role).toBe("tool");
    expect((kept.parts[0] as Record<string, unknown>)["text"]).toBe("<system-reminder>tool-role noise</system-reminder>");
    expect(logger.debug).not.toHaveBeenCalledWith(
      "messages.transform: stripped",
      expect.objectContaining({ system_neutralized: 1 }),
    );
  });

  // 7b. Reasoning wins over injection-looking text: a [reasoning + whitespace]
  // message is NOT swallowed by the /^$/ injection pattern (O15-era bug).
  it("keeps a message that mixes reasoning with injection-looking whitespace text", async () => {
    const handler = createMessagesTransformHandler(state, undefined, "/tmp", logger as never);
    const { messages: msgs, targetIdx } = buildStripTestMessages(
      [
        { type: "reasoning", text: "chain of thought", metadata: {} },
        { type: "text", text: "   " },
      ],
      "reasoning-inject",
    );
    const output = makeOutput(msgs);
    await handler({} as never, output as never);
    const kept = output.messages[targetIdx] as unknown as { parts: Array<Record<string, unknown>> };
    expect(kept.parts).toHaveLength(2);
    expect(kept.parts[0]["text"]).toBe("chain of thought");
    expect(kept.parts[1]["text"]).toBe("   ");
    expect(logger.debug).not.toHaveBeenCalledWith(
      "messages.transform: stripped",
      expect.objectContaining({ system_neutralized: 1 }),
    );
  });

  // 8. Tool errors are NEVER truncated (O17 removed 2026-12-22): a >100-char
  // error string in the cleanable zone stays byte-identical — no slice, no
  // marker, no stats log, no rewrite of already-sent history.
  it("keeps tool errors > 100 chars byte-identical (O17 removed)", async () => {
    const handler = createMessagesTransformHandler(state, undefined, "/tmp", logger as never);
    const longError = "x".repeat(200);
    const { messages: msgs, targetIdx } = buildStripTestMessages(
      [
        { type: "text", text: "assistant prose" },
        { type: "tool", state: { status: "error", error: longError } },
      ],
      "t-1",
    );
    const output = makeOutput(msgs);
    const before = JSON.stringify(output.messages);
    await handler({} as never, output as never);
    const parts = output.messages[targetIdx].parts as Record<string, unknown>[];
    const toolPart = parts.find((p) => p["type"] === "tool") as Record<string, unknown>;
    const toolState = toolPart["state"] as Record<string, unknown>;
    expect(toolState["error"]).toBe(longError);
    expect(toolState["error"]).not.toContain("[truncated]");
    expect(JSON.stringify(output.messages)).toBe(before);
    expect(logger.debug).not.toHaveBeenCalledWith(
      "messages.transform: stripped",
      expect.anything(),
    );
  });

  it("repeated passes over an old >100-char tool error are byte-identical", async () => {
    const handler = createMessagesTransformHandler(state, undefined, "/tmp", logger as never);
    const longError = "y".repeat(200);
    const { messages: msgs, targetIdx } = buildStripTestMessages(
      [
        { type: "text", text: "assistant prose" },
        { type: "tool", state: { status: "error", error: longError } },
      ],
      "t-1",
    );
    const output = makeOutput(msgs);
    await handler({} as never, output as never);
    const toolPart = (output.messages[targetIdx].parts as Record<string, unknown>[]).find((p) => p["type"] === "tool") as Record<string, unknown>;
    expect((toolPart["state"] as Record<string, unknown>)["error"]).toBe(longError);

    // Second pass: still byte-identical, no stats log — the removed O17
    // marker-suffix idempotency branch has nothing to count or re-slice.
    logger.debug.mockClear();
    const snapshot = JSON.stringify(output.messages);
    await handler({} as never, output as never);
    expect(JSON.stringify(output.messages)).toBe(snapshot);
    expect((toolPart["state"] as Record<string, unknown>)["error"]).toBe(longError);
    expect(logger.debug).not.toHaveBeenCalledWith("messages.transform: stripped", expect.anything());
  });

  it("preserves astral characters in old tool errors byte-for-byte (no code-point slicing happens)", async () => {
    const handler = createMessagesTransformHandler(state, undefined, "/tmp", logger as never);
    const longError = "x".repeat(99) + "😀" + "y".repeat(50);
    const { messages: msgs, targetIdx } = buildStripTestMessages(
      [{ type: "tool", state: { status: "error", error: longError } }],
      "t-1",
    );
    const output = makeOutput(msgs);
    await handler({} as never, output as never);
    const toolPart = (output.messages[targetIdx].parts as Record<string, unknown>[]).find((p) => p["type"] === "tool") as Record<string, unknown>;
    const kept = (toolPart["state"] as Record<string, unknown>)["error"] as string;
    expect(kept).toBe(longError);
    expect(Buffer.from(kept, "utf8").toString("utf8")).toBe(kept); // no lone surrogate
  });

  it("never truncates old errors by length: 60 and 120 astral code points both stay intact", async () => {
    const handler = createMessagesTransformHandler(state, undefined, "/tmp", logger as never);
    // Both were interesting under the old O17 trigger: 60 × 𝕏 = 60 code
    // points (120 UTF-16 units, >100 .length) and 120 code points (>100).
    // O17 is gone, so neither is sliced or marker-suffixed.
    for (const n of [60, 120]) {
      const astral = "𝕏".repeat(n);
      const { messages: msgs, targetIdx } = buildStripTestMessages(
        [
          { type: "text", text: "assistant prose" },
          { type: "tool", state: { status: "error", error: astral } },
        ],
        `t-${n}`,
      );
      const output = makeOutput(msgs);
      await handler({} as never, output as never);
      const toolPart = (output.messages[targetIdx].parts as Record<string, unknown>[]).find((p) => p["type"] === "tool") as Record<string, unknown>;
      const kept = (toolPart["state"] as Record<string, unknown>)["error"] as string;
      expect(kept).toBe(astral);
      expect(Buffer.from(kept, "utf8").toString("utf8")).toBe(kept);
      expect(kept).not.toContain("[truncated]");
    }
    expect(logger.debug).not.toHaveBeenCalledWith("messages.transform: stripped", expect.anything());
  });

  // 9. Inline <thinking> tags PRESERVED (O19 removed — assistant text is
  // decision text and is never rewritten on the per-turn path)
  it("preserves inline thinking tags in text parts (O19 deprecated)", async () => {
    const handler = createMessagesTransformHandler(state, undefined, "/tmp", logger as never);
    const { messages: msgs, targetIdx } = buildStripTestMessages(
      [{ type: "text", text: "Hello <thinking>internal thought</thinking> world" }],
      "t-1",
    );
    const output = makeOutput(msgs);
    await handler({} as never, output as never);
    const parts = output.messages[targetIdx].parts as Record<string, unknown>[];
    expect(parts[0]["text"]).toBe("Hello <thinking>internal thought</thinking> world");
    expect(logger.debug).not.toHaveBeenCalledWith(
      expect.stringContaining("stripped"),
      expect.anything(),
    );
  });

  it("preserves inline <think> tags in text parts", async () => {
    const handler = createMessagesTransformHandler(state, undefined, "/tmp", logger as never);
    const { messages: msgs, targetIdx } = buildStripTestMessages(
      [{ type: "text", text: "Prefix <think>short</think> suffix" }],
      "t-1",
    );
    const output = makeOutput(msgs);
    await handler({} as never, output as never);
    const parts = output.messages[targetIdx].parts as Record<string, unknown>[];
    expect(parts[0]["text"]).toBe("Prefix <think>short</think> suffix");
  });

  // 10. Mixed content (text + tool) NOT over-stripped
  it("does not over-strip mixed content messages", async () => {
    const handler = createMessagesTransformHandler(state, undefined, "/tmp", logger as never);
    const { messages: msgs, targetIdx } = buildStripTestMessages(
      [
        { type: "text", text: "Here is my analysis:" },
        { type: "tool", state: { status: "ok" } },
        { type: "text", text: "The result is 42." },
      ],
      "mix-1",
    );
    const output = makeOutput(msgs);
    await handler({} as never, output as never);
    const parts = output.messages[targetIdx].parts as Record<string, unknown>[];
    // Should NOT be neutralized — real text content exists alongside tool
    expect(parts.length).toBe(3);
    expect(parts[0]["text"]).toBe("Here is my analysis:");
    expect(parts[2]["text"]).toBe("The result is 42.");
  });

  // 11. No "stripped" stats log for old tool errors (O17 counter removed)
  it("logs no stripping stats for an old tool error (tool_errors_truncated is gone)", async () => {
    const handler = createMessagesTransformHandler(state, undefined, "/tmp", logger as never);
    const longError = "e".repeat(150);
    const { messages: msgs, targetIdx } = buildStripTestMessages(
      [
        { type: "reasoning", text: "old reasoning" },
        { type: "tool", state: { status: "error", error: longError } },
        { type: "text", text: "actual output" },
      ],
      "stat-1",
    );
    const output = makeOutput(msgs);
    await handler({} as never, output as never);
    const parts = output.messages[targetIdx].parts as Record<string, unknown>[];
    const toolPart = parts.find((p) => p["type"] === "tool") as Record<string, unknown>;
    expect((toolPart["state"] as Record<string, unknown>)["error"]).toBe(longError);
    expect(logger.debug).not.toHaveBeenCalledWith("messages.transform: stripped", expect.anything());
  });

  // 12. Empty text message (system injection pattern /^$/) removed entirely
  it("removes empty text messages entirely", async () => {
    const handler = createMessagesTransformHandler(state, undefined, "/tmp", logger as never);
    const { messages: msgs, targetIdx } = buildStripTestMessages(
      [{ type: "text", text: "" }],
      "empty-1",
    );
    const output = makeOutput(msgs);
    await handler({} as never, output as never);
    const shiftedMsg = output.messages[targetIdx] as unknown as { info: { role: string }; parts: unknown[] };
    expect(shiftedMsg.info.role).toBe("assistant");
    expect((shiftedMsg.parts[0] as Record<string, unknown>).text).toBe("filler-0");
  });

  // 13. Tool error ≤100 chars stays byte-identical too
  it("does not truncate tool errors <= 100 chars (still true after O17 removal)", async () => {
    const handler = createMessagesTransformHandler(state, undefined, "/tmp", logger as never);
    const shortError = "short error";
    const { messages: msgs, targetIdx } = buildStripTestMessages(
      [{ type: "tool", state: { status: "error", error: shortError } }],
      "t-2",
    );
    const output = makeOutput(msgs);
    await handler({} as never, output as never);
    const parts = output.messages[targetIdx].parts as Record<string, unknown>[];
    const toolPart = parts.find((p) => p["type"] === "tool") as Record<string, unknown>;
    const toolState = toolPart["state"] as Record<string, unknown>;
    expect(toolState["error"]).toBe("short error");
    expect(logger.debug).not.toHaveBeenCalledWith(
      expect.stringContaining("stripped"),
      expect.anything(),
    );
  });

  // 14. Metadata parts (step-start, etc.) are skipped
  it("skips metadata parts without modification", async () => {
    const handler = createMessagesTransformHandler(state, undefined, "/tmp", logger as never);
    const { messages: msgs, targetIdx } = buildStripTestMessages(
      [
        { type: "step-start", text: "step info" },
        { type: "text", text: "real content" },
      ],
      "meta-1",
    );
    const output = makeOutput(msgs);
    await handler({} as never, output as never);
    const parts = output.messages[targetIdx].parts as Record<string, unknown>[];
    // step-start preserved, text not stripped (real content)
    expect(parts[0]["type"]).toBe("step-start");
    expect(parts[1]["text"]).toBe("real content");
  });

  // 15. Already-removed reasoning (empty parts) handled correctly
  it("handles already-empty parts correctly", async () => {
    const handler = createMessagesTransformHandler(state, undefined, "/tmp", logger as never);
    const { messages: msgs } = buildStripTestMessages(
      [],  // empty parts — nothing to remove
      "already-1",
    );
    const output = makeOutput(msgs);
    await handler({} as never, output as never);
    // No stripping stats should be logged (nothing changed)
    expect(logger.debug).not.toHaveBeenCalledWith(
      expect.stringContaining("stripped"),
      expect.anything(),
    );
  });

  // C1: No-op when messages.length <= KEEP_RECENT + PROTECTED_HEAD (11)
  it("C1: no-ops when messages.length <= 11 (KEEP_RECENT + PROTECTED_HEAD)", async () => {
    const handler = createMessagesTransformHandler(state, undefined, "/tmp", logger as never);
    // 11 messages: exactly at the threshold — should be no-op
    const msgs = [
      mockMessage("assistant", [{ type: "reasoning", text: "old", metadata: {} }], "r-1"),
      ...fillerMessages(10),
    ];
    const output = makeOutput(msgs);
    await handler({} as never, output as never);
    const parts = output.messages[0].parts as Record<string, unknown>[];
    expect(parts[0]["text"]).toBe("old");
    expect(logger.debug).not.toHaveBeenCalled();
  });

  // C1: First 3 messages (protected head) are never touched
  it("C1: preserves first 3 messages even when old", async () => {
    const handler = createMessagesTransformHandler(state, undefined, "/tmp", logger as never);
    const { messages: msgs, targetIdx } = buildStripTestMessages(
      [{ type: "reasoning", text: "protected-anywhere reasoning", metadata: {} }],
      "target-1",
    );
    // Add reasoning to all 3 head messages — should NOT be cleared
    msgs[0] = mockMessage("user", [{ type: "text", text: "system prompt" }], "head-0");
    msgs[1] = mockMessage("user", [{ type: "text", text: "first user" }], "head-1");
    msgs[2] = mockMessage("assistant", [
      { type: "reasoning", text: "protected reasoning", metadata: {} },
    ], "head-2");
    const output = makeOutput(msgs);
    await handler({} as never, output as never);
    // Head message preserved
    const headParts = output.messages[2].parts as Record<string, unknown>[];
    expect(headParts[0]["text"]).toBe("protected reasoning");
    // Target message preserved too (reasoning is never stripped now)
    const targetParts = output.messages[targetIdx].parts as Record<string, unknown>[];
    expect(targetParts[0]["text"]).toBe("protected-anywhere reasoning");
  });

  it("does not modify tool_use that has a matching tool_result", async () => {
    const handler = createMessagesTransformHandler(state, undefined, "/tmp", logger as never);
    const { messages: msgs } = buildStripTestMessages(
      [{ type: "text", text: "real content" }],
      "target-1",
    );
    // Add assistant with tool_use at index 4
    msgs.splice(4, 0, mockMessage("assistant", [
      { type: "tool_use", id: "matched-1", name: "read" },
    ], "tool-msg"));
    // Add user message with matching tool_result at index 5
    msgs.splice(5, 0, mockMessage("user", [
      { type: "tool_result", tool_use_id: "matched-1", text: "file content" },
    ], "result-msg"));
    const output = makeOutput(msgs);
    await handler({} as never, output as never);
    // tool_use should remain unchanged
    const toolMsg = output.messages[4];
    const toolPart = toolMsg.parts[0] as Record<string, unknown>;
    expect(toolPart["type"]).toBe("tool_use");
    expect(toolPart["id"]).toBe("matched-1");
  });

  // 16. stale=expand: dual recovery channel — the pre-edit original is
  // persisted to .tool-outputs/ (原文预落盘) AND mirrored into CCR.
  it("stale=expand stages the original to .tool-outputs and points deep_expand at both channels", async () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "dm-stale-expand-"));
    try {
      const handler = createMessagesTransformHandler(state, undefined, project, logger as never, {
        agent: "general",
        retention: { ...COMPRESSION_DEFAULTS.retention, stale: "expand" },
      });
      state.trackEdit("target.ts");
      state.requestContentAwareCompression({ keepRecent: 4, summary: "summary text" });

      const readOutput = "target.ts\n" + "original body ".repeat(40);
      const { messages: msgs, targetIdx } = buildStripTestMessages(
        [{ type: "tool", tool: "read", callID: "call-read-1", state: { status: "completed", input: { path: "target.ts" }, output: readOutput } }],
        "stale-1",
      );
      const output = makeOutput(msgs);
      await handler({} as never, output as never);

      const parts = output.messages[targetIdx].parts as Record<string, unknown>[];
      const toolPart = parts.find((p) => p["type"] === "tool") as Record<string, unknown>;
      const marked = (toolPart["state"] as Record<string, unknown>)["output"] as string;
      expect(marked).toContain("[OUTDATED — file was edited since this read.");
      expect(marked).toContain("deep_expand(\"");
      expect(marked).toContain(".tool-outputs");

      // Persistent channel: the full original is on disk, byte-exact.
      const dumpDir = path.join(project, ".deep-memory", ".tool-outputs");
      const files = fs.readdirSync(dumpDir);
      expect(files).toHaveLength(1);
      expect(fs.readFileSync(path.join(dumpDir, files[0]), "utf8")).toBe(readOutput);

      // CCR channel: the marker's hash resolves the same original.
      const hash = marked.match(/deep_expand\("([0-9a-f]+)"\)/)?.[1];
      expect(hash).toBeDefined();
      expect(state.ccrGet(hash!)?.original).toBe(readOutput);
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
    }
  });

  // 16b. stale=keep: the keep row must actually SKIP inside the
  // context_compress application loop — bytes untouched, no dump, no CCR.
  it("stale=keep leaves the outdated read byte-identical (keep row skips the loop)", async () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "dm-stale-keep-"));
    try {
      const handler = createMessagesTransformHandler(state, undefined, project, logger as never, {
        agent: "general",
        retention: { ...COMPRESSION_DEFAULTS.retention, stale: "keep" },
      });
      state.trackEdit("target.ts");
      state.requestContentAwareCompression({ keepRecent: 4, summary: "summary text" });

      const readOutput = "target.ts\n" + "original body ".repeat(40);
      const { messages: msgs, targetIdx } = buildStripTestMessages(
        [{ type: "tool", tool: "read", callID: "call-read-1", state: { status: "completed", input: { path: "target.ts" }, output: readOutput } }],
        "stale-keep",
      );
      const output = makeOutput(msgs);
      await handler({} as never, output as never);

      const parts = output.messages[targetIdx].parts as Record<string, unknown>[];
      const toolPart = parts.find((p) => p["type"] === "tool") as Record<string, unknown>;
      expect((toolPart["state"] as Record<string, unknown>)["output"]).toBe(readOutput);
      expect(fs.existsSync(path.join(project, ".deep-memory", ".tool-outputs"))).toBe(false);
      // The summary pass legitimately CCRs assistant texts in the zone, but
      // the STALE READ's content must not be in CCR (keep row skipped it).
      const ccrOriginals = state.ccrEntries().map((e) => e.original);
      expect(ccrOriginals).not.toContain(readOutput);
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
    }
  });

  // 16c. stale=delete: plain non-recoverable marker — no deep_expand hash, no
  // fileNote, no dump.
  it("stale=delete writes the plain marker without recovery channels", async () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "dm-stale-delete-"));
    try {
      const handler = createMessagesTransformHandler(state, undefined, project, logger as never, {
        agent: "general",
        retention: { ...COMPRESSION_DEFAULTS.retention, stale: "delete" },
      });
      state.trackEdit("target.ts");
      state.requestContentAwareCompression({ keepRecent: 4, summary: "summary text" });

      const readOutput = "target.ts\n" + "original body ".repeat(40);
      const { messages: msgs, targetIdx } = buildStripTestMessages(
        [{ type: "tool", tool: "read", callID: "call-read-1", state: { status: "completed", input: { path: "target.ts" }, output: readOutput } }],
        "stale-del",
      );
      const output = makeOutput(msgs);
      await handler({} as never, output as never);

      const parts = output.messages[targetIdx].parts as Record<string, unknown>[];
      const toolPart = parts.find((p) => p["type"] === "tool") as Record<string, unknown>;
      const marked = (toolPart["state"] as Record<string, unknown>)["output"] as string;
      expect(marked).toBe("[OUTDATED — file was edited since this read. Use read to get current content.]");
      expect(marked).not.toContain("deep_expand(");
      expect(fs.existsSync(path.join(project, ".deep-memory", ".tool-outputs"))).toBe(false);
      // The stale read's content must not be in CCR (delete = no recovery).
      const ccrOriginals = state.ccrEntries().map((e) => e.original);
      expect(ccrOriginals).not.toContain(readOutput);
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
    }
  });

  // 16c2. Empty-summary fallback shape (no client / agent missing): a request
  // with summary "" and no subSessionID must resolve and APPLY next turn
  // (previously it stayed pending forever).
  it("empty-summary pending request applies in the transform (stale marking runs, toast does not claim a summary block)", async () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "dm-empty-summary-"));
    try {
      const toasts: string[] = [];
      const client = {
        tui: {
          showToast: (args: { body: { message: string } }) => {
            toasts.push(args.body.message);
            return Promise.resolve();
          },
        },
      };
      const handler = createMessagesTransformHandler(state, client as never, project, logger as never);
      state.trackEdit("target.ts");
      state.requestContentAwareCompression({ keepRecent: 4, summary: "" });
      const readOutput = "target.ts\n" + "old body ".repeat(40);
      const { messages: msgs, targetIdx } = buildStripTestMessages(
        [{ type: "tool", tool: "read", callID: "call-read-e", state: { status: "completed", input: { path: "target.ts" }, output: readOutput } }],
        "stale-empty",
      );
      const output = makeOutput(msgs);
      await handler({} as never, output as never);
      const toolPart = (output.messages[targetIdx].parts as Record<string, unknown>[]).find((p) => p["type"] === "tool") as Record<string, unknown>;
      expect((toolPart["state"] as Record<string, unknown>)["output"]).toBe("[OUTDATED — file was edited since this read. Use read to get current content.]");
      expect(state.consumeContentAwareCompression()).toBeUndefined(); // resolved + consumed
      // Empty-summary path inserts NO summary block → the toast must not claim one.
      expect(toasts.length).toBeGreaterThanOrEqual(1);
      expect(toasts.some((t) => t.includes("empty-summary mode"))).toBe(true);
      expect(toasts.some((t) => t.includes("summary block"))).toBe(false);
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
    }
  });

  // 16d. Capture-time stale consumption must NOT hide the edit from path 4:
  // a fresh capture read clears only the pending marker, so OLD read outputs
  // of the edited file are still marked outdated by context_compress.
  it("capture-time stale consumption does not hide the edit from path 4 stale marking", async () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "dm-stale-path5-"));
    try {
      state.trackEdit("target.ts");
      const capture = createToolExecuteAfterHandler({ state, projectPath: project });
      const freshBag = { title: "", output: "target.ts\nfresh post-edit body", metadata: undefined };
      await capture({ tool: "read", sessionID: "s1", callID: "fresh-1", args: { filePath: "target.ts" } } as never, freshBag as never);
      // Capture-time pending consumed, but the edit stays visible to path 4.
      expect(state.getPendingRecentEdits()).toEqual([]);
      expect(state.getRecentEdits()).toEqual(["target.ts"]);

      state.requestContentAwareCompression({ keepRecent: 4, summary: "summary text" });
      const oldReadOutput = "target.ts\n" + "pre-edit body ".repeat(40);
      const { messages: msgs, targetIdx } = buildStripTestMessages(
        [{ type: "tool", tool: "read", callID: "call-old", state: { status: "completed", input: { path: "target.ts" }, output: oldReadOutput } }],
        "old-read",
      );
      const handler = createMessagesTransformHandler(state, undefined, project, logger as never);
      const output = makeOutput(msgs);
      await handler({} as never, output as never);
      const toolPart = (output.messages[targetIdx].parts as Record<string, unknown>[]).find((p) => p["type"] === "tool") as Record<string, unknown>;
      expect((toolPart["state"] as Record<string, unknown>)["output"]).toContain("[OUTDATED — file was edited since this read.");
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
    }
  });

  // 16d2. A fresh post-edit read (captured AFTER the edit) holds the CURRENT
  // file content: path 4 must leave it untouched while the OLD read is marked.
  it("path 4 marks the OLD read but skips the fresh post-edit read captured after the edit", async () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "dm-stale-fresh-"));
    try {
      state.trackEdit("target.ts");
      const capture = createToolExecuteAfterHandler({ state, projectPath: project });
      const freshBag = { title: "", output: "target.ts\nfresh post-edit body", metadata: undefined };
      await capture({ tool: "read", sessionID: "s1", callID: "fresh-1", args: { filePath: "target.ts" } } as never, freshBag as never);
      expect(state.isFreshReadCall("fresh-1")).toBe(true);

      state.requestContentAwareCompression({ keepRecent: 4, summary: "summary text" });
      const oldReadOutput = "target.ts\n" + "pre-edit body ".repeat(40);
      const msgs: MockMessage[] = [
        mockMessage("user", [{ type: "text", text: "h0" }], "h0"),
        mockMessage("assistant", [{ type: "text", text: "h1" }], "h1"),
        mockMessage("assistant", [{ type: "tool", tool: "read", callID: "call-old", state: { status: "completed", input: { path: "target.ts" }, output: oldReadOutput } }], "old-read"),
        mockMessage("assistant", [{ type: "tool", tool: "read", callID: "fresh-1", state: { status: "completed", input: { path: "target.ts" }, output: freshBag.output } }], "fresh-read"),
        ...Array.from({ length: 8 }, (_, i) => mockMessage("assistant", [{ type: "text", text: `filler ${i}` }], `fill-${i}`)),
      ];
      const handler = createMessagesTransformHandler(state, undefined, project, logger as never);
      const output = makeOutput(msgs);
      await handler({} as never, output as never);
      const part = (idx: number) => (output.messages[idx].parts as Record<string, unknown>[]).find((p) => p["type"] === "tool") as Record<string, unknown>;
      expect((part(2)["state"] as Record<string, unknown>)["output"]).toContain("[OUTDATED — file was edited since this read.");
      expect((part(3)["state"] as Record<string, unknown>)["output"]).toBe(freshBag.output);
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
    }
  });

  // 16d2b. A fresh post-edit read whose natural file content contains the
  // literal deep_expand pointer form must still be marked fresh by capture
  // (the marker guard is cap-only) and skipped by path 4.
  it("a fresh read whose natural content contains a deep_expand pointer is not marked OUTDATED", async () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "dm-stale-fresh-marker-"));
    try {
      const capture = createToolExecuteAfterHandler({ state, projectPath: project });
      await capture(
        { tool: "edit", sessionID: "s1", callID: "m-edit-int", args: { filePath: "target.ts" } } as never,
        { title: "", output: "ok", metadata: undefined } as never,
      );
      const readOut = 'target.ts\nconst clue = deep_expand("aaaaaaaaaaaaaaaaaaaaaaaa");\nbody after edit';
      const readBag = { title: "", output: readOut, metadata: undefined };
      await capture(
        { tool: "read", sessionID: "s1", callID: "fresh-marker", args: { filePath: "target.ts" } } as never,
        readBag as never,
      );
      expect(state.isFreshReadCall("fresh-marker")).toBe(true);
      expect(state.getPendingRecentEdits()).toEqual([]);

      state.requestContentAwareCompression({ keepRecent: 4, summary: "summary text" });
      const msgs: MockMessage[] = [
        mockMessage("user", [{ type: "text", text: "h0" }], "h0"),
        mockMessage("assistant", [{ type: "text", text: "h1" }], "h1"),
        mockMessage("assistant", [{
          type: "tool", tool: "read", callID: "fresh-marker",
          state: { status: "completed", input: { filePath: "target.ts" }, output: readOut },
        }], "fresh-marker-msg"),
        ...Array.from({ length: 9 }, (_, i) => mockMessage("assistant", [{ type: "text", text: `filler ${i}` }], `fill-${i}`)),
      ];
      const handler = createMessagesTransformHandler(state, undefined, project, logger as never);
      const output = makeOutput(msgs);
      await handler({} as never, output as never);
      const part = (output.messages[2].parts as Record<string, unknown>[]).find((p) => p["type"] === "tool") as Record<string, unknown>;
      expect((part["state"] as Record<string, unknown>)["output"]).toBe(readOut);
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
    }
  });

  // 16d3. Every read captured after an edit holds the current content —
  // path 4 must skip the SECOND read too, not just the first stale-classified one.
  it("path 4 skips every fresh read captured after an edit (second read included)", async () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "dm-stale-fresh-multi-"));
    try {
      const capture = createToolExecuteAfterHandler({ state, projectPath: project });
      await capture(
        { tool: "edit", sessionID: "s1", callID: "edit-1", args: { filePath: "target.ts" } } as never,
        { title: "", output: "ok", metadata: undefined } as never,
      );
      const read1 = "target.ts\nbody after edit 1";
      const read2 = "target.ts\nbody after edit 1, read 2";
      await capture(
        { tool: "read", sessionID: "s1", callID: "fresh-1", args: { filePath: "target.ts" } } as never,
        { title: "", output: read1, metadata: undefined } as never,
      );
      await capture(
        { tool: "read", sessionID: "s1", callID: "fresh-2", args: { filePath: "target.ts" } } as never,
        { title: "", output: read2, metadata: undefined } as never,
      );
      expect(state.isFreshReadCall("fresh-1")).toBe(true);
      expect(state.isFreshReadCall("fresh-2")).toBe(true);

      state.requestContentAwareCompression({ keepRecent: 4, summary: "summary text" });
      const msgs: MockMessage[] = [
        mockMessage("user", [{ type: "text", text: "h0" }], "h0"),
        mockMessage("assistant", [{ type: "text", text: "h1" }], "h1"),
        mockMessage("assistant", [{ type: "tool", tool: "read", callID: "fresh-1", state: { status: "completed", input: { path: "target.ts" }, output: read1 } }], "read-1"),
        mockMessage("assistant", [{ type: "tool", tool: "read", callID: "fresh-2", state: { status: "completed", input: { path: "target.ts" }, output: read2 } }], "read-2"),
        ...Array.from({ length: 8 }, (_, i) => mockMessage("assistant", [{ type: "text", text: `filler ${i}` }], `fill-${i}`)),
      ];
      const handler = createMessagesTransformHandler(state, undefined, project, logger as never);
      const output = makeOutput(msgs);
      await handler({} as never, output as never);
      const part = (idx: number) => (output.messages[idx].parts as Record<string, unknown>[]).find((p) => p["type"] === "tool") as Record<string, unknown>;
      expect((part(2)["state"] as Record<string, unknown>)["output"]).toBe(read1);
      expect((part(3)["state"] as Record<string, unknown>)["output"]).toBe(read2);
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
    }
  });

  // 16d4. A NEW edit of the same path makes earlier fresh reads stale again;
  // only reads captured after the new edit stay fresh.
  it("path 4 marks a previously fresh read OUTDATED again after a NEW edit of the same file", async () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "dm-stale-reedit-"));
    try {
      const capture = createToolExecuteAfterHandler({ state, projectPath: project });
      await capture(
        { tool: "edit", sessionID: "s1", callID: "edit-1", args: { filePath: "target.ts" } } as never,
        { title: "", output: "ok", metadata: undefined } as never,
      );
      const read1 = "target.ts\nbody after edit 1";
      await capture(
        { tool: "read", sessionID: "s1", callID: "fresh-1", args: { filePath: "target.ts" } } as never,
        { title: "", output: read1, metadata: undefined } as never,
      );
      expect(state.isFreshReadCall("fresh-1")).toBe(true);

      // New edit of the same file: the earlier read is now stale.
      await capture(
        { tool: "edit", sessionID: "s1", callID: "edit-2", args: { filePath: "target.ts" } } as never,
        { title: "", output: "ok", metadata: undefined } as never,
      );
      expect(state.isFreshReadCall("fresh-1")).toBe(false);

      const read2 = "target.ts\nbody after edit 2";
      await capture(
        { tool: "read", sessionID: "s1", callID: "fresh-2", args: { filePath: "target.ts" } } as never,
        { title: "", output: read2, metadata: undefined } as never,
      );
      expect(state.isFreshReadCall("fresh-2")).toBe(true);

      state.requestContentAwareCompression({ keepRecent: 4, summary: "summary text" });
      const msgs: MockMessage[] = [
        mockMessage("user", [{ type: "text", text: "h0" }], "h0"),
        mockMessage("assistant", [{ type: "text", text: "h1" }], "h1"),
        mockMessage("assistant", [{ type: "tool", tool: "read", callID: "fresh-1", state: { status: "completed", input: { path: "target.ts" }, output: read1 } }], "read-1"),
        mockMessage("assistant", [{ type: "tool", tool: "read", callID: "fresh-2", state: { status: "completed", input: { path: "target.ts" }, output: read2 } }], "read-2"),
        ...Array.from({ length: 8 }, (_, i) => mockMessage("assistant", [{ type: "text", text: `filler ${i}` }], `fill-${i}`)),
      ];
      const handler = createMessagesTransformHandler(state, undefined, project, logger as never);
      const output = makeOutput(msgs);
      await handler({} as never, output as never);
      const part = (idx: number) => (output.messages[idx].parts as Record<string, unknown>[]).find((p) => p["type"] === "tool") as Record<string, unknown>;
      expect((part(2)["state"] as Record<string, unknown>)["output"]).toContain("[OUTDATED — file was edited since this read.");
      expect((part(3)["state"] as Record<string, unknown>)["output"]).toBe(read2);
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
    }
  });

  // 16d5. stale=expand's pre-edit CCR entry must not be picked up by G9 on the
  // next pass (the reviewer measured the old pre-edit content being injected
  // back into the user message at 67% overlap).
  it("stale=expand's pre-edit CCR entry is never auto-restored by G9 on the next pass", async () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "dm-stale-expand-g9-"));
    try {
      const handler = createMessagesTransformHandler(state, undefined, project, logger as never, {
        agent: "general",
        retention: { ...COMPRESSION_DEFAULTS.retention, stale: "expand" },
      });
      state.trackEdit("target.ts");
      state.requestContentAwareCompression({ keepRecent: 4, summary: "summary text" });
      const oldReadOutput = "target.ts\nOrders-Service-a orders.test.json processOrder() 1.2.3 CustomerID " + "detail ".repeat(40);
      const msgs: MockMessage[] = [
        mockMessage("user", [{ type: "text", text: "h0" }], "h0"),
        mockMessage("assistant", [{ type: "text", text: "h1" }], "h1"),
        mockMessage("assistant", [{
          type: "tool", tool: "read", callID: "call-old-expand",
          state: { status: "completed", input: { path: "target.ts" }, output: oldReadOutput },
        }], "old-read-expand"),
        ...Array.from({ length: 8 }, (_, i) => mockMessage("assistant", [{ type: "text", text: `filler ${i}` }], `fill-${i}`)),
        mockMessage("user", [{ type: "text", text: "Orders-Service-a orders.test.json processOrder() 1.2.3 CustomerID status?" }], "user-query"),
      ];
      const output = makeOutput(msgs);
      await handler({} as never, output as never);
      const marked = ((output.messages[2].parts as Record<string, unknown>[]).find((p) => p["type"] === "tool") as Record<string, unknown>)["state"] as Record<string, unknown>;
      expect(marked["output"]).toContain("[OUTDATED — file was edited since this read.");
      expect(state.ccrEntries().some((e) => e.original === oldReadOutput)).toBe(false);

      // G9 opportunity on the next pass: the outdated entry is excluded, so
      // no pre-edit preview is injected into the user message.
      (state as unknown as { _lastProactiveCheck: number })._lastProactiveCheck = 0;
      await handler({} as never, output as never);
      expect(JSON.stringify(output.messages)).not.toContain("[auto-restored");
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
    }
  });

  // 16e. A read output carrying a real 24-hex deep_expand pointer is NOT
  // exempt from stale classification: capture-time summarize caps attach such
  // pointers to oversized reads. The marker guard used to skip them, so
  // pre-edit reads stayed on the wire forever.
  it("path 4 marks a stale read whose output already carries a real 24-hex deep_expand pointer", async () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "dm-stale-marker-"));
    try {
      const handler = createMessagesTransformHandler(state, undefined, project, logger as never, {
        agent: "general",
        retention: { ...COMPRESSION_DEFAULTS.retention, stale: "delete" },
      });
      state.trackEdit("target.ts");
      state.requestContentAwareCompression({ keepRecent: 4, summary: "summary text" });
      const markerHash = "b".repeat(24);
      const readOutput = `target.ts\n[compressed — call deep_expand("${markerHash}") to restore original]`;
      const { messages: msgs, targetIdx } = buildStripTestMessages(
        [{ type: "tool", tool: "read", callID: "call-read-marker", state: { status: "completed", input: { path: "target.ts" }, output: readOutput } }],
        "stale-marker",
      );
      const output = makeOutput(msgs);
      await handler({} as never, output as never);
      const toolPart = (output.messages[targetIdx].parts as Record<string, unknown>[]).find((p) => p["type"] === "tool") as Record<string, unknown>;
      expect((toolPart["state"] as Record<string, unknown>)["output"]).toBe(
        "[OUTDATED — file was edited since this read. Use read to get current content.]",
      );
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
    }
  });

  // 16e2. REAL capture-capped read shape: a >50k code-point read is capped at
  // capture time with a real deep_expand pointer, then the file is edited and
  // context_compress runs. stale=delete and stale=expand must both mark it
  // OUTDATED (the reviewer measured this shape staying 42,579 chars stale).
  it("path 4 marks a REAL capture-capped oversized read OUTDATED under stale=delete", async () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "dm-stale-realcap-del-"));
    try {
      const capture = createToolExecuteAfterHandler({ state, projectPath: project });
      const targetPath = path.join(project, "src", "big.ts");
      const bigReadOutput = `<path>${targetPath}</path>\n<type>file</type>\n<content>\n1: ${"x".repeat(60_000)}\n</content>`;
      const readBag = { title: "", output: bigReadOutput, metadata: undefined };
      await capture(
        { tool: "read", sessionID: "s1", callID: "big-read", args: { filePath: targetPath } } as never,
        readBag as never,
      );
      expect(readBag.output).toContain("deep_expand(");
      expect(readBag.output.length).toBeLessThan(bigReadOutput.length);
      const cappedBeforeEdit = readBag.output;

      state.trackEdit(targetPath, project);
      state.requestContentAwareCompression({ keepRecent: 4, summary: "summary text" });
      const msgs: MockMessage[] = [
        mockMessage("user", [{ type: "text", text: "h0" }], "h0"),
        mockMessage("assistant", [{ type: "text", text: "h1" }], "h1"),
        mockMessage("assistant", [{
          type: "tool", tool: "read", callID: "big-read",
          state: { status: "completed", input: { filePath: targetPath }, output: cappedBeforeEdit },
        }], "big-read-msg"),
        ...Array.from({ length: 9 }, (_, i) => mockMessage("assistant", [{ type: "text", text: `filler ${i}` }], `fill-${i}`)),
      ];
      const handler = createMessagesTransformHandler(state, undefined, project, logger as never, {
        agent: "general",
        retention: { ...COMPRESSION_DEFAULTS.retention, stale: "delete" },
      });
      const output = makeOutput(msgs);
      await handler({} as never, output as never);
      const toolPart = (output.messages[2].parts as Record<string, unknown>[]).find((p) => p["type"] === "tool") as Record<string, unknown>;
      expect((toolPart["state"] as Record<string, unknown>)["output"]).toBe(
        "[OUTDATED — file was edited since this read. Use read to get current content.]",
      );
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
    }
  });

  it("path 4 marks a REAL capture-capped oversized read OUTDATED under stale=expand (both recovery channels)", async () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "dm-stale-realcap-exp-"));
    try {
      const capture = createToolExecuteAfterHandler({ state, projectPath: project });
      const targetPath = path.join(project, "src", "big.ts");
      const bigReadOutput = `<path>${targetPath}</path>\n<type>file</type>\n<content>\n1: ${"x".repeat(60_000)}\n</content>`;
      const readBag = { title: "", output: bigReadOutput, metadata: undefined };
      await capture(
        { tool: "read", sessionID: "s1", callID: "big-read-exp", args: { filePath: targetPath } } as never,
        readBag as never,
      );
      expect(readBag.output).toContain("deep_expand(");
      const cappedBeforeEdit = readBag.output;

      state.trackEdit(targetPath, project);
      state.requestContentAwareCompression({ keepRecent: 4, summary: "summary text" });
      const msgs: MockMessage[] = [
        mockMessage("user", [{ type: "text", text: "h0" }], "h0"),
        mockMessage("assistant", [{ type: "text", text: "h1" }], "h1"),
        mockMessage("assistant", [{
          type: "tool", tool: "read", callID: "big-read-exp",
          state: { status: "completed", input: { filePath: targetPath }, output: cappedBeforeEdit },
        }], "big-read-exp-msg"),
        ...Array.from({ length: 9 }, (_, i) => mockMessage("assistant", [{ type: "text", text: `filler ${i}` }], `fill-${i}`)),
      ];
      const handler = createMessagesTransformHandler(state, undefined, project, logger as never, {
        agent: "general",
        retention: { ...COMPRESSION_DEFAULTS.retention, stale: "expand" },
      });
      const output = makeOutput(msgs);
      await handler({} as never, output as never);
      const toolPart = (output.messages[2].parts as Record<string, unknown>[]).find((p) => p["type"] === "tool") as Record<string, unknown>;
      const marked = (toolPart["state"] as Record<string, unknown>)["output"] as string;
      expect(marked).toContain("[OUTDATED — file was edited since this read.");
      expect(marked).toContain("deep_expand(\"");
      expect(marked).toContain(".tool-outputs");
      const hash = marked.match(/deep_expand\("([0-9a-f]{24})"\)/)?.[1];
      expect(hash).toBeDefined();
      if (!hash) throw new Error("missing deep_expand marker");
      expect(state.ccrGet(hash)?.original).toBe(cappedBeforeEdit);
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
    }
  });

  // 17. TRANSFORM-LEVEL pipeline wiring: messages.transform → runCompressionPipeline
  // → singlePassCompress must really rewrite cleanable-zone old error/duplicate
  // parts, leave the protected tail untouched, and forward retention config.
  const buildPipelineMessages = (): MockMessage[] => {
    const dupOutput = "duplicate output body ".repeat(10);
    return [
      mockMessage("user", [{ type: "text", text: "u0" }], "u0"),
      mockMessage("user", [{ type: "text", text: "u1" }], "u1"),
      mockMessage("assistant", [{ type: "tool", tool: "task", callID: "dup-1", state: { status: "completed", input: { prompt: "same" }, output: dupOutput } }], "dup1"),
      mockMessage("assistant", [{ type: "tool", tool: "task", callID: "dup-2", state: { status: "completed", input: { prompt: "same" }, output: dupOutput } }], "dup2"),
      mockMessage("assistant", [{ type: "tool", tool: "shell", callID: "err-1", state: { status: "error", error: "boom", input: { command: "ls", verboseDump: "y".repeat(500) } } }], "err"),
      ...Array.from({ length: 7 }, (_, i) => mockMessage("assistant", [{ type: "text", text: `filler ${i}` }], `fill-${i}`)),
      mockMessage("assistant", [{ type: "tool", tool: "task", callID: "tail-1", state: { status: "completed", input: { prompt: "tail" }, output: "T".repeat(9000) } }], "tail1"),
      mockMessage("assistant", [{ type: "tool", tool: "task", callID: "tail-2", state: { status: "completed", input: { prompt: "tail" }, output: "T".repeat(9000) } }], "tail2"),
    ];
  };

  it("transform-level pipeline wiring: cleanable-zone old error/duplicate are cleaned through runCompressionPipeline; protected tail stays untouched", async () => {
    const handler = createMessagesTransformHandler(state, undefined, "/tmp", logger as never);
    const output = makeOutput(buildPipelineMessages());
    await handler({} as never, output as never);
    const part = (idx: number) => (output.messages[idx].parts as Record<string, unknown>[]).find((p) => p["type"] === "tool") as Record<string, unknown>;
    // Older duplicate marked, newer verbatim (single-pass through the pipeline).
    expect((part(2)["state"] as Record<string, unknown>)["output"]).toBe("[OUTDATED — superseded by newer identical call]");
    expect(((part(3)["state"] as Record<string, unknown>)["output"] as string)).toContain("duplicate output body");
    // Old error (age 14-4 = 10 >= 4): command kept, verboseDump purged.
    const errInput = (part(4)["state"] as Record<string, unknown>)["input"] as Record<string, unknown>;
    expect(errInput["command"]).toBe("ls");
    expect(errInput["verboseDump"]).toBeUndefined();
    // Protected ~4000-token tail: identical tail duplicates untouched.
    for (const idx of [12, 13]) {
      expect((part(idx)["state"] as Record<string, unknown>)["output"]).toBe("T".repeat(9000));
    }
  });

  it("transform-level pipeline wiring: retention is forwarded (stale=keep disables duplicate marking) while boundary-② error purge still runs", async () => {
    const keepState = createPluginState();
    const handler = createMessagesTransformHandler(keepState, undefined, "/tmp", logger as never, {
      agent: "general",
      retention: { ...COMPRESSION_DEFAULTS.retention, stale: "keep" },
    });
    const output = makeOutput(buildPipelineMessages());
    await handler({} as never, output as never);
    const part = (idx: number) => (output.messages[idx].parts as Record<string, unknown>[]).find((p) => p["type"] === "tool") as Record<string, unknown>;
    expect(((part(2)["state"] as Record<string, unknown>)["output"] as string)).toContain("duplicate output body");
    expect(((part(3)["state"] as Record<string, unknown>)["output"] as string)).toContain("duplicate output body");
    const errInput = (part(4)["state"] as Record<string, unknown>)["input"] as Record<string, unknown>;
    expect(errInput["verboseDump"]).toBeUndefined();
  });
});
