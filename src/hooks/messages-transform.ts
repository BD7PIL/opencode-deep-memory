/**
 * experimental.chat.messages.transform hook handler.
 *
 * Per-turn pruning boundary (0.17 D2 ②, H8 方案 B 批次 2): this hook may only
 * clean OLD TOOL RESULTS and OLD ERROR DETAILS. Failure evidence stays on the
 * record — Manus: erasing failure removes evidence. An error string is kept
 * VERBATIM in every zone: O17 (the old tool-error truncation that cut a
 * `state.error` whose UTF-16 `.length` exceeded 100 code units to its first
 * 100 code units + "... [truncated]") was REMOVED on 2026-12-22.
 * O17 was NOT the last path that rewrites bytes the provider has already
 * seen — paths 1–5 in the CACHE DISCIPLINE list below still rewrite sent
 * bytes on their own events. It was removed because it rewrote each long
 * error string as it aged into the window, with no agent request and no new
 * invalid-noise/duplicate event (synthetic quant, 36 turns: turns 10/18,
 * 141/123 bytes, 264 B total, breaking the prompt-cache prefix from that
 * message onward). The identifying
 * inputs of a failed call are never purged by the deep pipeline for the
 * engine's built-in tools; the purge is keyed on a global input-key
 * allow-list, so tools outside the known parameter face keep only colliding
 * keys plus their error string (path 5). Decision text (assistant prose,
 * reasoning) is never
 * rewritten by the AUTOMATIC cleaning paths; the agent-requested
 * context_compress application (path 4) may replace assistant text with an
 * in-process CCR-backed `deep_expand` marker (no `.tool-outputs/` dump; 30-min
 * CCR TTL — README recovery surfaces). User messages are never rewritten — the
 * single exception is path 3 (G9 annotation appended to the target user
 * message, the last user message carrying text; owner-accepted); path 2's
 * removal applies to assistant messages only.
 *
 * The clean-free zones are PER-PATH — there is no one shared protected
 * head/tail window; each cleaning path states its own:
 *   - path 2: the first 3 (PROTECTED_HEAD) and last 8 (KEEP_RECENT) messages
 *     are byte-inviolate; only assistant messages strictly between them are
 *     inspected. (The old truncation path O17 that shared this loop is gone,
 *     so the window now serves path 2 alone.)
 *   - path 4: zone = index 2 (NOT 3) up to the agent-specified keepRecent
 *     cutoff — not the last 8. (When the pass rewrote nothing, its summary
 *     block is APPENDED at the end of the array instead — see item 4.)
 *   - path 5: zone = index 2 (single-pass PROTECTED_HEAD_SINGLE) up to the
 *     pipeline's own protected tail, the last ~4000 estimated tokens
 *     (computeProtectedTail, src/compress/index.ts).
 * GLOBAL GATES over paths 2/4/5: the transform body returns early when
 * `messages.length <= KEEP_RECENT + PROTECTED_HEAD` (11), so nothing below
 * that size is cleaned and a pending agent-requested context_compress request
 * is DEFERRED (left pending, not consumed) until the array grows past 11
 * (paths 1 and 3 run before that gate). Path 5's old-error input purge
 * additionally requires the error to be at least ERROR_PURGE_TURN_THRESHOLD
 * (4) turns old (totalMessages - index >= 4, single-pass.ts).
 * Paths 1 and 3 are declared exceptions: the pairing pin (1) scans ALL
 * messages including the protected head, because the engine's own compaction
 * boundary can plant an orphan there, and the G9 annotation (3) appends to
 * the TARGET USER MESSAGE (the last user message carrying text).
 *
 * CACHE DISCIPLINE — the COMPLETE list of history-mutating paths in this
 * handler, each with its discipline. Most rewrite bytes the provider has
 * already seen and break the prompt-cache prefix from the first changed
 * message onward. Explicit exceptions where NO previously-sent byte changes:
 *   - path 4's append-at-end branch (the pass rewrote nothing → the summary
 *     block is appended as a NEW final message; see item 4);
 *   - path 3 in the normal turn shape (the TARGET user message — the last
 *     user message carrying text — is the array end → only newly added bytes
 *     are sent; when ANY message trails it, including an attachment-only user
 *     message, the append DOES rewrite bytes from that position, see item 3).
 * Every other path/item rewrites sent bytes. The list is closed:
 *   1. Wire-correctness pairing pin: adds "(tool call)" to tool-bearing
 *      assistants the engine's wire conversion would otherwise drop.
 *      Idempotent, and the request is malformed without it.
 *   2. Removal of messages that are 100% harness-injected noise
 *      (<system-reminder> etc. — not evidence, not decisions, not user bytes).
 *      Zone: the first-3/last-8 window (assistant messages strictly between
 *      the protected head and tail; the old truncation path O17 that shared
 *      this loop is gone). Owner-accepted 2026-12-22.
 *   3. G9 proactive-expansion annotation: appends the auto-restored preview to
 *      the TARGET user message — the last user message carrying text (the
 *      query source; query extraction, marker filtering and annotation all
 *      use that same message), never to the mid-history output it refers to.
 *      The idempotency guard is per (message, hash): the same hash lands on
 *      the same message at most once, but ONE pass may append up to
 *      MAX_RESTORES_PER_TURN (2) DIFFERENT-hash annotations to that message.
 *      Already-annotated hashes are filtered before the top-N pick; while
 *      MORE than 2 matching hashes exist the quota DRAINS across passes —
 *      later passes (after the 3s throttle) keep appending the remaining
 *      ALREADY-MATCHED hashes to the same fixed message array even with no
 *      new CCR entry/message; each new matching user message gets its own
 *      annotations too. When the target user message is the array end (the
 *      normal turn shape) the append adds only new, never-sent bytes; when
 *      any message trails it (including an attachment-only user message),
 *      every append rewrites bytes from that position onward. Owner-accepted
 *      exception — not a one-time global cost. Owner-accepted 2026-12-22.
 *   4. Agent-requested context_compress application: stale marking / CCR
 *      compression of old tool outputs (stale=expand also dumps the pre-edit
 *      original to `.tool-outputs/`), assistant-text CCR compression (the
 *      agent-requested exception to the decision-text promise above — the
 *      replacement is an in-process CCR-backed deep_expand marker with NO
 *      dump: reversible only within the 30-min CCR TTL), and the summary-block
 *      insert. Zone: index 2 up to the agent-specified keepRecent cutoff; the
 *      summary insert lands at the cutoff when the pass rewrote something,
 *      and is APPENDED AT THE END as a NEW final message when the pass
 *      rewrote nothing (outside PATH 4's own [2, cutoff) rewrite zone; zero
 *      previously-sent bytes change). Being the new last message it lands
 *      inside the first-3/last-8 + ~4000-token tail windows of paths 2/5,
 *      which treat it as protected; a later pass with a small enough
 *      keepRecent can pull it into path 4's zone and CCR-compress its
 *      assistant text. Deliberate, per-request costs.
 *   5. The deep-compression pipeline (src/compress/single-pass.ts): old
 *      error-detail purge (drops only non-identifying input fields) and
 *      superseded-duplicate marking. Zone: index 2 up to the pipeline's own
 *      protected tail, the last ~4000 estimated tokens (computeProtectedTail
 *      in src/compress/index.ts). Boundary ②; each object is rewritten at
 *      most once and its bytes are stable in every later turn.
 *
 * NOT on the list: tool-OUTPUT capping (and, since O17's removal, any
 * old-error-string truncation — an error string is never rewritten at all).
 * Tool-output capping fires once at capture time in tool.execute.after
 * (src/hooks/tool-execute-after.ts), on bytes the provider has never seen, so
 * mid-history output bytes are never truncated here.
 *
 * O17 IS REMOVED (2026-12-22): the per-turn truncation of OLD tool-error
 * strings (`state.error.length > 100` UTF-16 code units → first 100 code
 * units + "... [truncated]") is GONE, including its
 * `tool_errors_truncated` stats counter. Synthetic quant
 * (36 turns) measured its cost on one session: each long error string was
 * rewritten once (turns 10/18, 141/123 bytes, 264 B total), breaking the
 * prompt-cache prefix from that message onward. That measurement does NOT
 * mean O17 was the final history rewriter — the paths on the closed CACHE
 * DISCIPLINE list above (1–5) still rewrite already-sent bytes on their own
 * events. O17 was removed because its rewrite fired merely on aging into
 * the cleanable window, without an agent request or a new noise/duplicate
 * event. Error strings now stay byte-identical in head, tail and cleanable
 * zone alike; nothing in this handler touches `state.error`.
 *
 * O15 IS DEPRECATED (0.17 D2 ③): the per-turn strip of reasoning/thinking
 * parts from aging assistant messages — and with it the openrouter
 * reasoning_details metadata strip and the inline <thinking>-tag strip — is
 * GONE. A strip that fires when a message ages out of the protected tail
 * rewrites fresh bytes EVERY turn (GLM effort=max ⇒ every assistant turn
 * carries reasoning), so it was a standing per-turn cache break. Moving the
 * strip to the compaction boundary is not expressible on the v1 face (the
 * compacting hook hands over {sessionID} → {context, prompt}; the host builds
 * the compaction request from its own store — no message surface), so per the
 * owner's directive the whole path was removed instead. Reasoning parts now
 * survive until the host's own compaction destroys them with the rest of the
 * pre-summary history.
 *
 * NO marker text is injected by the hygiene pass — parts and messages are
 * physically removed to prevent context confusion.
 */

import type { Hooks } from "@opencode-ai/plugin";
import type { PluginState } from "./shared-state.js";
import type { Logger } from "../shared/log.js";
import type { CompressionConfig } from "../shared/compression-config.js";
import { runCompressionPipeline } from "../compress/index.js";
import { classifyForCompression } from "../compress/classifier.js";
import { ccrStore, hasCcrMarker } from "../compress/ccr.js";
import { stageOriginalOutput } from "../compress/placeholder.js";
import { maybeProactiveExpand } from "../compress/proactive-expand.js";

const KEEP_RECENT = 8;

/** C1: First N messages are never touched (system prompt + first user + first assistant). */
const PROTECTED_HEAD = 3;

const SYSTEM_INJECTION_PATTERNS = [
  /^$/,
  /^<!-- OMO_INTERNAL_INITIATOR -->$/,
  /^<system-reminder>[\s\S]*<\/system-reminder>$/,
  /^\[SYSTEM DIRECTIVE:/,
  /^\[Category\+Skill Reminder\]/,
  /^\[EDIT ERROR - IMMEDIATE ACTION REQUIRED\]/,
  /^\[task CALL FAILED/,
  /^\[EMERGENCY CONTEXT WINDOW WARNING\]/,
];

const METADATA_PART_TYPES = new Set([
  "step-start", "step-finish", "snapshot", "patch",
  "agent", "retry", "subtask", "compaction",
]);

/**
 * Check if a message's non-metadata text parts ALL match system injection
 * patterns. Messages carrying reasoning/thinking parts are never classified
 * as injected: reasoning is model output (boundary ② — nothing but old tool
 * results and old error details may be cleaned), and harness injections never
 * carry reasoning parts. This closes an O15-era edge where a
 * [reasoning + whitespace-text] assistant was swallowed by the whitespace
 * injection pattern and its reasoning content destroyed with it.
 */
function isSystemInjected(msg: { parts: unknown[] }): boolean {
  let hasText = false;
  let allInjected = true;
  for (const part of msg.parts) {
    if (typeof part !== "object" || part === null) continue;
    const p = part as Record<string, unknown>;
    if (typeof p["type"] !== "string") continue;
    const partType = p["type"] as string;
    if (METADATA_PART_TYPES.has(partType)) continue;
    if (partType === "tool") { allInjected = false; break; }
    if (partType === "reasoning" || partType === "thinking" || partType === "redacted_thinking") {
      allInjected = false;
      break;
    }
    if (partType === "text" && typeof p["text"] === "string") {
      hasText = true;
      if (!SYSTEM_INJECTION_PATTERNS.some(pat => pat.test((p["text"] as string).trim()))) {
        allInjected = false;
        break;
      }
    }
  }
  return hasText && allInjected;
}

/**
 * Create a messages.transform handler for content compression.
 *
 * The CLEANING passes each have their own exact clean-free zone — there is no
 * single shared head/tail window (per-path statement, see the CACHE
 * DISCIPLINE header):
 *   - system-injection removal: only between the protected head (first 3) and
 *     the protected tail (last 8), and only on assistant messages. Old tool
 *     errors are no longer truncated anywhere (O17 removed — see the header).
 *   - context_compress application: index 2 up to the agent-specified
 *     keepRecent cutoff; when the pass rewrote nothing, its summary block is
 *     appended as a NEW final message (outside path 4's own zone — no
 *     existing bytes change; as the new last message it sits inside the
 *     first-3/last-8 and ~4000-token tail windows of paths 2/5, which treat
 *     it as protected; a later pass with small keepRecent can pull it into
 *     path 4's zone).
 *   - the deep pipeline: index 2 up to its own protected tail, the last
 *     ~4000 estimated tokens (computeProtectedTail in src/compress/index.ts).
 * Declared exceptions outside the first-3/last-8 scope: the pairing pin scans
 * ALL messages (the engine can plant an orphaned tool-bearing assistant
 * inside the protected head), and the G9 proactive-expansion annotation
 * appends to the TARGET user message (the last user message carrying text)
 * under its own per-hash idempotency marker; when any message trails that
 * target (including an attachment-only user message), the append rewrites
 * bytes from the target position onward.
 */
export function createMessagesTransformHandler(
  state: PluginState,
  client: unknown,
  projectPath: string,
  logger?: Logger,
  compression?: CompressionConfig,
): NonNullable<Hooks["experimental.chat.messages.transform"]> {
  return async (input, output) => {
    const messages = output.messages;

    // PAIRING PIN (0.16.12): an assistant message carrying tool parts whose
    // text is whitespace-only gets dropped by the engine's wire conversion
    // (empty-text assistants vanish) while its tool results still emit — an
    // orphaned `tool` message with no preceding `tool_calls`. DeepSeek rejects
    // the whole request; lenient providers accept it, so the failure looked
    // model-specific. Pin runs FIRST, over ALL messages (the 2026-10-27
    // capture showed the orphan sitting inside the protected-head region,
    // created by the engine's own compaction boundary), and is idempotent.
    // Reasoning parts count as substantive again (0.17 D2 ③): with the O15
    // stripper gone, a [reasoning + whitespace text + tool] message stays
    // alive on the wire and needs no pin.
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];
      if (!msg?.parts?.length) continue;
      if (msg.info.role !== "assistant") continue;
      const hasTool = msg.parts.some((q) => typeof q === "object" && q !== null && (q as Record<string, unknown>)["type"] === "tool");
      if (!hasTool) continue;
      const substantive = msg.parts.some((q) => {
        if (typeof q !== "object" || q === null) return false;
        const qp = q as Record<string, unknown>;
        if (qp["type"] === "text") return typeof qp["text"] === "string" && qp["text"].trim() !== "";
        if (qp["type"] === "tool") return false;
        return !METADATA_PART_TYPES.has(String(qp["type"]));
      });
      if (substantive) continue;
      const textPart = msg.parts.find((q) => typeof q === "object" && q !== null && (q as Record<string, unknown>)["type"] === "text") as Record<string, unknown> | undefined;
      if (textPart) textPart["text"] = "(tool call)";
      else msg.parts.push({ type: "text", text: "(tool call)" } as never);
    }

    // G9 (Headroom): proactive expansion — auto-restore compressed content
    // that matches the user's latest query, before any compression runs.
    await maybeProactiveExpand(state, messages as never);

    if (messages.length <= KEEP_RECENT) return;

    if (messages.length <= KEEP_RECENT + PROTECTED_HEAD) return;

    const protectedTailStart = messages.length - KEEP_RECENT;
    const stats = {
      system_neutralized: 0,
    };

    const toRemove: number[] = [];

    for (let i = PROTECTED_HEAD; i < protectedTailStart; i++) {
      const msg = messages[i];
      if (!msg?.parts?.length) continue;

      // Path 2 is assistant-only (header/doc contract): user, tool and other
      // non-assistant messages are never removed.
      if (msg.info.role !== "assistant") continue;

      // O15 (reasoning/thinking part strip, openrouter reasoning_details
      // metadata strip), O17 (old tool-error truncation) and O19 (inline
      // <thinking>-tag strip) are all gone — see the header. No part is
      // rewritten on the per-turn path anymore; only whole harness-injected
      // noise messages (O16) are collected for removal below.

      // O16: Collect system-injected messages for removal (deferred — safe splice)
      // Owner-accepted path-2 exception (outside boundary ②'s old-tool/old-
      // error scope): these messages are 100% harness-injected noise
      // (<system-reminder>, emergency warnings, empty text) — no evidence, no
      // decisions, no user bytes. NOT replaced with "[stripped]" — that causes
      // context confusion.
      if (isSystemInjected(msg)) {
        toRemove.push(i);
        stats.system_neutralized++;
      }
    }

    // Apply deferred message removals (reverse order — safe splice)
    for (let r = toRemove.length - 1; r >= 0; r--) {
      messages.splice(toRemove[r], 1);
    }

    if (Object.values(stats).some(v => v > 0)) {
      logger?.debug("messages.transform: stripped", stats);
    }

    // P1: agent-requested compression pass (context_compress tool or subagent).
    // Transient capping is NOT part of this pass — it happens at capture time
    // in tool.execute.after, so there is nothing left to cap here without
    // rewriting already-sent bytes.
    const compressReq = await state.resolveContentAwareCompression(client as never);

    if (state.consumeCompressionTimedOut()) {
      const tuiClient = (client as { tui?: { showToast?: (args: unknown) => Promise<unknown> } })?.tui;
      if (tuiClient?.showToast) {
        tuiClient.showToast({
          body: {
            title: "deep-memory",
            message: "▣ deep-memory | compression timed out (5min)",
            variant: "warning",
            duration: 5000,
          },
        }).catch(() => {});
      }
    }

    if (compressReq) {
      const cutoff = messages.length - compressReq.keepRecent;
      let compressed = 0;
      const recentEdits = state.getRecentEdits();
      const editSet = new Set(recentEdits);
      const staleAction = compression?.retention.stale ?? "delete";

      for (let i = 2; i < cutoff; i++) {
        const msg = messages[i] as { info: { role: string }; parts: unknown[] } | undefined;
        if (!msg?.parts?.length) continue;

        for (const part of msg.parts) {
          const p = part as Record<string, unknown>;
          if (p["type"] !== "tool") continue;
          const toolState = p["state"] as Record<string, unknown> | undefined;
          if (!toolState) continue;
          const toolName = p["tool"] as string | undefined;
          const output = typeof toolState["output"] === "string" ? toolState["output"] : "";
          if (!output) continue;
          // Already-stale outputs (including stale=expand markers carrying a
          // deep_expand hash) are terminal — never re-mark them. A capture-time
          // CCR marker on a READ output is NOT a reason to skip stale
          // classification: summarize caps attach deep_expand(...) to every
          // oversized read, and a read of a file edited afterwards is stale
          // regardless of whether the capture-time cap fired. Non-read tool
          // outputs never classify stale below, so the marker check is not
          // needed here anymore.
          if (output.startsWith("[OUTDATED")) continue;

          // Fresh post-edit reads (captured AFTER the edit, matched to a
          // tracked edit at capture time) hold the CURRENT file content —
          // never mark them OUTDATED. Every read of an edited path is
          // recorded (not only the first stale one); a later edit of that
          // path invalidates the earlier markers, making those reads stale
          // again. Only reads captured BEFORE the current edit are stale.
          const callID = p["callID"] as string | undefined;
          if (state.isFreshReadCall(callID)) continue;

          const decision = classifyForCompression(toolName, output, editSet, projectPath);

          if (decision === "preserve" || decision === "transient") continue;

          if (decision === "stale") {
            // Typed retention (D2 ①): the stale row governs how an outdated
            // read is retired. Default `delete` = the historical marker with
            // no original preserved (the content is stale by definition).
            // `expand` keeps the pre-edit original recoverable via CCR + the
            // `.tool-outputs/` dump; `keep` leaves the outdated bytes alone.
            if (staleAction === "keep") continue;
            if (staleAction === "expand") {
              // Dual recovery channel (原文预落盘): the pre-edit original is
              // persisted to `.tool-outputs/` via stageOriginalOutput BEFORE
              // the marker replaces it, and mirrored into CCR — deep_expand is
              // the pointer, the dump file is the durable copy. A dump failure
              // degrades to CCR-only and must not block the marking.
              let fileNote = "";
              try {
                const staged = await stageOriginalOutput({ projectPath, tool: toolName ?? "unknown", output });
                fileNote = ` Full original: ${staged.path} — use read or grep on that path.`;
              } catch { /* dump failed — CCR-only */ }
              const hash = ccrStore(state, output, "[outdated original]", toolName, undefined, { outdated: true });
              toolState["output"] =
                `[OUTDATED — file was edited since this read.${fileNote} deep_expand("${hash}") restores the original pre-edit content.]`;
            } else {
              toolState["output"] = "[OUTDATED — file was edited since this read. Use read to get current content.]";
            }
            compressed++;
          }
        }
      }

      if (compressReq.summary) {
        // Mark old assistant messages in the compressed zone FIRST, so the
        // summary insert can be placed based on what the pass actually did.
        // NOTE: assistant text is staged in the in-process CCR only (no
        // .tool-outputs dump), so this marker is reversible only within the
        // 30-minute CCR TTL / process lifetime (README recovery surfaces).
        for (let i = 2; i < cutoff; i++) {
          const msg = messages[i] as { info: { role: string }; parts: unknown[] } | undefined;
          if (!msg?.parts) continue;
          if (msg.info.role !== "assistant") continue;
          for (const part of msg.parts) {
            const p = part as Record<string, unknown>;
            if (p["type"] !== "text") continue;
            const text = p["text"] as string;
            if (!text || hasCcrMarker(text)) continue;
            const hash = ccrStore(state, text, "[compressed — see summary block above]", "assistant");
            p["text"] = `[compressed — call deep_expand("${hash}") to restore original]`;
            compressed++;
          }
        }

        const summaryMsg = {
          info: { role: "assistant" },
          parts: [{
            type: "text",
            text: `[compressed-block: messages 1-${cutoff}]\n${compressReq.summary}\n[/compressed-block]`,
          }],
        };

        // Placement is measured, not assumed —
        // see scripts/measure-summary-placement.mts and docs/research/stage4-cache-work.md.
        //
        // When this pass rewrote anything, splicing at `cutoff` costs exactly
        // nothing: the divergence point is set by the rewrites just above, not by
        // the insert, so the ordered placement is free — and order is the reason
        // the block exists.
        //
        // When this pass rewrote nothing, the insert is the ONLY mutation, and a
        // mid-array splice re-prefilled the entire retained tail (8 messages /
        // 656 chars measured). Appending costs zero. Ordering is moot in that
        // case: with no compressed block, there is nothing for the summary to
        // precede.
        if (compressed > 0) {
          messages.splice(cutoff, 0, summaryMsg as never);
        } else {
          messages.push(summaryMsg as never);
          logger?.debug("messages.transform: summary appended (pass compressed nothing)");
        }
      }

      if (compressed > 0) {
        const hasSummary = Boolean(compressReq.summary);
        logger?.debug("messages.transform: content-aware compression", { compressed, summaryLen: compressReq.summary.length, emptySummary: !hasSummary });

        const tuiClient = (client as { tui?: { showToast?: (args: unknown) => Promise<unknown> } })?.tui;
        if (tuiClient?.showToast) {
          tuiClient.showToast({
            body: {
              title: "deep-memory",
              // Empty-summary fallback (summary === ""): no summary block is
              // inserted — don't claim one in the toast.
              message: hasSummary
                ? `▣ deep-memory | context compressed: ${cutoff} msgs → summary block (${compressed} outputs compressed)`
                : `▣ deep-memory | context compressed: ${cutoff} msgs (${compressed} outputs cleaned; empty-summary mode)`,
              variant: "info",
              duration: 5000,
            },
          }).catch(() => {});
        }
      }
    }

    const pipelineResult = runCompressionPipeline({
      messages: output.messages as never,
      state,
      retention: compression?.retention,
      sessionID: (input as Record<string, unknown>)["sessionID"] as string | undefined,
      logger,
    });

    const ds = pipelineResult.stats;
    if (ds.toolDedup > 0 || ds.errorPurge > 0) {
      logger?.debug("messages.transform: deep compression", { ...ds });
    }
  };
}
