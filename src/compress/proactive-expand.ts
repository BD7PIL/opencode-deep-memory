/**
 * Proactive expansion (G9 Headroom pattern).
 *
 * When the user's latest message relates to previously compressed tool output,
 * auto-restore that content BEFORE the agent asks for it. This prevents the
 * "I know this was compressed but I don't remember the hash" failure mode.
 *
 * Uses entity extraction (v0.12.1) + Jaccard overlap for relevance matching.
 * Throttled to once per 3 seconds to amortize cost.
 *
 * CACHE DISCIPLINE: the restoration rides the target user message — the last
 * user message carrying text, i.e. the query source (query extraction, marker
 * filtering and annotation all use that SAME message), never the compressed
 * tool output it refers to. That output sits mid-history, so annotating it in
 * place invalidated every message after it — potentially the whole
 * conversation — to inject at most 3000 code points of preview (up to
 * ~12 KB for astral-dense text; the preview is code-point sliced). When the
 * target user message is the array end (the usual turn shape) the only bytes
 * that must be prefilled are the bytes actually added. The idempotency marker
 * is per (message, hash): one pass appends up to MAX_RESTORES_PER_TURN (2)
 * DIFFERENT-hash annotations to the target message. Already-annotated hashes
 * are filtered out BEFORE the top-N pick, so new matches are not starved by
 * present ones. Query extraction ignores G9's own appended annotation parts,
 * so the query entity set stays the ORIGINAL user text across passes
 * (restored preview entities never leak back into the match set).
 *
 * NOT idempotent across passes while the quota is still draining: if MORE
 * than 2 matching CCR entries exist, later passes (after the 3s throttle)
 * keep appending the remaining ALREADY-MATCHED hashes to the same fixed
 * message array even when no new CCR entry or message appeared (pass 1: 2,
 * pass 2: the next ones, …). A fixed state is therefore a no-op only once
 * every matching hash is annotated — each append is its own per-pass
 * mutation, not one-per-new-event. When any messages trail the target user
 * message (tool-loop shape, or an attachment-only trailing user message)
 * every append rewrites bytes from that position onward — the accepted cost
 * of this owner-accepted exception.
 */

import type { PluginState } from "../hooks/shared-state.js";
import { extractEntities, entityOverlap } from "../shared/entity-extract.js";
import { countCodePoints, sliceCodePoints } from "./capture-cap.js";

/** Entity overlap threshold for auto-restore (0.4 = 40% shared entities). */
const PROACTIVE_THRESHOLD = 0.4;

/** Minimum CCR entry original size to bother restoring (skip tiny entries). */
const MIN_RESTORE_SIZE = 200;

/** Max entries to restore per turn (prevent context flood). */
const MAX_RESTORES_PER_TURN = 2;

/**
 * Shape of a part appended by annotateUserMessage(): `[auto-restored:<24-hex>]`
 * immediately followed by the `\n[auto-restored — …]` header. Used to exclude
 * G9's own annotations from query entity extraction on later passes.
 */
const G9_ANNOTATION_PART_RE = /^\[auto-restored:[0-9a-f]{24}\]\n\[auto-restored — /;

interface MessageLike {
  info?: { role?: string };
  parts?: Array<{ type?: string; text?: string }>;
}

/**
 * Check if the user's latest message relates to any compressed content.
 * If so, annotate the compressed tool output with the original content.
 *
 * @returns number of entries auto-restored (0 if none matched or throttled)
 */
export async function maybeProactiveExpand(
  state: PluginState,
  messages: MessageLike[],
): Promise<number> {
  // Throttle: skip if checked within last 3 seconds
  if (!state.canCheckProactiveExpansion()) return 0;
  state.recordProactiveCheck();

  // The TARGET user message is the last user message carrying text (the
  // query source). Query extraction, marker filtering and annotation all use
  // THIS one message: a newer user message with only attachments/empty text
  // must not diverge the filter target from the write target.
  const targetUser = findLatestUserMessage(messages);
  if (!targetUser?.parts) return 0;
  const userText = userMessageText(targetUser);
  if (!userText || userText.length < 5) return 0;

  // Extract entities from the user's query
  const queryEntities = extractEntities(userText);
  if (queryEntities.length === 0) return 0;

  // Get non-expired CCR entries
  const entries = state.ccrEntries();
  if (entries.length === 0) return 0;

  // Find matching entries
  const matches: Array<{ entry: typeof entries[0]; overlap: number }> = [];
  for (const entry of entries) {
    // Defense in depth: ccrEntries() already excludes outdated entries, but
    // stale=expand's pre-edit originals must never be auto-restored by G9.
    if (entry.outdated) continue;
    if (entry.original.length < MIN_RESTORE_SIZE) continue;
    const docEntities = extractEntities(entry.original);
    if (docEntities.length === 0) continue;
    const overlap = entityOverlap(queryEntities, docEntities);
    if (overlap >= PROACTIVE_THRESHOLD) {
      matches.push({ entry, overlap });
    }
  }

  if (matches.length === 0) return 0;

  // Filter out hashes ALREADY annotated on the TARGET user message BEFORE the
  // top-N slice: otherwise already-present high-overlap entries fill the two
  // slots every pass and a new lower-overlap match is starved forever.
  const targetParts = targetUser.parts;
  const unannotated = matches.filter(
    ({ entry }) => !targetParts.some((part) => typeof part.text === "string" && part.text.includes(`[auto-restored:${entry.hash}]`)),
  );
  if (unannotated.length === 0) return 0;

  // Sort by overlap descending, take top N of the still-unannotated matches
  unannotated.sort((a, b) => b.overlap - a.overlap);
  const toRestore = unannotated.slice(0, MAX_RESTORES_PER_TURN);

  // Annotate the compressed tool output messages with restored content
  let restored = 0;
  for (const { entry, overlap } of toRestore) {
    const annotation = formatRestoration(entry, overlap);
    if (annotateUserMessage(targetUser, entry.hash, annotation)) {
      restored++;
    }
  }

  return restored;
}

function findLatestUserMessage(messages: MessageLike[]): MessageLike | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.info?.role !== "user" || !msg.parts) continue;
    if (msg.parts.some((part) => part.type === "text" && part.text)) return msg;
  }
  return undefined;
}

function userMessageText(msg: MessageLike): string {
  if (!msg.parts) return "";
  const texts: string[] = [];
  for (const part of msg.parts) {
    if (part.type !== "text" || !part.text) continue;
    // G9's own previously appended restoration parts are NOT query text —
    // including them leaked preview entities into the Jaccard match set and
    // broke the fixed-state quota-drain guarantee (C stopped matching on pass 2).
    if (G9_ANNOTATION_PART_RE.test(part.text)) continue;
    texts.push(part.text);
  }
  return texts.join(" ");
}

function formatRestoration(
  entry: { hash: string; original: string; toolName?: string },
  overlap: number,
): string {
  // Code-point safe preview: UTF-16 .slice(0, 3000) could split a surrogate
  // pair at the boundary; count/slice scan code points without materializing
  // the whole CCR original (large originals would be allocated as arrays).
  const total = countCodePoints(entry.original);
  const preview = sliceCodePoints(entry.original, 0, 3000);
  return `\n[auto-restored — ${(overlap * 100).toFixed(0)}% entity overlap with your query${entry.toolName ? ` (${entry.toolName})` : ""}]\n${preview}${total > 3000 ? "\n[... truncated at 3K chars]" : ""}`;
}

/**
 * Append the restoration to the TARGET user message (the same message the
 * query came from) and return whether it landed.
 *
 * Returns false when this restoration is already present: the transform runs
 * once per request inside a tool loop, so appending unconditionally would
 * duplicate the annotation and churn the very bytes it exists to protect.
 */
function annotateUserMessage(
  target: MessageLike,
  hash: string,
  annotation: string,
): boolean {
  const marker = `[auto-restored:${hash}]`;
  if (!target.parts) return false;
  if (target.parts.some((part) => typeof part.text === "string" && part.text.includes(marker))) {
    return false;
  }
  target.parts.push({ type: "text", text: `${marker}${annotation}` });
  return true;
}
