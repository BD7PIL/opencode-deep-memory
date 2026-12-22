/**
 * Cross-hook in-memory state for opencode-deep-memory plugin.
 *
 * 0.17: the memory layer is gone — this state now serves the deterministic
 * compression layer only (model records for the compression subagent, CCR,
 * edit tracking, the context_compress request, notifications). The
 * consolidation pending-state, MEMORY.md cache, whisper/nudge counters and
 * tool-signature dedup all lived only for the removed features and were
 * deleted with them.
 */

import { CCR_TTL_MS } from "../compress/ccr.js";
import { pathsReferToSameFile } from "../compress/classifier.js";

/**
 * Stats from the deep compression pipeline. Former fields are gone with their
 * producers: `nudgeInjected` / `jsonCrushed` were always dead-zero after the
 * memory-layer strip (⑨), and `toolOutputCompressed` / `ccrStored` died when
 * output capping moved to capture time (tool.execute.after) and the per-turn
 * pass stopped truncating mid-history bytes (类盲帽收编).
 *
 * The former PendingNotify / mergeNotify / consumePendingNotify channel is
 * ALSO gone: its only reader (src/hooks/chat-message.ts stat toasts) was
 * removed with the memory layer, leaving mergeNotify writing into a buffer
 * nobody consumed.
 */
export interface DeepCompressionStats {
  toolDedup: number;
  errorPurge: number;
  pressureLevel: "low" | "medium" | "high";
  estimatedTokens: number;
}

/** CCR (Compress-Cache-Retrieve) entry. */
export interface CCRCacheEntry {
  hash: string;
  original: string;
  compressed: string;
  createdAt: number;
  toolName?: string;
  callID?: string;
  /** Pre-edit content retired by stale=expand: retrievable via deep_expand, but never offered to G9 proactive expansion. */
  outdated?: boolean;
}

type SubagentClient = {
  session: {
    messages: (args: { path: { id: string }; query?: { limit?: number } }) => Promise<{ data?: Array<Record<string, unknown>> }>;
  };
};

export class PluginState {
  private _agents = new Map<string, string>();
  private _models = new Map<string, { providerID: string; modelID: string }>();
  private _projectModel: { providerID: string; modelID: string } | undefined;
  private _fallbackModel: { providerID: string; modelID: string } | undefined;
  private _ccrCache = new Map<string, CCRCacheEntry>();
  private _lastCCRCleanup = 0;
  private _lastInputTokens = 0;
  private _modelContextWindow = 0;
  private _recentEdits = new Set<string>();
  /** Subset of `_recentEdits` already matched by a fresh post-edit read (capture-time stale skip only). */
  private _freshReadEdits = new Set<string>();
  /**
   * callIDs of reads the capture hook matched to a tracked edit (fresh
   * post-edit reads — they returned the current file content after an edit),
   * mapped to the edit ref they were fresh against. Path 4 skips these so a
   * current read is never replaced with `[OUTDATED …]`. A NEW edit of the
   * same path deletes the matching entries, so reads taken before that edit
   * become stale again. Bounded like the processed-callID guard.
   */
  private _freshReadCallIDs = new Map<string, string>();
  private static readonly FRESH_READ_CALL_LIMIT = 500;
  private _pendingContentAwareCompression: { keepRecent: number; summary: string; requestedAt: number; subSessionID?: string } | undefined;
  private _compressionTimedOut = false;
  private _lastProactiveCheck = 0;
  private static readonly PROACTIVE_THROTTLE_MS = 3_000;
  /**
   * G9 proactive expansion's own recency window for ccrEntries(): entries
   * older than this are not candidates for auto-restore previews. This is
   * NOT CCR_TTL_MS (30min, ccr.ts) — retrieval keeps working far beyond this
   * window; the narrower 5min bound only limits what G9 proactively offers.
   */
  private static readonly G9_PROACTIVE_RECENCY_MS = 300_000;
  /**
   * IDs of sub-sessions this plugin spawned (compression summarization).
   * Restores a cheap guard for hooks that must not recurse on our own
   * sub-sessions; the idle consolidation cascade it once prevented is gone
   * with the memory layer, but the marker stays zero-cost.
   */
  private _spawnedSubSessionIDs = new Set<string>();

  agentOf(sessionID: string): string | undefined {
    return this._agents.get(sessionID);
  }

  recordAgent(sessionID: string, agent: string): void {
    this._agents.set(sessionID, agent);
  }

  forgetAgent(sessionID: string): void {
    this._agents.delete(sessionID);
    this._models.delete(sessionID);
    this._spawnedSubSessionIDs.delete(sessionID);
  }

  /**
   * Mark a sub-session ID as plugin-spawned. Call right after
   * `client.session.create` succeeds for a compression sub-session.
   */
  markSubSessionSpawned(subSessionID: string): void {
    if (subSessionID) this._spawnedSubSessionIDs.add(subSessionID);
  }

  /** Returns true if this sessionID was created by the plugin itself. */
  isSpawnedSubSession(sessionID: string): boolean {
    return this._spawnedSubSessionIDs.has(sessionID);
  }

  recordModel(sessionID: string, model: { providerID: string; modelID: string }): void {
    this._models.set(sessionID, model);
    this._projectModel = model;
  }

  modelOf(sessionID: string): { providerID: string; modelID: string } | undefined {
    return this._models.get(sessionID);
  }

  projectModel(): { providerID: string; modelID: string } | undefined {
    return this._projectModel;
  }

  recordFallbackModel(model: { providerID: string; modelID: string }): void {
    this._fallbackModel = model;
  }

  bestModel(): { providerID: string; modelID: string } | undefined {
    return this._projectModel ?? this._fallbackModel;
  }

  ccStore(hash: string, entry: CCRCacheEntry): void {
    const now = Date.now();
    // Lazy eviction: sweep only every 30s to amortize cost
    if (now - this._lastCCRCleanup > 30000) {
      for (const [k, v] of this._ccrCache) {
        // Must match ccr.ts CCR_TTL_MS (30min) — deep_expand's documented
        // window. Sweeping at the old 5min silently destroyed entries the
        // retrieval TTL still promised (③). Uses the exported constant
        // directly — no independently drifting literal.
        if (now - v.createdAt > CCR_TTL_MS) this._ccrCache.delete(k);
      }
      // LRU: if still over cap, delete oldest N (Map iteration order = insertion order)
      if (this._ccrCache.size > 200) {
        const excess = this._ccrCache.size - 150;
        const oldest = [...this._ccrCache.keys()].slice(0, excess);
        for (const k of oldest) this._ccrCache.delete(k);
      }
      this._lastCCRCleanup = now;
    }
    this._ccrCache.set(hash, entry);
  }

  ccrGet(hash: string): CCRCacheEntry | undefined {
    return this._ccrCache.get(hash);
  }

  /**
   * Iterate CCR entries still recent enough for proactive expansion (G9's
   * recency window — NOT the retrieval TTL; older entries still serve
   * deep_expand). Entries flagged `outdated` (stale=expand's pre-edit
   * originals) are excluded: G9 must never auto-restore superseded content
   * into the current context; deep_expand still retrieves them via ccrGet.
   * Returns array sorted by createdAt descending (newest first).
   */
  ccrEntries(): CCRCacheEntry[] {
    const now = Date.now();
    const result: CCRCacheEntry[] = [];
    for (const [, entry] of this._ccrCache) {
      // Stale=expand's pre-edit originals stay retrievable but are not G9
      // proactive-restore candidates.
      if (entry.outdated) continue;
      // G9's own recency window (NOT the CCR_TTL_MS retrieval TTL): entries
      // past it still serve deep_expand, they just stop being offered
      // proactively. See G9_PROACTIVE_RECENCY_MS above.
      if (now - entry.createdAt > PluginState.G9_PROACTIVE_RECENCY_MS) continue;
      result.push(entry);
    }
    result.sort((a, b) => b.createdAt - a.createdAt);
    return result;
  }

  /** G9 proactive expansion throttle: at most one check per 3 seconds. */
  canCheckProactiveExpansion(): boolean {
    return Date.now() - this._lastProactiveCheck > PluginState.PROACTIVE_THROTTLE_MS;
  }

  recordProactiveCheck(): void {
    this._lastProactiveCheck = Date.now();
  }

  recordInputTokens(tokens: number): void {
    this._lastInputTokens = tokens;
  }

  lastInputTokens(): number {
    return this._lastInputTokens;
  }

  getModelContextWindow(): number {
    return this._modelContextWindow;
  }

  trackEdit(filePath: string, projectPath?: string): void {
    if (!filePath) return;
    this._recentEdits.add(filePath);
    // A new edit re-arms capture-time stale detection for this path and
    // invalidates fresh-read markers captured against an earlier edit: a read
    // taken before THIS edit is stale again, so path 4 must mark it OUTDATED.
    for (const consumed of Array.from(this._freshReadEdits)) {
      if (pathsReferToSameFile(consumed, filePath, projectPath)) this._freshReadEdits.delete(consumed);
    }
    for (const [callID, editedRef] of Array.from(this._freshReadCallIDs)) {
      if (pathsReferToSameFile(editedRef, filePath, projectPath)) this._freshReadCallIDs.delete(callID);
    }
  }

  /**
   * Mark the edited-path marker(s) matching `filePath` as seen by a fresh
   * post-edit read — called once a read of a just-edited path is captured and
   * classified stale (pre-edit history). The marker stays in `_recentEdits`
   * (so per-turn path 4 can still mark OLD read outputs of edited files
   * stale), but it drops out of `getPendingRecentEdits()` so later reads of
   * the same path are not classified stale forever.
   * @returns true when at least one marker became newly consumed.
   */
  consumeRecentEdit(filePath: string, projectPath?: string): boolean {
    if (!filePath) return false;
    let consumed = false;
    for (const edited of this._recentEdits) {
      if (!pathsReferToSameFile(edited, filePath, projectPath)) continue;
      if (!this._freshReadEdits.has(edited)) {
        this._freshReadEdits.add(edited);
        consumed = true;
      }
    }
    return consumed;
  }

  /** All edited refs (path 4 stale marking uses the full set). */
  getRecentEdits(): string[] {
    return Array.from(this._recentEdits);
  }

  /**
   * Edited refs not yet matched by a fresh post-edit read — the capture-time
   * stale-skip classifier consumes only these, so a fresh read suppresses its
   * own repeat classification without hiding the edit from path 4.
   */
  getPendingRecentEdits(): string[] {
    return Array.from(this._recentEdits).filter((edited) => !this._freshReadEdits.has(edited));
  }

  /**
   * Record that `callID` was a fresh post-edit read of `editedRef` (capture
   * matched the read's output path to a tracked edit). Path 4 uses this to
   * skip marking the CURRENT file content as OUTDATED. A later edit of the
   * same path removes the entry again.
   */
  markFreshReadCall(callID: string | undefined, editedRef: string | undefined): void {
    if (!callID || !editedRef) return;
    if (!this._freshReadCallIDs.has(callID) && this._freshReadCallIDs.size >= PluginState.FRESH_READ_CALL_LIMIT) {
      const oldest = this._freshReadCallIDs.keys().next().value;
      if (oldest !== undefined) this._freshReadCallIDs.delete(oldest);
    }
    this._freshReadCallIDs.delete(callID);
    this._freshReadCallIDs.set(callID, editedRef);
  }

  /** True when `callID` was recorded as a fresh post-edit read by capture. */
  isFreshReadCall(callID: string | undefined): boolean {
    return !!callID && this._freshReadCallIDs.has(callID);
  }

  /** P1: schedule content-aware compression (triggered by context_compress tool). */
  requestContentAwareCompression(req: { keepRecent: number; summary: string; subSessionID?: string }): void {
    this._pendingContentAwareCompression = { ...req, requestedAt: Date.now() };
  }

  consumeContentAwareCompression(): { keepRecent: number; summary: string } | undefined {
    if (!this._pendingContentAwareCompression) return undefined;
    const req = this._pendingContentAwareCompression;
    this._pendingContentAwareCompression = undefined;
    return { keepRecent: req.keepRecent, summary: req.summary };
  }

  async resolveContentAwareCompression(client: SubagentClient): Promise<{ keepRecent: number; summary: string } | undefined> {
    const req = this._pendingContentAwareCompression;
    if (!req) return undefined;

    if (req.summary) {
      this._pendingContentAwareCompression = undefined;
      return { keepRecent: req.keepRecent, summary: req.summary };
    }

    // Empty-summary fallback (no client / configured agent missing) carries
    // NO subSessionID: no subagent will ever supply a summary, so without
    // this branch the request stayed pending forever and the advertised
    // empty-summary compression never applied. Resolve it on the next turn.
    if (!req.subSessionID) {
      this._pendingContentAwareCompression = undefined;
      return { keepRecent: req.keepRecent, summary: "" };
    }

    if (req.subSessionID) {
      if (Date.now() - req.requestedAt > 300_000) {
        this._pendingContentAwareCompression = undefined;
        this._compressionTimedOut = true;
        return undefined;
      }
      try {
        const resp = await client.session.messages({ path: { id: req.subSessionID }, query: { limit: 1 } });
        const msgs = resp.data ?? [];
        const last = msgs[msgs.length - 1] as { info?: { role?: string }; parts?: Array<{ type?: string; text?: string }> } | undefined;
        if (last?.info?.role === "assistant") {
          for (const part of last.parts ?? []) {
            if (part.type === "text" && part.text) {
              this._pendingContentAwareCompression = undefined;
              return { keepRecent: req.keepRecent, summary: part.text };
            }
          }
        }
      } catch { /* subagent not ready, try next turn */ }
    }

    return undefined;
  }

  setCompressionTimedOut(): void {
    this._compressionTimedOut = true;
  }

  consumeCompressionTimedOut(): boolean {
    const v = this._compressionTimedOut;
    this._compressionTimedOut = false;
    return v;
  }
}

/** Factory function for creating a fresh PluginState instance. */
export function createPluginState(): PluginState {
  return new PluginState();
}
