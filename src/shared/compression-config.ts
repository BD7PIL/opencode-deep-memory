/**
 * Compression config — the config surface this plugin reads.
 *
 * 0.17 removed the memory layer, and with it the old `consolidation` option
 * key and the DEEP_MEMORY_CONSOLIDATION* env vars. What survives is the agent
 * id the retained `context_compress` tool spawns for optional summarization,
 * plus the typed retention table (D2 batch, H8§3 B.2 / H9§5 classifier row).
 *
 * Precedence, lowest priority first: built-in default → env vars → plugin
 * options tuple (`plugin: ["@bd7pil/opencode-deep-memory", { compression: { ... } }]`,
 * v1 hosts only). An explicit options value wins over the env var when both
 * are set; env vars work on v2 hosts too, where the setup ctx carries no
 * options. DEEP_MEMORY_CONSOLIDATION_AGENT is honored as a legacy fallback so
 * pre-0.17 env setups keep working.
 */

/**
 * What the pruner may do with an old item of a given classifier class
 * (H8 方案 B 批次 2 ①: classifier 四类 → 每类可配 keep/expand/delete).
 *
 * - `keep`   — this row's action leaves the bytes untouched (no cap / no
 *              marker / no drop from this table). `keep` does NOT disable the
 *              boundary-② cleaner (old-error input purge) or the owner-accepted
 *              injected-noise removal (path 2) — they do not consult this
 *              table; duplicate marking is gated by `stale`;
 * - `expand` — replace/compress inline but keep the original recoverable
 *              (dump to `.tool-outputs/` and/or CCR first, pointer inline);
 * - `delete` — replace inline with a non-recoverable marker text.
 *
 * Scope of the "defaults are safe" claim (限定主语): ONLY the three paths this
 * table governs — the transient / summarize / stale rows' default actions —
 * reproduce the 0.16/0.17 behavior those paths already shipped, so declaring
 * the table changes nothing on those three paths until the owner edits it.
 * (preserve is keep-only: `delete` and `expand` BOTH coerce to `keep` —
 * otherwise an explicit `expand` would sail past the keep early-return in
 * tool.execute.after and cap decisions/edit-record outputs.) The claim implies
 * nothing about other changes shipped in the same 0.17 batch — e.g. the cap
 * itself moving from the per-turn pipeline to capture time is a separate
 * change, not a retention-table default.
 */
export type RetentionAction = "keep" | "expand" | "delete";

/** One row of the typed retention table, keyed by classifier class. */
export interface RetentionConfig {
  /** bash/grep/glob/find/search outputs. Default `expand`: capture-time cap + `.tool-outputs/` dump + CCR (`tool.execute.after`). */
  transient: RetentionAction;
  /** Reads of files edited afterwards + superseded duplicate calls. Default `delete`: `[OUTDATED …]` marker, original not preserved (the content is stale by definition). */
  stale: RetentionAction;
  /** Everything else non-protected (read/webfetch/…). Default `expand`: oversized outputs capped ONCE at capture time (tool.execute.after) with CCR recovery + `.tool-outputs/` dump — the per-turn pipeline no longer caps anything. */
  summarize: RetentionAction;
  /** edit/write/todowrite/question/deep_expand/… outputs. keep-ONLY: default `keep`; `delete` AND `expand` are both coerced to `keep` at resolve time — these carry decisions and edit records and are never destroyed, not even with recovery pointers. */
  preserve: RetentionAction;
}

export interface CompressionConfig {
  /** Agent id the compression summarization sub-session runs as. Must exist on the host. */
  agent: string;
  /** Typed retention table (classifier 四类 → keep/expand/delete). */
  retention: RetentionConfig;
}

export const RETENTION_ACTIONS: readonly RetentionAction[] = ["keep", "expand", "delete"];

export const COMPRESSION_DEFAULTS: CompressionConfig = {
  agent: "general",
  retention: {
    transient: "expand",
    stale: "delete",
    summarize: "expand",
    preserve: "keep",
  },
};

export type CompressionOptions = {
  compression?: Partial<Omit<CompressionConfig, "retention"> & { retention?: Partial<RetentionConfig> }>;
};

function asAgent(v: unknown, fallback: string): string {
  if (typeof v !== "string") return fallback;
  const trimmed = v.trim();
  return trimmed !== "" ? trimmed : fallback;
}

/** Accept `keep`/`expand`/`delete` case-insensitively; anything else → fallback. */
function asAction(v: unknown, fallback: RetentionAction): RetentionAction {
  if (typeof v !== "string") return fallback;
  const trimmed = v.trim().toLowerCase();
  return (RETENTION_ACTIONS as string[]).includes(trimmed) ? (trimmed as RetentionAction) : fallback;
}

/**
 * Resolve one retention row from options/env. Env names:
 * `DEEP_MEMORY_RETENTION_TRANSIENT` / `_STALE` / `_SUMMARIZE` / `_PRESERVE`.
 */
function resolveAction(
  raw: unknown,
  envName: string,
  fallback: RetentionAction,
  env: NodeJS.ProcessEnv,
): RetentionAction {
  const fromEnv = env[envName];
  return asAction(raw ?? fromEnv, fallback);
}

export function resolveCompressionConfig(
  options?: CompressionOptions,
  env: NodeJS.ProcessEnv = process.env,
): CompressionConfig {
  const raw = options?.compression ?? {};
  const rawRetention = raw.retention ?? {};
  const defaults = COMPRESSION_DEFAULTS.retention;
  let preserve = resolveAction(rawRetention.preserve, "DEEP_MEMORY_RETENTION_PRESERVE", defaults.preserve, env);
  // preserve is keep-ONLY (classifier: "preserve: keep as-is" — decision text
  // and edit records are never rewritten). Any configured action other than
  // keep is coerced, not just delete: an explicit `expand` would otherwise
  // pass the keep early-return in tool-execute-after and cap these outputs.
  if (preserve !== "keep") preserve = "keep";
  return {
    agent: asAgent(
      raw.agent ?? env["DEEP_MEMORY_COMPRESSION_AGENT"] ?? env["DEEP_MEMORY_CONSOLIDATION_AGENT"],
      COMPRESSION_DEFAULTS.agent,
    ),
    retention: {
      transient: resolveAction(rawRetention.transient, "DEEP_MEMORY_RETENTION_TRANSIENT", defaults.transient, env),
      stale: resolveAction(rawRetention.stale, "DEEP_MEMORY_RETENTION_STALE", defaults.stale, env),
      summarize: resolveAction(rawRetention.summarize, "DEEP_MEMORY_RETENTION_SUMMARIZE", defaults.summarize, env),
      preserve,
    },
  };
}
