/**
 * Compression-injection branch (messages.transform) + maybeProactiveExpand
 * direct tests — batch 0.15.1 (plan items P3-15, P3-16).
 *
 * The `compressReq` block in messages-transform.ts had zero coverage before
 * this file: summary-block insertion, the keepRecent cutoff, and assistant
 * text compression in the compressed zone all ride the
 * requestContentAwareCompression state API.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { createMessagesTransformHandler } from "../../src/hooks/messages-transform.js";
import { maybeProactiveExpand } from "../../src/compress/proactive-expand.js";
import { createPluginState, type PluginState } from "../../src/hooks/shared-state.js";
import { ccrStore } from "../../src/compress/ccr.js";

interface MockMessage {
  info: { id: string; role: string; time: { created: number } };
  parts: unknown[];
}

const mockMessage = (role: string, parts: unknown[], id?: string): MockMessage => ({
  info: { id: id ?? `m-${Math.random().toString(36).slice(2)}`, role, time: { created: 0 } },
  parts,
});

function buildMessages(count: number, make: (i: number) => MockMessage): MockMessage[] {
  return Array.from({ length: count }, (_, i) => make(i));
}

describe("messages.transform — content-aware compression branch", () => {
  let state: PluginState;

  beforeEach(() => {
    state = createPluginState();
  });

  it("injects the [compressed-block] summary as an assistant message at the cutoff", async () => {
    // 3 protected head + 8 mid + 5 tail = 16; keepRecent 5 → cutoff = 11.
    const messages = buildMessages(16, (i) => {
      if (i < 2) return mockMessage("user", [{ type: "text", text: `head user ${i}` }], `h${i}`);
      return mockMessage("assistant", [{ type: "text", text: `filler ${i}` }], `f${i}`);
    });

    state.requestContentAwareCompression({ keepRecent: 5, summary: "PROJECT DECISION: use bun runtime" });
    const handler = createMessagesTransformHandler(state, undefined, "/tmp/dm-cib", undefined);
    await handler({}, { messages } as never);

    const blockIdx = messages.findIndex((m) =>
      JSON.stringify(m.parts).includes("[compressed-block:"),
    );
    expect(blockIdx).toBeGreaterThan(0);
    expect(blockIdx).toBeLessThanOrEqual(11);
    const block = JSON.stringify(messages[blockIdx].parts);
    expect(block).toContain("PROJECT DECISION: use bun runtime");
    expect(messages[blockIdx].info.role).toBe("assistant");
  });

  it("assistant text in the compressed zone is replaced by a deep_expand marker; text with deep_expand is skipped", async () => {
    // head(2) + old assistant(1) + old assistant carrying a marker(1) + fillers = 16
    const markerHash = "a".repeat(24); // full pointer form deep_expand("<24-hex>")
    const messages = buildMessages(16, (i) => {
      if (i === 2) return mockMessage("assistant", [{ type: "text", text: "old reasoning that should be compressed away" }], "old-1");
      if (i === 3) return mockMessage("assistant", [{ type: "text", text: `already markered — call deep_expand("${markerHash}") to restore` }], "old-2");
      if (i < 2) return mockMessage("user", [{ type: "text", text: `head ${i}` }], `h${i}`);
      return mockMessage("assistant", [{ type: "text", text: `filler ${i}` }], `f${i}`);
    });

    state.requestContentAwareCompression({ keepRecent: 5, summary: "S" });
    const handler = createMessagesTransformHandler(state, undefined, "/tmp/dm-cib", undefined);
    await handler({}, { messages } as never);

    const old1 = JSON.stringify(messages.find((m) => m.info.id === "old-1")!.parts);
    expect(old1).toContain("deep_expand(");
    expect(old1).not.toContain("old reasoning that should be compressed away");
    // The already-markered message keeps its original text untouched.
    const old2 = (messages.find((m) => m.info.id === "old-2")!.parts as Array<{ text: string }>)[0];
    expect(old2.text).toContain(`deep_expand("${markerHash}")`);
  });

  it("assistant text merely MENTIONING deep_expand( is still compressed — only the full 24-hex pointer skips", async () => {
    const messages = buildMessages(16, (i) => {
      if (i === 2) return mockMessage("assistant", [{ type: "text", text: 'prose mentions deep_expand("abc") and deep_expand(hash) but is not a marker' }], "mention-1");
      if (i < 2) return mockMessage("user", [{ type: "text", text: `head ${i}` }], `h${i}`);
      return mockMessage("assistant", [{ type: "text", text: `filler ${i}` }], `f${i}`);
    });
    state.requestContentAwareCompression({ keepRecent: 5, summary: "S" });
    const handler = createMessagesTransformHandler(state, undefined, "/tmp/dm-cib", undefined);
    await handler({}, { messages } as never);
    const part = (messages.find((m) => m.info.id === "mention-1")?.parts[0]) as { text: string } | undefined;
    expect(part?.text).toContain('[compressed — call deep_expand("');
    expect(part?.text).not.toContain("prose mentions");
  });

  it("old tool output merely MENTIONING deep_expand( is still stale-marked (path 4 guard needs the full pointer)", async () => {
    state.trackEdit("target.ts");
    const messages = buildMessages(16, (i) => {
      if (i === 2) {
        return mockMessage("assistant", [{
          type: "tool", tool: "read", callID: "mention-tool",
          state: { status: "completed", input: { path: "target.ts" }, output: 'target.ts\nnotes mention deep_expand("abc") in prose' },
        }], "mention-tool-msg");
      }
      if (i < 2) return mockMessage("user", [{ type: "text", text: `head ${i}` }], `h${i}`);
      return mockMessage("assistant", [{ type: "text", text: `filler ${i}` }], `f${i}`);
    });
    state.requestContentAwareCompression({ keepRecent: 5, summary: "S" });
    const handler = createMessagesTransformHandler(state, undefined, "/tmp/dm-cib", undefined, {
      agent: "general",
      retention: { transient: "expand", stale: "delete", summarize: "expand", preserve: "keep" },
    });
    await handler({}, { messages } as never);
    const part = (messages.find((m) => m.info.id === "mention-tool-msg")?.parts[0]) as { state: { output: string } } | undefined;
    expect(part?.state.output).toContain("[OUTDATED — file was edited since this read.");
  });

  it("keepRecent boundary: messages in the protected tail are never compressed", async () => {
    const tailText = "TAILPROTECTED reasoning content";
    const messages = buildMessages(16, (i) => {
      if (i < 2) return mockMessage("user", [{ type: "text", text: `head ${i}` }], `h${i}`);
      if (i >= 12) return mockMessage("assistant", [{ type: "text", text: tailText + " " + i }], `t${i}`);
      return mockMessage("assistant", [{ type: "text", text: `old filler ${i}` }], `o${i}`);
    });

    state.requestContentAwareCompression({ keepRecent: 5, summary: "S" });
    const handler = createMessagesTransformHandler(state, undefined, "/tmp/dm-cib", undefined);
    await handler({}, { messages } as never);

    // The summary splice shifts indices by 1, so the protected tail now starts
    // at 12; assert on identity so we never depend on the shift.
    const tailMsgs = messages.filter((m) => typeof m.info?.id === "string" && m.info.id.startsWith("t"));
    expect(tailMsgs).toHaveLength(4);
    for (const m of tailMsgs) {
      const parts = JSON.stringify(m.parts);
      expect(parts).toContain(tailText);
      expect(parts).not.toContain("[compressed — call deep_expand");
    }
  });

  it("transient tool outputs in the compressed zone are NOT rewritten (A-plan: capping happens at tool.execute.after)", async () => {
    const bigOutput = Array.from({ length: 60 }, (_, i) => `line ${i} of bash noise`).join("\n");
    const messages = buildMessages(16, (i) => {
      if (i === 3) {
        return mockMessage("assistant", [{
          type: "tool",
          tool: "bash",
          state: { status: "completed", output: bigOutput },
        }], "tool-old");
      }
      if (i < 2) return mockMessage("user", [{ type: "text", text: `head ${i}` }], `h${i}`);
      return mockMessage("assistant", [{ type: "text", text: `filler ${i}` }], `f${i}`);
    });

    state.requestContentAwareCompression({ keepRecent: 5, summary: "S" });
    const handler = createMessagesTransformHandler(state, undefined, "/tmp/dm-cib", undefined);
    await handler({}, { messages } as never);

    // 0.17 A-plan移位: rewriting already-sent transient output here would break
    // the cache prefix; transient capping is capture-time (tool.execute.after)
    // only, so the compress pass leaves the old output byte-identical.
    const toolPart = (messages.find((m) => m.info.id === "tool-old")!.parts as Array<{ state: { output: string } }>)[0];
    expect(toolPart.state.output).toBe(bigOutput);
  });

  it("no pending request → handler leaves messages structurally untouched (idempotent denoise still allowed)", async () => {
    const messages = buildMessages(16, (i) =>
      i < 2
        ? mockMessage("user", [{ type: "text", text: `head ${i}` }], `h${i}`)
        : mockMessage("assistant", [{ type: "text", text: `filler ${i} with content` }], `f${i}`),
    );
    const before = messages.map((m) => JSON.stringify(m.parts));
    const handler = createMessagesTransformHandler(state, undefined, "/tmp/dm-cib", undefined);
    await handler({}, { messages } as never);
    // No [compressed-block] appears anywhere.
    expect(JSON.stringify(messages)).not.toContain("[compressed-block");
    // Filler text survives (denoise may only strip thinking/system parts).
    for (let i = 2; i < 16; i++) {
      expect(JSON.stringify(messages[i].parts)).toContain(`filler ${i}`);
    }
    expect(before.length).toBe(16);
  });
});

describe("maybeProactiveExpand (direct)", () => {
  let state: PluginState;

  beforeEach(() => {
    state = createPluginState();
  });

  function toolMsgWithOutput(id: string, output: string): MockMessage {
    return mockMessage("assistant", [{
      type: "tool",
      tool: "bash",
      state: { status: "completed", output },
    }], id);
  }

  it("restores into the TARGET user message (last user message carrying text) and leaves compressed history untouched", async () => {
    // Entity extraction only recognizes file names / func() / versions /
    // PascalCase — so both sides must carry the same such tokens.
    const original = "The Postgres-Migration for orders.test.json needs CustomerID index v1.2.3, migrateDb() uses deploy.sh — Postgres-Migration orders.test.json CustomerID " + "detail ".repeat(40);
    const compressed = "[compressed output]\ndeep_expand call available";
    const hash = ccrStore(state, original, compressed, "bash");
    const messages = [
      toolMsgWithOutput("t1", compressed + `\n[compressed — call deep_expand("${hash}") to restore original]`),
      mockMessage("user", [{ type: "text", text: "Postgres-Migration orders.test.json CustomerID migrateDb() status?" }]),
    ];

    const restored = await maybeProactiveExpand(state, messages as never);
    expect(restored).toBe(1);

    // CACHE DISCIPLINE: the compressed tool output sits mid-history, so
    // annotating it in place would invalidate every message after it — up to the
    // whole conversation — to inject at most 3 KB. It must stay untouched.
    const toolOut = (messages[0].parts as Array<{ state: { output: string } }>)[0].state.output;
    expect(toolOut).not.toContain("[auto-restored");

    // The restoration rides the tail instead, where the only bytes that must be
    // prefilled are the bytes actually added.
    const userText = (messages[1].parts as Array<{ text?: string }>)
      .map((part) => part.text ?? "")
      .join("\n");
    expect(userText).toContain("[auto-restored");
    expect(userText).toContain(`[auto-restored:${hash}]`);
    expect(userText).toContain("CustomerID");
  });

  it("is idempotent: a pass that finds the marker already present adds nothing", async () => {
    // The transform runs once per request inside a tool loop, so a repeated
    // pass must not duplicate the annotation and churn the tail it protects.
    const original = "The Postgres-Migration for orders.test.json needs CustomerID index v1.2.3, migrateDb() uses deploy.sh — Postgres-Migration orders.test.json CustomerID " + "detail ".repeat(40);
    const compressed = "[compressed output]\ndeep_expand call available";
    const hash = ccrStore(state, original, compressed, "bash");
    const messages = [
      toolMsgWithOutput("t1", compressed + `\n[compressed — call deep_expand("${hash}") to restore original]`),
      mockMessage("user", [{ type: "text", text: "Postgres-Migration orders.test.json CustomerID migrateDb() status?" }]),
    ];

    expect(await maybeProactiveExpand(state, messages as never)).toBe(1);
    const snapshot = JSON.stringify(messages);

    // A fresh state has no throttle recorded, so this pass really does reach the
    // marker check (otherwise the 3s throttle would mask the guard).
    const unthrottled = createPluginState();
    ccrStore(unthrottled, original, compressed, "bash");
    expect(await maybeProactiveExpand(unthrottled, messages as never)).toBe(0);
    expect(JSON.stringify(messages)).toBe(snapshot);
  });

  it("per-(message,hash) marker: one pass appends up to 2 different-hash annotations to the SAME user message; a later pass can add more", async () => {
    const mkOriginal = (n: string) =>
      `The Orders-Service-${n} for orders.test.json needs CustomerID v1.2.3, processOrder() — Orders-Service-${n} orders.test.json CustomerID ` + "detail ".repeat(40);
    const hashA = ccrStore(state, mkOriginal("a"), "[compressed]", "bash");
    const hashB = ccrStore(state, mkOriginal("b"), "[compressed]", "bash");
    const query = "Orders-Service-a Orders-Service-b Orders-Service-c orders.test.json processOrder() CustomerID v1.2.3 status?";
    const messages = [
      toolMsgWithOutput("t-a", `[compressed — call deep_expand("${hashA}") to restore original]`),
      toolMsgWithOutput("t-b", `[compressed — call deep_expand("${hashB}") to restore original]`),
      mockMessage("user", [{ type: "text", text: query }]),
    ];
    const restored = await maybeProactiveExpand(state, messages as never);
    expect(restored).toBe(2); // MAX_RESTORES_PER_TURN
    const userParts = messages[2].parts as Array<{ text?: string }>;
    expect(userParts.length).toBe(1 + 2); // same message, TWO different hashes
    const firstLen = userParts.length;
    const firstTexts = userParts.map((p) => p.text ?? "").join("\n");
    expect(firstTexts).toContain(`[auto-restored:${hashA}]`);
    expect(firstTexts).toContain(`[auto-restored:${hashB}]`);

    // A later pass (same live state, throttle reset) with a newly matched CCR
    // entry appends ANOTHER annotation to the SAME message. C's overlap
    // (3/7) is LOWER than A/B (5/7): without the pre-slice filter of
    // already-annotated hashes, top-2 would pick A/B again, both fail the
    // marker check and C would be starved forever (restored=0).
    (state as unknown as { _lastProactiveCheck: number })._lastProactiveCheck = 0;
    const originalC = "The Orders-Service-c for orders.test.json processOrder() — Orders-Service-c orders.test.json " + "detail ".repeat(40);
    const hashC = ccrStore(state, originalC, "[compressed]", "bash");
    const restored2 = await maybeProactiveExpand(state, messages as never);
    expect(restored2).toBe(1);
    const userParts2 = messages[2].parts as Array<{ text?: string }>;
    expect(userParts2.length).toBe(firstLen + 1);
    expect(userParts2.map((p) => p.text ?? "").join("\n")).toContain(`[auto-restored:${hashC}]`);
  });

  it("FIXED CCR state with 3 matches drains the 2-per-pass quota across passes (pass1=2, pass2=1, pass3=0)", async () => {
    // No new CCR entry and no message change between passes: the 3rd match
    // (quota-leftover) is appended on pass 2 once the throttle expires.
    const mkOriginal = (n: string) =>
      `The Orders-Service-${n} for orders.test.json needs CustomerID v1.2.3, processOrder() — Orders-Service-${n} orders.test.json CustomerID ` + "detail ".repeat(40);
    const hashA = ccrStore(state, mkOriginal("a"), "[compressed]", "bash");
    const hashB = ccrStore(state, mkOriginal("b"), "[compressed]", "bash");
    // C's overlap (3/7) is lower than A/B (5/7) so it falls outside pass 1's top-2.
    const hashC = ccrStore(state, "The Orders-Service-c for orders.test.json processOrder() — Orders-Service-c orders.test.json " + "detail ".repeat(40), "[compressed]", "bash");
    const query = "Orders-Service-a Orders-Service-b Orders-Service-c orders.test.json processOrder() CustomerID v1.2.3 status?";
    const messages = [
      toolMsgWithOutput("t-a", `[compressed — call deep_expand("${hashA}") to restore original]`),
      toolMsgWithOutput("t-b", `[compressed — call deep_expand("${hashB}") to restore original]`),
      mockMessage("user", [{ type: "text", text: query }]),
    ];
    const userParts = () => messages[2].parts as Array<{ text?: string }>;
    const textOf = () => userParts().map((p) => p.text ?? "").join("\n");
    const unthrottle = () => {
      (state as unknown as { _lastProactiveCheck: number })._lastProactiveCheck = 0;
    };

    expect(await maybeProactiveExpand(state, messages as never)).toBe(2);
    expect(userParts().length).toBe(3);
    expect(textOf()).not.toContain(`[auto-restored:${hashC}]`);

    unthrottle();
    expect(await maybeProactiveExpand(state, messages as never)).toBe(1); // quota-leftover C, SAME state
    expect(userParts().length).toBe(4);
    expect(textOf()).toContain(`[auto-restored:${hashC}]`);

    unthrottle();
    const snap = JSON.stringify(messages);
    expect(await maybeProactiveExpand(state, messages as never)).toBe(0); // drained
    expect(JSON.stringify(messages)).toBe(snap);
  });

  it("query extraction ignores appended previews: fixed-state quota still drains the threshold match C", async () => {
    // Reviewer probe1: pass1 restores B (5/5) and A (5/7); A's preview carries
    // ExtraAlpha/ExtraBeta. If those preview entities enter the query set
    // (size 5 → 7), C's overlap drops 2/5=0.400 → 2/7=0.286 and C is never
    // restored. The query entity set must stay the original user text.
    const query = "Orders-Service-a orders.test.json processOrder() 1.2.3 CustomerID status?";
    const originalA = "Orders-Service-a orders.test.json processOrder() 1.2.3 CustomerID ExtraAlpha ExtraBeta " + "detail ".repeat(30);
    const originalB = "Orders-Service-a orders.test.json processOrder() 1.2.3 CustomerID " + "detail ".repeat(40);
    const originalC = "orders.test.json CustomerID " + "detail ".repeat(40);
    const hashA = ccrStore(state, originalA, "[compressed]", "bash");
    const hashB = ccrStore(state, originalB, "[compressed]", "bash");
    const hashC = ccrStore(state, originalC, "[compressed]", "bash");
    const messages = [
      toolMsgWithOutput("t-a", `[compressed — call deep_expand("${hashA}") to restore original]`),
      toolMsgWithOutput("t-b", `[compressed — call deep_expand("${hashB}") to restore original]`),
      toolMsgWithOutput("t-c", `[compressed — call deep_expand("${hashC}") to restore original]`),
      mockMessage("user", [{ type: "text", text: query }], "u-query"),
    ];
    const userParts = () => messages[3].parts as Array<{ text?: string }>;
    const textOf = () => userParts().map((p) => p.text ?? "").join("\n");
    const unthrottle = () => {
      (state as unknown as { _lastProactiveCheck: number })._lastProactiveCheck = 0;
    };

    expect(await maybeProactiveExpand(state, messages as never)).toBe(2);
    expect(textOf()).toContain(`[auto-restored:${hashA}]`);
    expect(textOf()).toContain(`[auto-restored:${hashB}]`);
    expect(textOf()).not.toContain(`[auto-restored:${hashC}]`); // quota-leftover C

    unthrottle();
    expect(await maybeProactiveExpand(state, messages as never)).toBe(1); // C still matches at 2/5
    expect(textOf()).toContain(`[auto-restored:${hashC}]`);
    expect(userParts().length).toBe(4); // 1 query + 3 annotations

    unthrottle();
    const snap = JSON.stringify(messages);
    expect(await maybeProactiveExpand(state, messages as never)).toBe(0); // fully drained
    expect(JSON.stringify(messages)).toBe(snap);
  });

  it("previews do not expand the query match set: a below-threshold entry is NOT matched on pass 2", async () => {
    // Reviewer probe3: pass1 restores only A; if A's preview entities
    // (ExtraAlpha/ExtraBeta/ExtraGamma) seep into the query set, D's overlap
    // rises 2/8=0.250 → 5/8=0.625 and pass2 appends a pass1-nonmatching D.
    const query = "Orders-Service-a orders.test.json processOrder() 1.2.3 CustomerID status?";
    const originalA = "Orders-Service-a orders.test.json processOrder() 1.2.3 CustomerID ExtraAlpha ExtraBeta ExtraGamma " + "detail ".repeat(30);
    const originalD = "orders.test.json CustomerID ExtraAlpha ExtraBeta ExtraGamma " + "detail ".repeat(30);
    const hashA = ccrStore(state, originalA, "[compressed]", "bash");
    const hashD = ccrStore(state, originalD, "[compressed]", "bash");
    const messages = [
      toolMsgWithOutput("t-a", `[compressed — call deep_expand("${hashA}") to restore original]`),
      toolMsgWithOutput("t-d", `[compressed — call deep_expand("${hashD}") to restore original]`),
      mockMessage("user", [{ type: "text", text: query }], "u-query"),
    ];
    const textOf = () => (messages[2].parts as Array<{ text?: string }>).map((p) => p.text ?? "").join("\n");
    const unthrottle = () => {
      (state as unknown as { _lastProactiveCheck: number })._lastProactiveCheck = 0;
    };

    expect(await maybeProactiveExpand(state, messages as never)).toBe(1);
    expect(textOf()).toContain(`[auto-restored:${hashA}]`);
    expect(textOf()).not.toContain(`[auto-restored:${hashD}]`); // 0.250 < 0.4 on original query

    unthrottle();
    expect(await maybeProactiveExpand(state, messages as never)).toBe(0); // fixed query set — D still 0.250
    expect(textOf()).not.toContain(`[auto-restored:${hashD}]`);

    unthrottle();
    const snap = JSON.stringify(messages);
    expect(await maybeProactiveExpand(state, messages as never)).toBe(0);
    expect(JSON.stringify(messages)).toBe(snap);
  });

  it("target user message = last user message carrying text: a trailing attachment-only user message neither receives nor starves annotations", async () => {
    // Previously: filter checked the text-bearing user message (findLatestUserMessage)
    // while annotateLastUserMessage wrote to the trailing parts-only user message —
    // pass 2 saw no markers on the filter target and starved the new match.
    const mkOriginal = (n: string) =>
      `The Orders-Service-${n} for orders.test.json needs CustomerID v1.2.3, processOrder() — Orders-Service-${n} orders.test.json CustomerID ` + "detail ".repeat(40);
    const hashA = ccrStore(state, mkOriginal("a"), "[compressed]", "bash");
    const hashB = ccrStore(state, mkOriginal("b"), "[compressed]", "bash");
    const hashC = ccrStore(state, "The Orders-Service-c for orders.test.json processOrder() — Orders-Service-c orders.test.json " + "detail ".repeat(40), "[compressed]", "bash");
    const query = "Orders-Service-a Orders-Service-b Orders-Service-c orders.test.json processOrder() CustomerID v1.2.3 status?";
    const messages = [
      toolMsgWithOutput("t-a", `[compressed — call deep_expand("${hashA}") to restore original]`),
      toolMsgWithOutput("t-b", `[compressed — call deep_expand("${hashB}") to restore original]`),
      mockMessage("user", [{ type: "text", text: query }], "u-text"),
      mockMessage("user", [{ type: "image", data: "attachment-only" }], "u-attach"),
    ];
    const uTextParts = () => messages[2].parts as Array<{ text?: string }>;
    const uAttachParts = () => messages[3].parts as Array<{ type?: string; text?: string }>;
    const unthrottle = () => {
      (state as unknown as { _lastProactiveCheck: number })._lastProactiveCheck = 0;
    };

    expect(await maybeProactiveExpand(state, messages as never)).toBe(2);
    expect(uTextParts().length).toBe(3); // A + B landed on the TEXT message
    expect(uAttachParts().length).toBe(1); // trailing attachment-only message untouched
    expect(uAttachParts()[0].type).toBe("image");

    unthrottle();
    expect(await maybeProactiveExpand(state, messages as never)).toBe(1); // C appended (same target)
    expect(uTextParts().length).toBe(4);
    expect(uTextParts().map((p) => p.text ?? "").join("\n")).toContain(`[auto-restored:${hashC}]`);
    expect(uAttachParts().length).toBe(1);
  });

  it("preview truncation is code-point safe: a 3000-boundary emoji is not split into a lone surrogate", async () => {
    const tokens = "Postgres-Migration orders.test.json CustomerID migrateDb() v1.2.3 ";
    const tokensLen = Array.from(tokens).length;
    // 2999 code points of ASCII, then an emoji straddling the 3000 boundary
    // that a naive UTF-16 .slice(0, 3000) would cut in half.
    const original = tokens + "x".repeat(2999 - tokensLen) + "😀" + "y".repeat(100);
    expect(Array.from(original).length).toBeGreaterThan(3000);
    const hash = ccrStore(state, original, "[compressed]", "bash");
    const messages = [
      toolMsgWithOutput("t1", `[compressed — call deep_expand("${hash}") to restore original]`),
      mockMessage("user", [{ type: "text", text: "Postgres-Migration orders.test.json CustomerID migrateDb() status?" }]),
    ];
    expect(await maybeProactiveExpand(state, messages as never)).toBe(1);
    const userText = (messages[1].parts as Array<{ text?: string }>).map((p) => p.text ?? "").join("\n");
    expect(userText).toContain("truncated at 3K chars");
    expect(Buffer.from(userText, "utf8").toString("utf8")).toBe(userText); // no lone surrogate
  });

  it("never auto-restores stale=expand outdated CCR entries (excluded from G9 candidates, still retrievable)", async () => {
    const original = "Orders-Service-a orders.test.json processOrder() 1.2.3 CustomerID " + "detail ".repeat(40);
    const hash = ccrStore(state, original, "[outdated original]", "read", undefined, { outdated: true });
    // deep_expand retrieval still works (ccrGet unchanged)…
    expect(state.ccrGet(hash)?.original).toBe(original);
    // …but G9's candidate list excludes the pre-edit original.
    expect(state.ccrEntries().some((e) => e.hash === hash)).toBe(false);
    const messages = [
      toolMsgWithOutput("t-old", `[OUTDATED — deep_expand("${hash}") restores the original pre-edit content.]`),
      mockMessage("user", [{ type: "text", text: "Orders-Service-a orders.test.json processOrder() 1.2.3 CustomerID status?" }]),
    ];
    expect(await maybeProactiveExpand(state, messages as never)).toBe(0);
    const serialized = JSON.stringify(messages);
    expect(serialized).not.toContain("[auto-restored");
    expect(serialized).not.toContain(original);
  });

  it("below-threshold overlap restores nothing", async () => {
    const original = "The Kubernetes-Cluster for node-pools.yaml needs TerraformDeploy v2.0.0, provisionCluster() uses helm.sh — Kubernetes-Cluster node-pools.yaml TerraformDeploy " + "fill ".repeat(50);
    const hash = ccrStore(state, original, "[compressed]", "bash");
    const messages = [
      toolMsgWithOutput("t1", `[compressed — call deep_expand("${hash}") to restore original]`),
      mockMessage("user", [{ type: "text", text: "Postgres-Migration orders.test.json status?" }]),
    ];
    const restored = await maybeProactiveExpand(state, messages as never);
    expect(restored).toBe(0);
    expect((messages[0].parts as Array<{ state: { output: string } }>)[0].state.output).not.toContain("auto-restored");
  });

  it("throttled: a second call within the throttle window is a no-op", async () => {
    const original = "The Redis-Config for cache.json needs MaxmemoryPolicy v3.0.0, evictKeys() uses ttl.cfg — Redis-Config cache.json MaxmemoryPolicy " + "pad ".repeat(40);
    const hash = ccrStore(state, original, "[compressed]", "bash");
    const mk = () => [
      toolMsgWithOutput("t1", `[compressed — call deep_expand("${hash}") to restore original]`),
      mockMessage("user", [{ type: "text", text: "Redis-Config cache.json evictKeys() status?" }]),
    ];
    const first = await maybeProactiveExpand(state, mk() as never);
    const second = await maybeProactiveExpand(state, mk() as never);
    expect(first + second).toBeLessThanOrEqual(2);
    // At least the second call must have been throttled (0), or the first was.
    expect(first === 0 || second === 0).toBe(true);
  });

  it("tiny originals (<200 chars) are skipped", async () => {
    const hash = ccrStore(state, "Redis-Config cache.json", "[c]", "bash");
    const messages = [
      toolMsgWithOutput("t1", `[compressed — call deep_expand("${hash}")]`),
      mockMessage("user", [{ type: "text", text: "Redis-Config cache.json?" }]),
    ];
    expect(await maybeProactiveExpand(state, messages as never)).toBe(0);
  });

  it("no user message → 0", async () => {
    expect(await maybeProactiveExpand(state, [mockMessage("assistant", [{ type: "text", text: "hi there friend" }])] as never)).toBe(0);
  });

  it("restores at most 2 entries per turn", async () => {
    const mkOriginal = (n: string) =>
      `The Orders-Service-${n} for orders.test.json needs CustomerID v1.2.3, processOrder() — Orders-Service-${n} orders.test.json CustomerID ` + "detail ".repeat(40);
    const messages: MockMessage[] = [];
    for (const n of ["a", "b", "c"]) {
      const hash = ccrStore(state, mkOriginal(n), "[compressed]", "bash");
      messages.push(toolMsgWithOutput(`t-${n}`, `[compressed — call deep_expand("${hash}") to restore original]`));
    }
    messages.push(mockMessage("user", [{ type: "text", text: "Orders-Service-a orders.test.json processOrder() status?" }]));
    const restored = await maybeProactiveExpand(state, messages as never);
    expect(restored).toBeLessThanOrEqual(2);
  });
});
