/**
 * tool.execute.after hook handler — the A-plan capture point.
 *
 * Everything this hook mutates happens BEFORE the tool result is persisted:
 * the provider has never seen the original bytes, so capping here structurally
 * cannot break the prompt-cache prefix (opencode packages/core/src/tool.ts:278-305 —
 * the engine normalizes `afterEvent.result` only after the after-hooks run).
 * The same mutation made in messages.transform rewrote already-sent history and
 * broke the prefix from the first changed message onward — that is what moved.
 *
 * Contract (H9 §2.2, execute.after row):
 *   - deterministic for a fixed (tool, output, projectPath): the replacement
 *     bytes are a pure function of those inputs — the transient non-growth
 *     decision embeds the `.tool-outputs` pointer path, so its accept/reject
 *     boundary depends on projectPath;
 *   - once per output within a BOUNDED window: keyed by the callID one-shot
 *     guard, which remembers the most recent PROCESSED_CALL_ID_LIMIT (500)
 *     ids, plus the byte-level marker guard. A duplicated after-event within
 *     that window is never double-processed; an ancient evicted callID
 *     replayed later can be processed again, deterministically yielding the
 *     same bytes (the capture-time cap is skipped for output already carrying
 *     the complete pointer form; tracker/edit/fresh-read bookkeeping and stale
 *     classification still run for natural output that merely contains one);
 *   - reuses the four-class classifier and the CCR + .tool-outputs original
 *     dump; the deep_expand pointer text is unchanged.
 *
 * ALL cap classes live here now (类盲帽收编, 0.17 follow-up): transient via
 * the line-window cap, oversized summarize via `capToolOutput` — so the
 * per-turn pipeline (messages.transform / single-pass) never truncates
 * mid-history bytes. `preserve` is keep-only and never capped here.
 */

import type { Hooks } from "@opencode-ai/plugin";
import type { PluginState } from "./shared-state.js";
import type { Logger } from "../shared/log.js";
import type { RepoMapTracker } from "../repomap/tracker.js";
import type { CompressionConfig } from "../shared/compression-config.js";
import { classifyForCompression, extractReadFilePath, pathsReferToSameFile } from "../compress/classifier.js";
import {
  capToolOutput,
  capTransientCapture,
  clipUtf8Safe,
  splitOutputLines,
  TRANSIENT_CHAR_CAP,
  TRANSIENT_HEAD_LINES,
  TRANSIENT_TAIL_LINES,
} from "../compress/capture-cap.js";
import { ccrStore, ccrInjectMarker, hasCcrMarker } from "../compress/ccr.js";
import { stageOriginalOutput } from "../compress/placeholder.js";
import type { RetentionAction } from "../shared/compression-config.js";
import { getLanguage } from "../repomap/extractor.js";
import { projectMemoryDir } from "../shared/paths.js";
import { mkdir, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";

export interface ToolExecuteAfterArgs {
  state: PluginState;
  projectPath: string;
  logger?: Logger;
  tracker?: RepoMapTracker;
  /** Typed retention config — each row governs its own class's capture-time cap (D2 ①). */
  compression?: CompressionConfig;
}

interface ExecuteAfterInput {
  tool: string;
  sessionID?: string;
  callID?: string;
  args?: Record<string, unknown>;
}

interface ExecuteAfterOutput {
  title: string;
  output: string;
  metadata?: unknown;
}

/**
 * Byte-level idempotency guard: a capped output carries the COMPLETE
 * `deep_expand("<24-hex>")` pointer form DM injects (hasCcrMarker). A bare
 * "deep_expand(" substring check would treat any raw output that merely
 * mentions the function — a README read, a source file view — as already
 * capped and let it skip the capture-time cap entirely.
 */
function isAlreadyCapped(output: string): boolean {
  return hasCcrMarker(output);
}

/**
 * Cap one transient tool output at capture time: full original to
 * `.tool-outputs/`, CCR entry for deep_expand, head+tail+pointer inline.
 * Returns the replacement text, or undefined when nothing should change.
 *
 * Non-growth contract: a cap whose inline replacement (pointer + deep_expand
 * marker included) is not strictly SHORTER in UTF-8 bytes (the persisted/sent
 * measure — pointer/marker contain 3-byte characters like —/…) than the
 * original is rejected and leaves NO dump/CCR side effects. Small multi-line
 * outputs and outputs barely above the char budget would otherwise GROW while
 * being "capped".
 *
 * Governed by the `transient` retention row (D2 ①): `expand` (default) is the
 * recoverable cap above; `delete` caps WITHOUT the dump/CCR recovery (same
 * inline window, fixed non-recovery suffix — still deterministic); `keep`
 * returns undefined so the output lands verbatim.
 */
async function capTransientOutput(
  state: PluginState,
  projectPath: string,
  toolName: string,
  output: string,
  action: "keep" | "expand" | "delete",
): Promise<string | undefined> {
  const probe = capTransientCapture(output);
  if (!probe.capped) return undefined;
  if (action === "delete") {
    // No recovery surface: deterministic window + fixed suffix, no hash, no
    // dump, no CCR entry. Reachable only via explicit configuration.
    const candidate = `${probe.output}\n[truncated at capture time — original not retained]`;
    return Buffer.byteLength(candidate, "utf8") < Buffer.byteLength(output, "utf8") ? candidate : undefined;
  }

  // G5 (Cursor dynamic-context-discovery): write full original to file, leave a
  // searchable pointer inline. Dual recovery: deep_expand(hash) or read(filePath).
  try {
    const outputDir = join(projectMemoryDir(projectPath), ".tool-outputs");
    const outputHash = createHash("sha256").update(output).digest("hex").slice(0, 12);
    const outputFilePath = join(outputDir, `${toolName}-${outputHash}.txt`);
    const pointer = `Full output: ${outputFilePath} — use read or grep on that path; deep_expand also available.`;
    let text: string;
    if (probe.originalLines > 0) {
      // Line-windowed: head lines + pointer + tail lines (P1 semantics), with
      // the whole thing char-clipped so huge single lines stay bounded too.
      // splitOutputLines ignores the phantom trailing empty element a final
      // newline produces (same real-line count the pure probe used).
      const { lines } = splitOutputLines(output);
      const omittedCount = probe.originalLines - TRANSIENT_HEAD_LINES - TRANSIENT_TAIL_LINES;
      const windowed =
        lines.slice(0, TRANSIENT_HEAD_LINES).join("\n") +
        `\n[... ${omittedCount} lines omitted. ${pointer}]\n` +
        lines.slice(-TRANSIENT_TAIL_LINES).join("\n");
      if (windowed.length <= TRANSIENT_CHAR_CAP) {
        text = windowed;
      } else {
        // Over budget: a blind clip of the windowed text would cut the middle
        // marker line — the recovery pointer with it (the deep_expand marker
        // appended later survives, but the durable .tool-outputs path would
        // vanish from the inline bytes). Clip the window WITHOUT the pointer,
        // then re-attach it as a trailing line, mirroring the char-only branch.
        const bare =
          lines.slice(0, TRANSIENT_HEAD_LINES).join("\n") +
          `\n[... ${omittedCount} lines omitted ...]\n` +
          lines.slice(-TRANSIENT_TAIL_LINES).join("\n");
        text = `${clipUtf8Safe(bare, TRANSIENT_CHAR_CAP)}\n[${pointer}]`;
      }
    } else {
      // Char-clipped only (originalLines=0 ⇒ NO windowing — fewer than
      // TRANSIENT_MIN_LINES lines, any width): clipped body + pointer line.
      text = `${probe.output}\n[${pointer}]`;
    }
    // Non-growth guard INCLUDING the deep_expand marker appended below: the
    // hash is fixed-width (24 hex), so a same-width placeholder measures the
    // final candidate BEFORE any dump/CCR side effect happens. Compared in
    // UTF-8 BYTES (the persisted/sent measure — pointer/marker contain 3-byte
    // characters like —/…, so char .length is not the contract).
    const outputBytes = Buffer.byteLength(output, "utf8");
    const finalCandidate = ccrInjectMarker(text, "0".repeat(24));
    if (Buffer.byteLength(finalCandidate, "utf8") >= outputBytes) return undefined;

    await mkdir(outputDir, { recursive: true });
    await writeFile(outputFilePath, output, "utf8");
    const hash = ccrStore(state, output, text, toolName);
    return ccrInjectMarker(text, hash);
  } catch {
    // Fallback: if file write fails, use CCR-only compression (original behavior)
    const hash = ccrStore(state, output, probe.output, toolName);
    const fallback = ccrInjectMarker(probe.output, hash);
    return Buffer.byteLength(fallback, "utf8") < Buffer.byteLength(output, "utf8") ? fallback : undefined;
  }
}

/**
 * Capture-time cap for summarize-class oversized outputs (类盲帽收编):
 * the cap decision moves here so the per-turn pipeline never truncates
 * mid-history bytes. Same cap sizes the old per-turn pass used (DEFAULT_CAPS
 * via `capToolOutput`); `expand` additionally persists the full original via
 * `stageOriginalOutput` (原文预落盘) and mirrors it into CCR — the pointer
 * inline, the dump durable. `delete` caps without any recovery surface.
 * (`preserve` never reaches here: it is keep-only and returns earlier.)
 */
async function capSummarizeOutput(
  state: PluginState,
  projectPath: string,
  toolName: string,
  output: string,
  action: RetentionAction,
  callID?: string,
): Promise<string | undefined> {
  const capResult = capToolOutput(output, toolName);
  if (!capResult.capped) return undefined;
  if (action === "delete") {
    // No recovery surface: deterministic window + fixed suffix, no hash, no
    // dump, no CCR entry. Reachable only via explicit configuration.
    return `${capResult.output}\n[truncated at capture time — original not retained]`;
  }
  try {
    const staged = await stageOriginalOutput({ projectPath, tool: toolName, output });
    const hash = ccrStore(state, output, capResult.output, toolName, callID);
    return ccrInjectMarker(
      `${capResult.output}\n[Full original: ${staged.path} — use read or grep on that path.]`,
      hash,
    );
  } catch {
    // Fallback: if the file write fails, CCR-only compression.
    const hash = ccrStore(state, output, capResult.output, toolName, callID);
    return ccrInjectMarker(capResult.output, hash);
  }
}

/** Upper bound for the in-memory one-shot callID guard (insertion-order eviction). */
export const PROCESSED_CALL_ID_LIMIT = 500;

/**
 * File paths touched by an `apply_patch` patch payload. The engine's
 * apply_patch accepts only `{ patchText }` (no filePath arg) and uses the
 * `*** Add File: <path>` / `*** Update File: <path>` / `*** Delete File: <path>`
 * / `*** Move to: <path>` header lines — parse them so edits made through the
 * edit/write substitute still enter state._recentEdits (stale-read tracking).
 */
export function extractPatchFilePaths(patchText: string): string[] {
  const paths: string[] = [];
  for (const rawLine of patchText.split(/\r?\n/)) {
    const line = rawLine.trim();
    const m =
      /^\*\*\* (?:Add|Update|Delete) File: (.+)$/.exec(line) ??
      /^\*\*\* Move to: (.+)$/.exec(line);
    const patchPath = m?.[1]?.trim();
    if (patchPath) paths.push(patchPath);
  }
  return paths;
}

export function createToolExecuteAfterHandler(
  args: ToolExecuteAfterArgs,
): NonNullable<Hooks["tool.execute.after"]> {
  const { state, projectPath, logger, tracker } = args;
  /**
   * One-shot guard within a BOUNDED window: a callID is processed at most
   * once while it remains in the most recent PROCESSED_CALL_ID_LIMIT ids
   * (insertion-order eviction) so a long-lived plugin instance does not grow
   * this Set unboundedly. After eviction a replayed callID can be processed
   * again — deterministically producing the same bytes.
   */
  const processedCallIDs = new Set<string>();
  const rememberCallID = (callID: string) => {
    if (processedCallIDs.size >= PROCESSED_CALL_ID_LIMIT) {
      const oldest = processedCallIDs.values().next().value;
      if (oldest !== undefined) processedCallIDs.delete(oldest);
    }
    processedCallIDs.add(callID);
  };

  return async (input, output) => {
    const hookInput = input as ExecuteAfterInput | undefined;
    const hookOutput = output as ExecuteAfterOutput | undefined;
    // Defensive guards: the v1 engine can call after-hooks with an undefined
    // output (e.g. a failed subtask) — never dereference a non-object.
    if (!hookInput || typeof hookInput !== "object") return;
    if (!hookOutput || typeof hookOutput !== "object") return;

    // ── A-plan capture-time transient cap ────────────────────────────────────
    const outputText = hookOutput.output;
    if (typeof outputText !== "string" || outputText.length === 0) return;

    const callID = hookInput.callID;
    if (callID) {
      if (processedCallIDs.has(callID)) return;
      rememberCallID(callID);
    }

    // Tracker / edit bookkeeping runs only AFTER the output is validated as a
    // non-empty completed payload: failed edit/write/apply_patch calls (empty
    // or undefined output in v1; error-status events bridged as "" in v2) must
    // not enter state._recentEdits or the repo-map read tracker.
    const filePath =
      (hookInput.args as { path?: string; filePath?: string } | undefined)?.path ??
      (hookInput.args as { filePath?: string } | undefined)?.filePath;

    if (hookInput.tool === "read" && filePath) {
      const lang = getLanguage(filePath);
      if (lang) tracker?.recordRead(filePath, outputText);
    }

    if ((hookInput.tool === "edit" || hookInput.tool === "write") && filePath) {
      state.trackEdit(filePath, projectPath);
    } else if (hookInput.tool === "apply_patch") {
      const patchText = (hookInput.args as { patchText?: unknown } | undefined)?.patchText;
      if (typeof patchText === "string") {
        for (const patchPath of extractPatchFilePaths(patchText)) state.trackEdit(patchPath, projectPath);
      }
    }

    // Fresh post-edit read detection: EVERY read whose output path matches a
    // tracked edit (the full edit set, not only capture-pending ones) is the
    // current post-edit content. Record its callID tied to the matched edit
    // ref so path 4 skips it; a later edit of that path invalidates it.
    let readPath: string | null = null;
    if (hookInput.tool === "read") {
      const detectedPath = extractReadFilePath(outputText);
      readPath = detectedPath;
      if (detectedPath) {
        const matchedEditRef = state.getRecentEdits().find((edited) =>
          pathsReferToSameFile(edited, detectedPath, projectPath),
        );
        if (matchedEditRef) state.markFreshReadCall(callID, matchedEditRef);
      }
    }

    const decision = classifyForCompression(
      hookInput.tool,
      outputText,
      new Set(state.getPendingRecentEdits()),
      projectPath,
    );
    // Stale is classified HERE at capture time too: the classifier already
    // sees the pending edit refs (edit/write/apply_patch calls recorded above),
    // so a read of a just-edited path is decided "stale" immediately. Capture
    // time owns caps only, so a stale read is left untouched: NO automatic
    // per-turn path takes it over — the stale marking runs only in the
    // agent-requested context_compress application (messages.transform path 4),
    // and single-pass's duplicate marking excludes read via NEVER_DEDUP. It is
    // simply not capped and carries no marker.
    if (decision === "stale") {
      // This read returned the current post-edit file: consume only the
      // CAPTURE-TIME pending marker (so later reads of the same path are not
      // stale forever), leaving the edit in state.getRecentEdits() so path 4
      // can still mark OLD read outputs of edited files stale. Fresh-read
      // marking was already recorded above for EVERY read of an edited path.
      if (readPath) state.consumeRecentEdit(readPath, projectPath);
      return;
    }

    // Marker guard applies ONLY to the capture-time cap branch. A natural
    // output may contain the literal deep_expand("<24-hex>") form (file
    // content, LSP diagnostics, source reads). Bookkeeping above —
    // tracker.recordRead, state.trackEdit / apply_patch paths, fresh-read
    // call markers and stale consumption — must already have run, otherwise
    // a marker in the content would skip edit tracking and make a fresh
    // post-edit read look stale to path 4.
    if (isAlreadyCapped(outputText)) return;

    // Typed retention (D2 ①): each class's own row governs its cap; `keep`
    // sends the full output — no cap at all.
    const retention = args.compression?.retention;
    const action: RetentionAction =
      decision === "transient" ? (retention?.transient ?? "expand")
        : decision === "preserve" ? (retention?.preserve ?? "keep")
          : (retention?.summarize ?? "expand");
    if (action === "keep") return;

    let replacement: string | undefined;
    try {
      replacement = decision === "transient"
        ? await capTransientOutput(state, projectPath, hookInput.tool, outputText, action)
        : await capSummarizeOutput(state, projectPath, hookInput.tool, outputText, action, callID);
    } catch (err) {
      logger?.debug("tool.execute.after: cap failed (non-fatal)", {
        tool: hookInput.tool,
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    if (replacement === undefined) return;

    hookOutput.output = replacement;
    logger?.debug("tool.execute.after: transient output capped at capture time", {
      tool: hookInput.tool,
      callID,
      // Byte fields are UTF-8 bytes — the module's non-growth contract measure —
      // not UTF-16 code units (.length under-reports CJK/astral output 2-3x).
      originalBytes: Buffer.byteLength(outputText, "utf8"),
      cappedBytes: Buffer.byteLength(replacement, "utf8"),
    });
  };
}
