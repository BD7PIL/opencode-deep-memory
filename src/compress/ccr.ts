import { createHash } from "node:crypto";
import type { PluginState } from "../hooks/shared-state.js";

/**
 * Retrieval TTL for CCR entries — deep_expand's documented 30-minute window
 * (README "Recovery surfaces and their limits": in-process cache only, TTL
 * 30 minutes, LRU-evicted above 200 entries, never reads disk). Exported so
 * the in-memory lazy sweep in PluginState.ccStore reuses the SAME constant
 * instead of a drifting literal.
 */
export const CCR_TTL_MS = 30 * 60 * 1000;

/**
 * The exact deep_expand pointer DM injects: `deep_expand("<24-hex>")`
 * (ccrStore hashes are sha256 hex sliced to 24 chars; placeholder hashes use
 * the same width). Matching the COMPLETE pointer form — not the bare
 * substring "deep_expand(" — keeps the already-capped / already-marked guards
 * from skipping outputs that merely mention the function name (a README read
 * or source file view, for example).
 */
export const CCR_MARKER_RE = /deep_expand\("[0-9a-f]{24}"\)/;

/** True when `text` carries a DM-injected `deep_expand("<hash>")` pointer. */
export function hasCcrMarker(text: string): boolean {
  return CCR_MARKER_RE.test(text);
}

export function ccrStore(
  state: PluginState,
  original: string,
  compressed: string,
  toolName?: string,
  callID?: string,
  opts?: { outdated?: boolean },
): string {
  const hash = sha256(original).slice(0, 24);
  state.ccStore(hash, {
    hash,
    original,
    compressed,
    createdAt: Date.now(),
    toolName,
    callID,
    ...(opts?.outdated ? { outdated: true } : {}),
  });
  return hash;
}

export function ccrRetrieve(state: PluginState, hash: string): string | undefined {
  const entry = state.ccrGet(hash);
  if (!entry) return undefined;
  if (Date.now() - entry.createdAt > CCR_TTL_MS) return undefined;
  return entry.original;
}

export function ccrInjectMarker(compressed: string, hash: string): string {
  return `${compressed}\n[compressed — call deep_expand("${hash}") to restore original]`;
}

function sha256(data: string): string {
  return createHash("sha256").update(data).digest("hex");
}
