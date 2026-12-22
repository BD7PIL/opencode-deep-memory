/**
 * Wire-pairing regression — 2026-10-27 EL7 incident.
 *
 * History: the O15 stripper used to remove reasoning parts from old assistant
 * messages. When such a message's text was whitespace-only, the strip left
 * [whitespace text, tool part] — the engine's wire conversion drops assistant
 * messages with empty text but still emits their tool results, producing an
 * orphaned `tool` message with no preceding `tool_calls`. DeepSeek rejects the
 * whole request ("Messages with role 'tool' must be a response to a preceding
 * message with 'tool_calls'"); lenient providers accept it, which is why the
 * failure looked model-specific.
 *
 * 0.17 D2 ③: O15 is DEPRECATED — reasoning parts are never stripped on the
 * per-turn path. Consequences locked here:
 *   - [reasoning + whitespace text + tool] messages are wire-safe via the
 *     reasoning part itself and are NOT pinned (no needless byte churn);
 *   - [whitespace text + tool] messages (no reasoning) still get pinned —
 *     the orphan shape remains impossible;
 *   - reasoning survives regardless of whether the text is substantive.
 */
import { describe, it, expect } from "vitest";
import { createMessagesTransformHandler } from "../../src/hooks/messages-transform.js";
import { createPluginState } from "../../src/hooks/shared-state.js";

type Wrap = { info: Record<string, unknown>; parts: Array<Record<string, unknown>> };

function toolPart(callID: string, output: string): Record<string, unknown> {
  return { type: "tool", callID, tool: "shell", state: { status: "completed", input: { command: "ls" }, output } };
}

const WS_TEXT = "\n\n\n";

function build(target: Wrap): Wrap[] {
  const padFn = (i: number): Wrap => ({ info: { role: "user" }, parts: [{ type: "text", text: "padFn " + i }] });
  return [
    padFn(0),
    padFn(1),
    { info: { role: "user" }, parts: [{ type: "text", text: "hi" }] },
    target,
    ...Array.from({ length: 12 }, (_, i) => padFn(2 + i)),
  ];
}

async function transform(messages: Wrap[]): Promise<Wrap[]> {
  const h = createMessagesTransformHandler(
    createPluginState(),
    { session: { messages: async () => ({ data: [] }) }, tui: {}, config: { get: async () => ({ data: undefined }) } } as never,
    "/tmp/wire-pairing-test",
  );
  const output = { messages: messages as never };
  await h({ sessionID: "s" } as never, output as never);
  return output.messages as unknown as Wrap[];
}

function isOrphanShape(m: Wrap): boolean {
  if (m.info.role !== "assistant") return false;
  const hasTool = m.parts.some((p) => p.type === "tool");
  const reasoning = m.parts.some((p) => p.type === "reasoning" || p.type === "thinking");
  const substantiveText = m.parts.some((p) => p.type === "text" && typeof p.text === "string" && p.text.trim() !== "");
  return hasTool && !reasoning && !substantiveText;
}

describe("messages.transform wire-pairing guard (post-O15)", () => {
  it("pins whitespace-text tool messages that have no reasoning part", async () => {
    const out = await transform(
      build({ info: { role: "assistant" }, parts: [{ type: "text", text: WS_TEXT }, toolPart("call-3", "file listing")] }),
    );
    const msg = out.find((m) => m.parts.some((p) => p.type === "tool" && p.callID === "call-3"));
    expect(msg?.parts.some((p) => p.type === "text" && String(p.text).trim() !== "")).toBe(true);
    expect(out.filter(isOrphanShape)).toEqual([]);
  });

  it("keeps reasoning on [reasoning + whitespace text + tool] and does NOT pin it (reasoning keeps it wire-safe)", async () => {
    const out = await transform(
      build({
        info: { role: "assistant" },
        parts: [{ type: "reasoning", text: "thinking" }, { type: "text", text: WS_TEXT }, toolPart("call-1", "file listing")],
      }),
    );
    const bad = out.filter(isOrphanShape);
    expect(bad).toEqual([]);
    const kept = out.find((m) => m.parts.some((p) => p.type === "tool" && p.callID === "call-1"));
    // O15 deprecated: the reasoning part survives…
    expect(kept?.parts.some((p) => p.type === "reasoning")).toBe(true);
    // …and because it is substantive again, the pin does not rewrite the
    // whitespace text into "(tool call)" — no needless mutation of
    // already-sent bytes.
    const textPart = kept?.parts.find((p) => p.type === "text") as { text: string } | undefined;
    expect(textPart?.text).toBe(WS_TEXT);
  });

  it("never strips reasoning, even from messages with substantive text", async () => {
    const out = await transform(
      build({
        info: { role: "assistant" },
        parts: [{ type: "reasoning", text: "thinking" }, { type: "text", text: "Verdict: mapping confirmed." }, toolPart("call-2", "file listing")],
      }),
    );
    const msg = out.find((m) => m.parts.some((p) => p.type === "tool" && p.callID === "call-2"));
    expect(msg?.parts.some((p) => p.type === "reasoning")).toBe(true);
    expect(msg?.parts.some((p) => p.type === "text" && String(p.text).includes("Verdict"))).toBe(true);
  });

  it("leaves whitespace-only assistants without tools intact (nothing to orphan)", async () => {
    const out = await transform(
      build({ info: { role: "assistant" }, parts: [{ type: "reasoning", text: "thinking" }, { type: "text", text: "   \n" }] }),
    );
    const bad = out.filter(isOrphanShape);
    expect(bad).toEqual([]);
    const msg = out.find((m) => m.parts.some((p) => p.type === "reasoning"));
    expect(msg?.parts.some((p) => p.type === "reasoning")).toBe(true);
  });

  it("pins an orphan-shaped tool assistant INSIDE the protected head (first 3 are scanned)", async () => {
    // The pin is declared to scan ALL messages including the protected head
    // (the live 2026-10-27 orphan sat inside first-3). Restricting the pin
    // loop to i >= PROTECTED_HEAD must fail this test.
    const padFn = (i: number): Wrap => ({ info: { role: "user" }, parts: [{ type: "text", text: "padFn " + i }] });
    const msgs: Wrap[] = [
      { info: { role: "user" }, parts: [{ type: "text", text: "u0" }] },
      { info: { role: "assistant" }, parts: [{ type: "text", text: WS_TEXT }, toolPart("call-head", "file listing")] }, // index 1 ∈ protected head
      { info: { role: "user" }, parts: [{ type: "text", text: "hi" }] },
      ...Array.from({ length: 12 }, (_, i) => padFn(2 + i)),
    ];
    const out = await transform(msgs);
    const msg = out.find((m) => m.parts.some((p) => p.type === "tool" && p.callID === "call-head"));
    expect(msg?.parts.some((p) => p.type === "text" && p.text === "(tool call)")).toBe(true);
    expect(out.filter(isOrphanShape)).toEqual([]);
  });
});
