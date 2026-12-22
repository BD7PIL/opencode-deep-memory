import { describe, it, expect, beforeEach } from "vitest";
import { createPluginState } from "../../src/hooks/shared-state.js";

/**
 * Regression (historic): opencode-deep-memory infinite toast cascade.
 *
 * Root cause — in the since-DELETED idle-consolidation memory layer: the idle
 * handler fired on every session.idle, including consolidation sub-sessions
 * the plugin spawned itself, so each spawned sub-session idling spawned a
 * grand-child and emitted another toast, recursively. That layer (and with it
 * handleIdleConsolidation, consumePendingConsolidation, shouldConsolidate)
 * was removed in 0.17, so the cascade itself cannot recur.
 *
 * What survives is the cheap tracking guard: PluginState records
 * plugin-spawned sub-session IDs via markSubSessionSpawned() (called by the
 * compression spawn, src/tools/context-compress.ts) and answers them via
 * isSpawnedSubSession(). These tests pin the marker's contract so a future
 * recursion-prone hook can rely on it unchanged.
 */
describe("Spawned sub-session tracking (anti-cascade guard)", () => {
  let state: ReturnType<typeof createPluginState>;

  beforeEach(() => {
    state = createPluginState();
  });

  it("isSpawnedSubSession returns false for unknown sessions", () => {
    expect(state.isSpawnedSubSession("never-spawned")).toBe(false);
  });

  it("markSubSessionSpawned + isSpawnedSubSession round-trip", () => {
    state.markSubSessionSpawned("sub-1");
    expect(state.isSpawnedSubSession("sub-1")).toBe(true);
    expect(state.isSpawnedSubSession("sub-2")).toBe(false);
  });

  it("markSubSessionSpawned is idempotent", () => {
    state.markSubSessionSpawned("sub-1");
    state.markSubSessionSpawned("sub-1");
    state.markSubSessionSpawned("sub-1");
    expect(state.isSpawnedSubSession("sub-1")).toBe(true);
  });

  it("markSubSessionSpawned ignores empty/null IDs (defensive)", () => {
    state.markSubSessionSpawned("");
    expect(state.isSpawnedSubSession("")).toBe(false);
  });

  it("forgets multiple spawned sub-sessions independently", () => {
    state.markSubSessionSpawned("sub-A");
    state.markSubSessionSpawned("sub-B");
    state.markSubSessionSpawned("sub-C");

    expect(state.isSpawnedSubSession("sub-A")).toBe(true);
    expect(state.isSpawnedSubSession("sub-B")).toBe(true);
    expect(state.isSpawnedSubSession("sub-C")).toBe(true);

    state.forgetAgent("sub-B");
    expect(state.isSpawnedSubSession("sub-B")).toBe(false);
    // Others unaffected
    expect(state.isSpawnedSubSession("sub-A")).toBe(true);
    expect(state.isSpawnedSubSession("sub-C")).toBe(true);
  });

  it("forgetAgent on a non-spawned ID is a no-op", () => {
    state.forgetAgent("not-spawned");
    expect(state.isSpawnedSubSession("not-spawned")).toBe(false);
  });
});
