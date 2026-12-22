/**
 * Typed retention config (D2 ①): classifier 四类 transient/stale/summarize/
 * preserve → 每类 keep/expand/delete. Defaults must equal the pre-D2 safe
 * behavior; invalid values fall back; preserve=delete is coerced to keep
 * (decision-bearing outputs are never destroyed); env vars override on v2
 * hosts where the options tuple is unavailable.
 */
import { describe, it, expect } from "vitest";
import {
  COMPRESSION_DEFAULTS,
  resolveCompressionConfig,
  type CompressionOptions,
  type RetentionAction,
} from "../../src/shared/compression-config.js";

describe("resolveCompressionConfig — typed retention defaults", () => {
  it("defaults equal the shipped safe behavior", () => {
    const cfg = resolveCompressionConfig(undefined, {});
    expect(cfg.agent).toBe("general");
    expect(cfg.retention).toEqual({
      transient: "expand",   // capture-time cap + .tool-outputs dump + CCR
      stale: "delete",       // [OUTDATED …] marker, original not preserved
      summarize: "expand",   // old outputs capped with CCR recovery
      preserve: "keep",      // untouched
    });
  });

  it("options tuple overrides individual rows only", () => {
    const options: CompressionOptions = {
      compression: { retention: { stale: "expand", transient: "keep" } },
    };
    const cfg = resolveCompressionConfig(options, {});
    expect(cfg.retention.stale).toBe("expand");
    expect(cfg.retention.transient).toBe("keep");
    expect(cfg.retention.summarize).toBe("expand");
    expect(cfg.retention.preserve).toBe("keep");
  });

  it("accepts case-insensitive action values", () => {
    const cfg = resolveCompressionConfig(
      { compression: { retention: { stale: "DELETE" as unknown as RetentionAction, summarize: "Keep" as unknown as RetentionAction } } },
      {},
    );
    expect(cfg.retention.stale).toBe("delete");
    expect(cfg.retention.summarize).toBe("keep");
  });

  it("invalid values fall back to defaults per row", () => {
    const cfg = resolveCompressionConfig(
      { compression: { retention: { stale: "nuke" as never, transient: 42 as never } } },
      {},
    );
    expect(cfg.retention.stale).toBe("delete");
    expect(cfg.retention.transient).toBe("expand");
  });

  it("preserve=delete is coerced to keep (safety floor)", () => {
    const cfg = resolveCompressionConfig(
      { compression: { retention: { preserve: "delete" } } },
      {},
    );
    expect(cfg.retention.preserve).toBe("keep");
  });

  it("preserve=expand is ALSO coerced to keep — the row is keep-only, not delete-only", () => {
    // Without this coercion an explicit expand sails past the keep
    // early-return in tool.execute.after (:231) and caps edit/write/todowrite/
    // question/deep_expand outputs — contradicting classifier's
    // "preserve: keep as-is". Also exercised through the env surface.
    const viaOptions = resolveCompressionConfig(
      { compression: { retention: { preserve: "expand" } } },
      {},
    );
    expect(viaOptions.retention.preserve).toBe("keep");
    const viaEnv = resolveCompressionConfig(undefined, { DEEP_MEMORY_RETENTION_PRESERVE: "expand" });
    expect(viaEnv.retention.preserve).toBe("keep");
  });

  it("env vars override defaults (v2 hosts have no options tuple)", () => {
    const env = {
      DEEP_MEMORY_RETENTION_STALE: "keep",
      DEEP_MEMORY_RETENTION_SUMMARIZE: "delete",
      DEEP_MEMORY_COMPRESSION_AGENT: "fixer",
    };
    const cfg = resolveCompressionConfig(undefined, env);
    expect(cfg.retention.stale).toBe("keep");
    expect(cfg.retention.summarize).toBe("delete");
    expect(cfg.retention.transient).toBe("expand");
    expect(cfg.agent).toBe("fixer");
  });

  it("options tuple wins over env vars", () => {
    const cfg = resolveCompressionConfig(
      { compression: { retention: { stale: "expand" } } },
      { DEEP_MEMORY_RETENTION_STALE: "keep" },
    );
    expect(cfg.retention.stale).toBe("expand");
  });

  it("agent: DEEP_MEMORY_CONSOLIDATION_AGENT honored as legacy fallback; new env wins over it; options wins over both", () => {
    const legacy = resolveCompressionConfig(undefined, { DEEP_MEMORY_CONSOLIDATION_AGENT: "legacy-agent" });
    expect(legacy.agent).toBe("legacy-agent");
    const both = resolveCompressionConfig(undefined, {
      DEEP_MEMORY_COMPRESSION_AGENT: "new-agent",
      DEEP_MEMORY_CONSOLIDATION_AGENT: "legacy-agent",
    });
    expect(both.agent).toBe("new-agent");
    const viaOptions = resolveCompressionConfig(
      { compression: { agent: "opt-agent" } },
      { DEEP_MEMORY_COMPRESSION_AGENT: "new-agent" },
    );
    expect(viaOptions.agent).toBe("opt-agent");
  });

  it("COMPRESSION_DEFAULTS export stays coherent with the resolver", () => {
    expect(resolveCompressionConfig(undefined, {}).retention).toEqual(COMPRESSION_DEFAULTS.retention);
  });
});
