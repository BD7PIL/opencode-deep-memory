/**
 * Checkpoint raw-dump disk cap + rotation.
 *
 * The raw dump (checkpoint.raw.json) previously had NO size limit and NO
 * retention — three distinct dumps on one machine summed ≈292MB (H2§3.4).
 * This module bounds the disk backup only:
 *   - per-file cap: a dump over CHECKPOINT_RAW_CAP_BYTES is truncated to fit,
 *     keeping the NEWEST messages (the head of history is the oldest and least
 *     useful) and a truncation record inside the JSON — the dump stays valid
 *     JSON so the heuristic extraction and memory_expand keep working. Floor:
 *     a cap below the bare skeleton's compact size cannot be honored by any
 *     shape-valid dump; that last resort reports its true size in keptBytes;
 *   - retention: the most recent CHECKPOINT_KEEP dumps survive as files
 *     (current checkpoint.raw.json + archives under .deep-memory/checkpoints/),
 *     older archives are deleted on rotation.
 *
 * The cap NEVER touches compression behavior: heuristics extraction runs on
 * the full in-memory message list, not on the truncated dump — only what sits
 * on disk is bounded.
 */

import { readdir, rename, stat, unlink } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";

import { clipUtf8Safe, countCodePoints, sliceCodePoints } from "../compress/capture-cap.js";
import { projectMemoryDir } from "../shared/paths.js";

/** Per-file cap for checkpoint.raw.json: 20MB — default ratified by the owner on 2026-12-22 (追认). */
export const CHECKPOINT_RAW_CAP_BYTES = 20 * 1024 * 1024;

/** Retention: the most recent 3 dumps survive (current + newest archives) — default ratified by the owner on 2026-12-22 (追认). */
export const CHECKPOINT_KEEP = 3;

/** Archive directory for superseded dumps, under the project memory dir. */
export const CHECKPOINT_ARCHIVE_DIR = "checkpoints";

export interface RawDumpShape {
  capturedAt: string;
  sessionID: string;
  messageCount: number;
  messages: unknown[];
}

export interface RawDumpTruncation {
  capBytes: number;
  originalBytes: number;
  keptBytes: number;
  totalMessages: number;
  keptMessages: number;
}

export interface RawDumpCapResult {
  /** JSON text ready to write to disk. */
  payload: string;
  truncated: boolean;
  truncation?: RawDumpTruncation;
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

/**
 * Structural/identity keys that must NEVER be clipped by the disk cap:
 * memory_expand looks messages up by `info.id`; heuristics branch on
 * `info.role`, `part.type`, `part.tool`, `part.state.status`, etc. Clipping
 * them ("assistant" → "assi", "completed" → "comp") left valid JSON that no
 * longer worked. When a message cannot fit without touching these, clipping
 * gives up and the message is dropped whole (skeleton fallback) instead.
 */
const STRUCTURAL_KEYS = new Set([
  "id",
  "role",
  "type",
  "status",
  "tool",
  "callID",
  "sessionID",
]);

interface ClippableString {
  container: Record<string, unknown>;
  key: string;
  text: string;
  bytes: number;
}

/**
 * Walk a value and collect every clippable string with its container+key:
 * object properties (except STRUCTURAL_KEYS) and strings inside arrays (the
 * array element holds the string; e.g. `state.input.files: [giant]`). The
 * depth ceiling is generous (32) so nested tool inputs are reached; previously
 * the ceiling was 6 and array-element strings were skipped entirely, so a
 * 21MB `input.files:[giant]` made the whole newest message be dropped.
 */
function collectStrings(value: unknown, out: ClippableString[] = [], depth = 0): ClippableString[] {
  if (depth > 32) return out;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      if (typeof item === "string" && item.length > 0) {
        out.push({
          container: value as unknown as Record<string, unknown>,
          key: String(i),
          text: item,
          bytes: byteLength(item),
        });
      } else if (item && typeof item === "object") {
        collectStrings(item, out, depth + 1);
      }
    }
    return out;
  }
  if (typeof value !== "object" || value === null) return out;
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (STRUCTURAL_KEYS.has(key)) continue;
    const item = record[key];
    if (typeof item === "string" && item.length > 0) {
      out.push({ container: record, key, text: item, bytes: byteLength(item) });
    } else if (item && typeof item === "object") {
      collectStrings(item, out, depth + 1);
    }
  }
  return out;
}

/**
 * Clip a string value to `maxChars` code points (surrogate-pair safe). The
 * omission marker form is used only when it actually saves bytes; a tiny
 * string that would GROW under the marker (structural, not content pressure)
 * is bare-sliced instead so a tight cap can still fit.
 */
function shrinkValue(text: string, maxChars: number): string {
  if (countCodePoints(text) <= maxChars) return text;
  const withMarker = clipUtf8Safe(text, maxChars);
  if (byteLength(withMarker) < byteLength(text)) return withMarker;
  return sliceCodePoints(text, 0, maxChars);
}

/**
 * Force one message's serialization under `budget` bytes by clipping its
 * string values. Deterministic: largest string first; every round strictly
 * reduces the serialized size (or returns undefined once nothing can shrink).
 * Returns the clipped message, or undefined when the skeleton cannot fit
 * even with every string shrunk.
 *
 * Clipping NEVER aborts just because bytes OUTSIDE the longest string already
 * exceed the budget: a message with several dominant strings (4 × 7MB at a
 * 20MB cap) or line-heavy structure needs the largest strings clipped one
 * after another. With allowance ≤ 0 the longest string is halved (and
 * eventually bare-sliced) so the next round can address the next-largest
 * string.
 */
function clipMessageToBudget(message: unknown, budget: number): unknown | undefined {
  let serialized = JSON.stringify(message, null, 2);
  if (serialized === undefined) return undefined;
  // Round ceiling: each round shrinks one string by ≥1 byte (usually far
  // more); 512 covers many-string messages plus the halving depth.
  for (let round = 0; round < 512 && byteLength(serialized) > budget; round++) {
    const strings = collectStrings(message).sort((a, b) => b.bytes - a.bytes);
    // Choose the largest string that can still shrink (>= 2 code points).
    // A 1-code-point string may be byte-large (an emoji is 4 UTF-8 bytes but
    // 1 code point) yet cannot shrink; returning undefined just because the
    // BYTE-longest string is such a scalar dropped the whole message even
    // when shorter multi-code-point strings still had room to clip.
    let longest: ClippableString | undefined;
    let cpLen = 0;
    for (const candidate of strings) {
      const cps = countCodePoints(candidate.text);
      if (cps > 1) {
        longest = candidate;
        cpLen = cps;
        break;
      }
    }
    if (!longest) return undefined; // nothing left to shrink
    const otherBytes = byteLength(serialized) - longest.bytes;
    const allowance = budget - otherBytes - 64;
    // Convert a byte allowance into a conservative char count (UTF-8 ≤ 4
    // bytes/char… astral pairs need 2 UTF-16 units per 4 bytes; /4 covers it).
    // When allowance ≤ 0 (the rest already exceeds the budget) halve the
    // longest string so the loop keeps making progress.
    let maxChars = allowance > 0
      ? Math.max(1, Math.floor(allowance / 4))
      : Math.max(1, Math.floor(cpLen / 2));
    if (maxChars >= cpLen) maxChars = cpLen - 1; // strict progress
    const next = shrinkValue(longest.text, maxChars);
    if (byteLength(next) >= longest.bytes) return undefined; // cannot shrink profitably
    longest.container[longest.key] = next;
    serialized = JSON.stringify(message, null, 2);
    if (serialized === undefined) return undefined;
  }
  if (byteLength(serialized) > budget) return undefined;
  return message;
}

/**
 * Cap the raw dump to one file's byte budget. Over-budget dumps keep the
 * newest messages (newest-first walk) and record the truncation in the JSON.
 */
export function capRawDump(dump: RawDumpShape, capBytes = CHECKPOINT_RAW_CAP_BYTES): RawDumpCapResult {
  const full = JSON.stringify(dump, null, 2) ?? "{}";
  const originalBytes = byteLength(full);
  if (originalBytes <= capBytes) {
    return { payload: full, truncated: false };
  }

  // Skeleton without messages, plus room for the truncation record.
  const base: Record<string, unknown> = {
    capturedAt: dump.capturedAt,
    sessionID: dump.sessionID,
    messageCount: dump.messageCount,
    messages: [] as unknown[],
    truncation: {
      truncated: true,
      capBytes,
      originalBytes,
      totalMessages: dump.messages.length,
      keptMessages: 0,
      truncatedAt: new Date().toISOString(),
    },
  };
  const baseBytes = byteLength(JSON.stringify(base, null, 2));
  const messageBudget = capBytes - baseBytes - 32; // slack for commas/estimates

  if (messageBudget <= 0) {
    // Degenerate cap: no message can fit, but the skeleton must still honor
    // the cap as far as physics allows — fall back to COMPACT serialization
    // when the pretty skeleton alone overshoots. A cap below the irreducible
    // skeleton floor (compact JSON of shape + truncation record) cannot be
    // honored by ANY shape-valid dump; that last-resort payload reports its
    // true size in keptBytes (which may exceed capBytes — by contract, and
    // memory_expand only reads `.messages`, which stays `[]`).
    const pretty = JSON.stringify(base, null, 2) ?? "{}";
    const compact = JSON.stringify(base) ?? "{}";
    const payload = byteLength(pretty) <= capBytes ? pretty : compact;
    return {
      payload,
      truncated: true,
      truncation: {
        capBytes,
        originalBytes,
        keptBytes: byteLength(payload),
        totalMessages: dump.messages.length,
        keptMessages: 0,
      },
    };
  }

  // Newest-first accumulation BY ESTIMATE: each message's standalone
  // serialization + 1 byte of separator slack.
  let used = 0;
  let keptStart = dump.messages.length;
  for (let i = dump.messages.length - 1; i >= 0; i--) {
    const size = byteLength(JSON.stringify(dump.messages[i], null, 2)) + 1;
    if (used + size > messageBudget) break;
    used += size;
    keptStart = i;
  }

  const truncationRecord = base["truncation"] as Record<string, unknown>;

  // ⑤ Post-serialization byteLength re-check (帽精度): the estimate above
  // measures each message's STANDALONE serialization, but once embedded in the
  // base object every line gains the messages-array indentation and the
  // separator is `,\n` (2 bytes), not 1 — structure-heavy messages (many
  // parts, deep nesting) overshoot by more than the 32-byte slack covers.
  // Serialize, VERIFY, shed the oldest kept message, rewrite — until the
  // payload actually fits the cap. The single-message clip path is the bottom
  // fallback; the bare skeleton is the last resort.
  let payload = "";
  let keptMessages = 0;
  for (let guard = 0; guard <= dump.messages.length + 2; guard++) {
    let kept: unknown[] = keptStart < dump.messages.length ? dump.messages.slice(keptStart) : [];
    // The estimate kept nothing but messages exist: clip the single newest
    // message instead of dropping everything. The clip works by ASSIGNMENT
    // (clipMessageToBudget writes container[key]), so the message must be
    // deep-copied first — `dump.messages` aliases the caller's in-memory list
    // (capture.ts passes `result.data` through), and the disk cap must never
    // rewrite what heuristics extraction reads (帽限磁盘备份，不限压缩行为).
    // JSON round-trip rather than structuredClone: the budget math measures
    // this exact JSON serialization, so the copy must serialize
    // byte-identically; the payload originated as SDK/HTTP JSON, making the
    // round-trip lossless.
    if (kept.length === 0 && dump.messages.length > 0 && keptStart >= dump.messages.length) {
      const newest = dump.messages[dump.messages.length - 1];
      const copy = JSON.parse(JSON.stringify(newest)) as unknown;
      const clipped = clipMessageToBudget(copy, messageBudget);
      if (clipped !== undefined) {
        kept = [clipped];
        keptStart = dump.messages.length - 1;
      }
    }
    base["messages"] = kept;
    truncationRecord["keptMessages"] = kept.length;
    payload = JSON.stringify(base, null, 2) ?? "{}";
    keptMessages = kept.length;
    if (byteLength(payload) <= capBytes) break;
    if (kept.length > 1) {
      keptStart += 1; // shed the oldest kept message, rewrite
      continue;
    }
    if (kept.length === 1) {
      // Bottom fallback: the lone kept message still overshoots once embedded
      // (indent overhead on a line-heavy message). Re-clip a fresh COPY with a
      // smaller standalone budget. A fixed 0.75× ladder skipped feasible
      // budgets when its first step fell below the message's structural floor
      // (clip returned undefined) and the ladder aborted: keep the failed
      // budget as a lower bound and binary-search between it and the
      // defined-but-too-big upper bound instead.
      const sourceMessage = dump.messages[keptStart];
      const tryBudget = (budget: number): string | undefined => {
        const copy = JSON.parse(JSON.stringify(sourceMessage)) as unknown;
        const placed = clipMessageToBudget(copy, budget);
        if (placed === undefined) return undefined;
        base["messages"] = [placed];
        truncationRecord["keptMessages"] = 1;
        const candidatePayload = JSON.stringify(base, null, 2) ?? "{}";
        return candidatePayload;
      };
      let highFail = messageBudget; // standalone clip existed at messageBudget, embedded payload overshot
      let lowFail = -1; // known below the message's structural floor
      let budget = Math.floor(messageBudget * 0.75);
      let found = false;
      for (let round = 0; round < 32 && budget > 0; round++) {
        const candidatePayload = tryBudget(budget);
        if (candidatePayload === undefined) {
          lowFail = budget;
          const mid = Math.floor((lowFail + highFail) / 2);
          if (mid <= lowFail || mid >= highFail) break;
          budget = mid;
          continue;
        }
        if (byteLength(candidatePayload) <= capBytes) {
          payload = candidatePayload;
          keptMessages = 1;
          found = true;
          break;
        }
        highFail = budget;
        if (lowFail >= 0) {
          const mid = Math.floor((lowFail + highFail) / 2);
          if (mid <= lowFail || mid >= highFail) break;
          budget = mid;
        } else {
          budget = Math.floor(highFail * 0.75);
        }
      }
      if (!found) {
        base["messages"] = [];
        truncationRecord["keptMessages"] = 0;
        payload = JSON.stringify(base, null, 2) ?? "{}";
        keptMessages = 0;
      }
    }
    break; // kept.length === 0 (or the fallback above finished)
  }

  return {
    payload,
    truncated: true,
    truncation: {
      capBytes,
      originalBytes,
      keptBytes: byteLength(payload),
      totalMessages: dump.messages.length,
      keptMessages,
    },
  };
}

export interface ArchiveResult {
  /** Archive file the previous current dump moved to (undefined when none existed). */
  archived?: string;
  /** Archive files deleted by retention pruning. */
  pruned: string[];
}

function archiveDirFor(projectPath: string, env?: NodeJS.ProcessEnv): string {
  return path.join(projectMemoryDir(projectPath, env), CHECKPOINT_ARCHIVE_DIR);
}

function timestampName(date: Date, suffix: number): string {
  const iso = date.toISOString().replace(/[:.]/g, "-");
  // Fixed-width sequence so lexicographic name order == chronological order
  // even when two dumps share an mtime (ties stay deterministic).
  return `checkpoint-${iso}-${String(suffix).padStart(4, "0")}.raw.json`;
}

/**
 * Move the current checkpoint.raw.json into the archive directory (named by
 * its mtime — the compaction that produced it) and prune superseded archives
 * to `keep - 1` entries — reserving one slot for the new current dump the
 * caller writes immediately after, so total dumps on disk stay ≤ keep.
 *
 * Call BEFORE writing the new dump. The current path stays the stable pointer
 * (memory_expand reads it); archives hold history only.
 */
export async function rotateRawDumps(
  projectPath: string,
  keep = CHECKPOINT_KEEP,
  env?: NodeJS.ProcessEnv,
): Promise<ArchiveResult> {
  const dir = archiveDirFor(projectPath, env);
  const currentPath = path.join(projectMemoryDir(projectPath, env), "checkpoint.raw.json");
  const result: ArchiveResult = { pruned: [] };

  if (existsSync(currentPath)) {
    const { mkdir } = await import("node:fs/promises");
    await mkdir(dir, { recursive: true });
    const mtime = (await stat(currentPath)).mtime;
    let name = timestampName(mtime, 0);
    let suffix = 0;
    while (existsSync(path.join(dir, name))) {
      suffix += 1;
      name = timestampName(mtime, suffix);
    }
    const target = path.join(dir, name);
    try {
      await rename(currentPath, target);
      result.archived = target;
    } catch {
      // Cross-volume or locked: skip archiving rather than lose the new dump.
      result.archived = undefined;
    }
  }

  result.pruned = await pruneArchives(dir, Math.max(0, keep - 1));
  return result;
}

/** Prune the archive directory to at most `maxArchives` files (oldest deleted first). */
async function pruneArchives(dir: string, maxArchives: number): Promise<string[]> {
  const pruned: string[] = [];
  if (maxArchives < 0) return pruned;
  let archives: Array<{ path: string; mtimeMs: number; name: string }> = [];
  try {
    for (const entry of await readdir(dir)) {
      if (!entry.endsWith(".raw.json")) continue;
      const filePath = path.join(dir, entry);
      archives.push({ path: filePath, mtimeMs: (await stat(filePath)).mtimeMs, name: entry });
    }
  } catch {
    return pruned; // no archive dir yet
  }
  // Newest first. The name embeds the archived file's mtime plus a fixed-width
  // sequence, so for equal mtimes lexicographic name order is still the
  // chronological one — pruning stays deterministic when dumps share a timestamp.
  archives.sort((a, b) => (b.mtimeMs - a.mtimeMs) || (b.name < a.name ? -1 : b.name > a.name ? 1 : 0));
  // Delete the OLDEST `excess` entries — the tail of the newest-first list.
  let excess = archives.length - maxArchives;
  for (let i = archives.length - 1; i >= 0 && excess > 0; i--, excess--) {
    try {
      await unlink(archives[i].path);
      pruned.push(archives[i].path);
    } catch {
      // best-effort
    }
  }
  return pruned;
}

/**
 * Enforce retention: keep the newest `keep` dumps across current + archives.
 * Archives are ordered by file mtime; the current dump (when present) always
 * counts as the newest. Oldest archives are deleted first.
 */
export async function pruneRawDumps(
  projectPath: string,
  keep = CHECKPOINT_KEEP,
  env?: NodeJS.ProcessEnv,
): Promise<string[]> {
  const dir = archiveDirFor(projectPath, env);
  const currentPath = path.join(projectMemoryDir(projectPath, env), "checkpoint.raw.json");
  const hasCurrent = existsSync(currentPath);
  return pruneArchives(dir, Math.max(0, keep - (hasCurrent ? 1 : 0)));
}

/** One-line human record for checkpoint.md when a dump was truncated. */
export function renderTruncationLine(info: RawDumpTruncation, dumpPath: string): string {
  return (
    `- raw dump 已截断: original ${info.originalBytes} B > cap ${info.capBytes} B, ` +
    `kept ${info.keptMessages}/${info.totalMessages} messages; ` +
    `dump pointer: ${dumpPath}`
  );
}
