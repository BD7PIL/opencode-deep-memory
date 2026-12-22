import { describe, it, expect } from "vitest";
import { createPluginState } from "../../src/hooks/shared-state.js";
import { CCR_TTL_MS } from "../../src/compress/ccr.js";

describe("PluginState (compression-layer surface after the memory strip)", () => {
  it("records and resolves model fallback chain", () => {
    const state = createPluginState();
    expect(state.bestModel()).toBeUndefined();
    state.recordFallbackModel({ providerID: "p", modelID: "fallback" });
    expect(state.bestModel()).toEqual({ providerID: "p", modelID: "fallback" });
    state.recordModel("s1", { providerID: "p", modelID: "primary" });
    expect(state.projectModel()).toEqual({ providerID: "p", modelID: "primary" });
    expect(state.bestModel()).toEqual({ providerID: "p", modelID: "primary" });
  });

  it("forgetAgent drops the agent+model of that session; spawned marks are per-ID", () => {
    const state = createPluginState();
    state.recordAgent("s1", "build");
    state.recordModel("s1", { providerID: "p", modelID: "m" });
    state.markSubSessionSpawned("sub-1");
    state.forgetAgent("s1");
    expect(state.agentOf("s1")).toBeUndefined();
    expect(state.modelOf("s1")).toBeUndefined();
    // forgetAgent(s1) only clears s1's own spawned mark, never another ID's.
    expect(state.isSpawnedSubSession("sub-1")).toBe(true);
    state.forgetAgent("sub-1");
    expect(state.isSpawnedSubSession("sub-1")).toBe(false);
  });

  it("tracks edits for stale detection", () => {
    const state = createPluginState();
    state.trackEdit("src/a.ts");
    state.trackEdit("");
    expect(state.getRecentEdits()).toEqual(["src/a.ts"]);
  });

  it("consumeRecentEdit clears only the capture-time PENDING marker — full edit set stays for path 4", () => {
    const state = createPluginState();
    state.trackEdit("src/a.ts");
    state.trackEdit("index.ts");
    expect(state.getPendingRecentEdits()).toEqual(["src/a.ts", "index.ts"]);
    // Relative edit ref resolves against the project root.
    expect(state.consumeRecentEdit("/abs/proj/src/a.ts", "/abs/proj")).toBe(true);
    // Full set KEPT (path 4 stale marking reads getRecentEdits); pending cleared.
    expect(state.getRecentEdits()).toEqual(["src/a.ts", "index.ts"]);
    expect(state.getPendingRecentEdits()).toEqual(["index.ts"]);
    // Repeated consume is a no-op; bare filename does NOT match a nested path.
    expect(state.consumeRecentEdit("/abs/proj/src/a.ts", "/abs/proj")).toBe(false);
    expect(state.consumeRecentEdit("/abs/proj/nested-index.ts", "/abs/proj")).toBe(false);
    expect(state.consumeRecentEdit("")).toBe(false);
    // A new edit re-arms the pending marker for capture-time stale detection.
    state.trackEdit("src/a.ts");
    expect(state.getPendingRecentEdits()).toEqual(expect.arrayContaining(["src/a.ts", "index.ts"]));
  });

  it("fresh-read call markers invalidate on a new edit of the same path (resolved via projectPath)", () => {
    const state = createPluginState();
    state.trackEdit("src/a.ts", "/abs/proj");
    state.trackEdit("src/b.ts", "/abs/proj");
    state.markFreshReadCall("call-a", "src/a.ts");
    state.markFreshReadCall("call-b", "src/b.ts");
    state.markFreshReadCall(undefined, "src/a.ts"); // no callID → ignored
    state.markFreshReadCall("call-no-ref", undefined); // no ref → ignored
    expect(state.isFreshReadCall("call-a")).toBe(true);
    expect(state.isFreshReadCall("call-b")).toBe(true);
    expect(state.isFreshReadCall(undefined)).toBe(false);

    // Absolute-path new edit of the same file still invalidates the marker
    // stored against the relative ref (both resolve through projectPath).
    state.trackEdit("/abs/proj/src/a.ts", "/abs/proj");
    expect(state.isFreshReadCall("call-a")).toBe(false);
    expect(state.isFreshReadCall("call-b")).toBe(true);
  });

  it("pending content-aware compression resolves inline summaries immediately", async () => {
    const state = createPluginState();
    state.requestContentAwareCompression({ keepRecent: 4, summary: "keep this" });
    const req = await state.resolveContentAwareCompression({
      session: { messages: async () => ({ data: [] }) },
    });
    expect(req).toEqual({ keepRecent: 4, summary: "keep this" });
    // one-shot: consumed
    const again = await state.resolveContentAwareCompression({
      session: { messages: async () => ({ data: [] }) },
    });
    expect(again).toBeUndefined();
  });

  it("empty-summary request WITHOUT subSessionID resolves on the next turn (no-client / agent-missing fallback)", async () => {
    const state = createPluginState();
    state.requestContentAwareCompression({ keepRecent: 4, summary: "" });
    const req = await state.resolveContentAwareCompression({
      session: { messages: async () => ({ data: [] }) },
    });
    // Previously fell through both branches and stayed pending forever.
    expect(req).toEqual({ keepRecent: 4, summary: "" });
    expect(await state.resolveContentAwareCompression({
      session: { messages: async () => ({ data: [] }) },
    })).toBeUndefined(); // one-shot consumed
  });

  it("sub-session summary resolution times out after 5 minutes — boundary pinned on BOTH sides", async () => {
    const client = { session: { messages: async () => ({ data: [] }) } };
    const setAge = (state: ReturnType<typeof createPluginState>, ms: number) => {
      const anyState = state as unknown as { _pendingContentAwareCompression: { requestedAt: number } | undefined };
      if (anyState._pendingContentAwareCompression) anyState._pendingContentAwareCompression.requestedAt = Date.now() - ms;
    };

    // 4 minutes (< 300_000): still pending, NOT timed out.
    const alive = createPluginState();
    alive.requestContentAwareCompression({ keepRecent: 4, summary: "", subSessionID: "sub-1" });
    setAge(alive, 240_000);
    expect(await alive.resolveContentAwareCompression(client)).toBeUndefined();
    expect(alive.consumeCompressionTimedOut()).toBe(false);

    // 300.5 seconds (just past the 300_000 threshold): consumed + flagged.
    const expired = createPluginState();
    expired.requestContentAwareCompression({ keepRecent: 4, summary: "", subSessionID: "sub-1" });
    setAge(expired, 300_500);
    expect(await expired.resolveContentAwareCompression(client)).toBeUndefined();
    expect(expired.consumeCompressionTimedOut()).toBe(true);
    expect(expired.consumeCompressionTimedOut()).toBe(false);
  });

  it("CCR store/get round-trips and entries expire", async () => {
    const state = createPluginState();
    state.ccStore("h1", { hash: "h1", original: "orig", compressed: "comp", createdAt: Date.now() });
    expect(state.ccrGet("h1")?.original).toBe("orig");
    state.ccStore("old", { hash: "old", original: "o", compressed: "c", createdAt: Date.now() - 600_000 });
    const entries = state.ccrEntries().map((e) => e.hash);
    expect(entries).toContain("h1");
    expect(entries).not.toContain("old");
  });

  it("CCR lazy sweep: 5–30min entries survive for deep_expand (30min TTL), past-30min evicted", () => {
    const state = createPluginState();
    const now = Date.now();
    // First ccStore triggers the initial sweep (lastCleanup 0); insert the old
    // entries AFTER it so the NEXT sweep decides their fate.
    state.ccStore("seed", { hash: "seed", original: "s", compressed: "c", createdAt: now });
    state.ccStore("old40", { hash: "old40", original: "40min", compressed: "c", createdAt: now - 2_400_000 });
    state.ccStore("old10", { hash: "old10", original: "10min", compressed: "c", createdAt: now - 600_000 });
    state.ccStore("fresh", { hash: "fresh", original: "fresh", compressed: "c", createdAt: now });

    // Bypass the 30s throttle to force the lazy sweep now.
    (state as unknown as { _lastCCRCleanup: number })._lastCCRCleanup = 0;
    state.ccStore("trigger", { hash: "trigger", original: "t", compressed: "c", createdAt: now });

    // Sweep TTL is 30min (CCR_TTL_MS): 40-min entry evicted; 10-min SURVIVES
    // (the old 5-min sweep would have destroyed it while the TTL promised 30).
    expect(state.ccrGet("old40")).toBeUndefined();
    expect(state.ccrGet("old10")?.original).toBe("10min");
    expect(state.ccrGet("fresh")?.original).toBe("fresh");
    // G9's 5-min recency window != retrieval TTL: old10 is hidden from
    // ccrEntries() yet still retrievable via ccrGet (deep_expand).
    expect(state.ccrEntries().map((e) => e.hash)).not.toContain("old10");
    expect(state.ccrEntries().map((e) => e.hash)).toContain("fresh");
  });

  it("CCR sweep TTL is exactly CCR_TTL_MS (shared constant) — boundary pinned on both sides", () => {
    // The sweep must reuse ccr.ts's CCR_TTL_MS, not a drifting literal: a
    // 15-min threshold would pass the 10-min/40-min test above while silently
    // destroying entries deep_expand still promises. Entries 5s inside/outside
    // the constant pin the boundary.
    expect(CCR_TTL_MS).toBe(30 * 60 * 1000);
    const state = createPluginState();
    const now = Date.now();
    state.ccStore("seed", { hash: "seed", original: "s", compressed: "c", createdAt: now });
    state.ccStore("just-under", { hash: "just-under", original: "u", compressed: "c", createdAt: now - (CCR_TTL_MS - 5_000) });
    state.ccStore("just-over", { hash: "just-over", original: "o", compressed: "c", createdAt: now - (CCR_TTL_MS + 5_000) });
    (state as unknown as { _lastCCRCleanup: number })._lastCCRCleanup = 0;
    state.ccStore("trigger", { hash: "trigger", original: "t", compressed: "c", createdAt: now });

    expect(state.ccrGet("just-under")?.original).toBe("u");
    expect(state.ccrGet("just-over")).toBeUndefined();
  });
});
