/**
 * Destructive-clear infrastructure — BUILT BUT NOT WIRED (破坏性清理冻结基建,
 * H8 方案 B 批次 2 ⑤ / H9 §5.1 step 2).
 *
 * The clear_tool_uses-style trigger scheduler (when to clear old tool results
 * wholesale) is FROZEN by owner ruling: GLM's implicit-cache invalidation
 * recompute pricing has no obtainable numbers (H8 B.2 — Coding Plan bills carry
 * no detail), so the break-even formula for "is one cache break worth it" can
 * never be evaluated. Nothing in this module decides WHEN to clear, and no
 * production call site invokes `placeholderFor` yet — the frozen era only
 * guarantees that IF a future batch wires clearing, the bytes it writes are
 * safe and the originals are already on disk.
 *
 * Two primitives:
 *
 * 1. `placeholderFor` — the idempotent placeholder generator. Byte-idempotence
 *    is an API-level guarantee (H9-Q4): the function accepts ONLY inputs that
 *    are stable for a given message (tool name, callID, hash of the original,
 *    dump path). It takes no turn number, no timestamp, no clock read, no
 *    original length, and no classification verdict — a message classified
 *    differently in a later turn (e.g. its read goes stale after an edit) must
 *    still render the same bytes, or every re-render would break the prompt
 *    cache prefix again.
 *
 * 2. `stageOriginalOutput` — the pre-disk original dump (原文预落盘). Writes the
 *    full original to `.tool-outputs/<tool>-<hash12>.txt` BEFORE any inline
 *    replacement happens, so a destructive pass can never lose bytes it has
 *    not yet persisted. Idempotent: the same content always lands on the same
 *    path with the same bytes. Production callers today: the explicitly
 *    configured `stale: "expand"` retention action (messages.transform, D2 ①)
 *    and the capture-time summarize cap (tool-execute-after, 类盲帽 收编;
 *    `preserve` outputs are keep-only and never staged). The frozen automatic
 *    clear-trigger path does not exist.
 */

import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { projectMemoryDir } from "../shared/paths.js";

/** Full CCR hash (same width `ccrStore` uses) — what `deep_expand` accepts. */
export function outputHash(original: string): string {
  return createHash("sha256").update(original).digest("hex").slice(0, 24);
}

/** 12-char file-name hash (same layout the capture-time cap dumps use). */
function fileNameHash(original: string): string {
  return createHash("sha256").update(original).digest("hex").slice(0, 12);
}

/**
 * Deterministic dump path for an original output — same layout as the
 * capture-time cap: `<project>/.deep-memory/.tool-outputs/<tool>-<hash12>.txt`.
 * Pure function of (projectPath, tool, original): no timestamp component, so
 * re-staging the same content resolves to the same file.
 */
export function originalDumpPath(projectPath: string, tool: string, original: string): string {
  return join(projectMemoryDir(projectPath), ".tool-outputs", `${tool}-${fileNameHash(original)}.txt`);
}

export interface PlaceholderInput {
  /** Tool name — stable per message part. */
  tool: string;
  /** Engine call id — stable per message part; included only when known. */
  callID?: string;
  /** `outputHash(original)` — stable; presence flips the placeholder to the recoverable deep_expand variant (with or without `originalPath`). */
  hash?: string;
  /** `originalDumpPath(...)` — stable; when present alongside `hash`, the dump path is rendered too. */
  originalPath?: string;
}

/**
 * Render the placeholder text that replaces a cleared tool result.
 *
 * Pure and byte-idempotent: same input → byte-identical output, forever. The
 * template embeds no timestamp, no turn index, no byte/line counts, no
 * randomness — the only variable bytes are the stable identity inputs above.
 */
export function placeholderFor(input: PlaceholderInput): string {
  const { tool, callID, hash, originalPath } = input;
  const idSuffix = callID ? ` (call ${callID})` : "";
  if (hash && originalPath) {
    return (
      `[${tool} output${idSuffix} cleared to save context. ` +
      `Full original: ${originalPath} — read or grep that file, ` +
      `or call deep_expand("${hash}") to restore.]`
    );
  }
  if (hash) {
    // CCR-only recovery (hash-only callers — e.g. the capture-time CCR
    // fallback shape): a hash WAS supplied, so the placeholder must NOT
    // claim "original not retained".
    return (
      `[${tool} output${idSuffix} cleared to save context. ` +
      `call deep_expand("${hash}") to restore the original.]`
    );
  }
  return `[${tool} output${idSuffix} cleared to save context; original not retained.]`;
}

export interface StageOriginalArgs {
  projectPath: string;
  tool: string;
  /** The full original text, persisted BEFORE any inline replacement. */
  output: string;
}

export interface StagedOriginal {
  /** Absolute path the original was written to (deterministic). */
  path: string;
  /** Full CCR-width hash of the original (what `deep_expand` accepts). */
  hash: string;
}

/**
 * Persist an original tool output to disk BEFORE it is cleared inline
 * (原文预落盘). Idempotent: same content → same path, same bytes; writing an
 * already-staged original is a no-op rewrite of identical content.
 */
export async function stageOriginalOutput(args: StageOriginalArgs): Promise<StagedOriginal> {
  const { projectPath, tool, output } = args;
  const dir = join(projectMemoryDir(projectPath), ".tool-outputs");
  await mkdir(dir, { recursive: true });
  const path = originalDumpPath(projectPath, tool, output);
  await writeFile(path, output, "utf8");
  return { path, hash: outputHash(output) };
}
