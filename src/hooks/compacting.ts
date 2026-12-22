/**
 * Compacting hook — captures the conversation and writes the recoverable
 * checkpoint right before the host compacts a session (destroys older messages).
 *
 * CHECKPOINT-ONLY (0.17 D2 ④, H8 方案 B 批次 2 / H9 §5 compacting row): this
 * hook no longer touches the compaction prompt or re-injects anything. The
 * former 1,397B STRUCTURED_COMPACTION_PROMPT replacement (long sessions) and
 * the 5-file post-compact re-injection chain are gone — the host's native
 * summary runs unbundled, eliminating the wrapper maintenance surface
 * (H9-D4: the wrapper's marginal-cache-cost-0 premise only holds after the
 * downgrade, because compaction swaps in a full rewrite either way; the
 * wrapper's summary-quality benefit was never measured — H8-D3 spot-check is
 * the follow-up). What remains:
 *
 *   capture messages → extract heuristics (from the FULL in-memory list, not
 *   the disk-capped dump) → render + write checkpoint.md → push ONE stable
 *   index line ("Prior conversation archived to <path>") as handoff context.
 *
 * The single appended line is byte-stable, so it costs one system-tail fill
 * and then zero (H9 §2.2 system-append row). The raw dump carries a per-file
 * disk cap and a 3-copy rotation (src/extract/checkpoint-store.ts) — the cap
 * bounds the backup on disk, never the extraction itself.
 */

import type { Logger } from "../shared/log.js";
import type { Hooks } from "@opencode-ai/plugin";
import type { RepoMapTracker } from "../repomap/tracker.js";
import { captureMessages } from "../extract/capture.js";
import { extractHeuristics } from "../extract/heuristics.js";
import { renderCheckpoint, writeCheckpoint } from "../extract/checkpoint-writer.js";
import { renderTruncationLine } from "../extract/checkpoint-store.js";
import { estimateTokensSum } from "../shared/tokens.js";

/** Minimal client shape needed — avoids importing full PluginInput type. */
interface SessionClient {
  session: {
    messages(opts: {
      path: { id: string };
      query?: { directory?: string; limit?: number };
    }): Promise<{ data: Array<{ info: unknown; parts: unknown[] }> | undefined }>;
    create(opts: {
      body: { parentID: string; title: string; agent?: string; model?: { providerID: string; modelID: string } };
      query?: { directory?: string };
    }): Promise<unknown>;
    promptAsync(opts: { path: { id: string }; body: { parts: unknown[]; agent?: string } }): Promise<unknown>;
  };
  agent?: { list?: () => Promise<unknown> };
  app?: { agents?: () => Promise<unknown> };
  tui?: {
    showToast?(opts: { body: { title: string; message: string; variant: string; duration: number } }): Promise<unknown>;
  };
}

export interface CompactingHandlerArgs {
  client: SessionClient;
  projectPath: string;
  logger?: Logger;
  tracker?: RepoMapTracker;
}

/**
 * Factory that creates the experimental.session.compacting hook handler.
 *
 * Returns an async function matching the exact SDK hook signature:
 *   (input: { sessionID }, output: { context, prompt? }) => Promise<void>
 *
 * output.prompt is never set (checkpoint-only downgrade); output.context
 * carries exactly one line — the checkpoint index (原文索引).
 */
export function createCompactingHandler(
  args: CompactingHandlerArgs,
): NonNullable<Hooks["experimental.session.compacting"]> {
  const { client, projectPath, logger, tracker } = args;

  return async (input, output) => {
    const { sessionID } = input;

    try {
      // Step 1: Capture raw messages (capped + rotated on disk)
      logger?.info("compacting hook: capturing messages", { sessionID });
      const capture = await captureMessages({ client, sessionID, projectPath, logger });

      if (capture.messageCount === 0) {
        logger?.warn("compacting hook: no messages captured, skipping extraction", {
          sessionID,
        });
        return;
      }

      // Step 2: Extract heuristics from the FULL in-memory list — the disk cap
      // must never shape what gets extracted (帽限磁盘备份，不限压缩行为).
      const rawMessages = capture.messages as Array<{ info: { role: string }; parts: Array<{ type: string; text?: string; tool?: string; args?: Record<string, unknown>; output?: unknown; state?: { status?: string; output?: string; error?: string } }> }>;

      const result = extractHeuristics(rawMessages);

      // Step 3: Render and write checkpoint.md
      const tokenEstimate = estimateTokensSum(result.userIntents);

      let foldedContext: string | undefined;
      if (tracker) {
        const recentFiles = tracker.getRecentlyRead(10);
        if (recentFiles.length > 0) {
          foldedContext = recentFiles.map(f =>
            `${f.path}:\n  ${f.symbols.slice(0, 10).map(s => s.name).join(", ")}`
          ).join("\n");
        }
      }

      const markdown = renderCheckpoint({
        sessionID,
        tokenEstimate,
        result,
        foldedContext,
        ...(capture.truncation
          ? { rawDumpTruncationLine: renderTruncationLine(capture.truncation, capture.rawFilePath) }
          : {}),
      });
      const checkpointPath = await writeCheckpoint({
        projectPath,
        sessionID,
        content: markdown,
        logger,
      });

      // Step 4: the original-text index (原文索引) — one stable line pointing
      // at the recoverable artifacts. The native compaction prompt runs
      // untouched; nothing else is injected.
      output.context.push(`Prior conversation archived to ${checkpointPath}`);

      logger?.info("compacting hook: checkpoint written", {
        sessionID,
        checkpointPath,
        rawDumpTruncated: Boolean(capture.truncation),
        intents: result.userIntents.length,
        decisions: result.decisions.length,
        constraints: result.constraints.length,
        gotchas: result.gotchas.length,
        fileChanges: result.fileChanges.length,
      });
    } catch (err) {
      // NEVER throw — would block the compaction process
      logger?.error("compacting hook failed (swallowed)", {
        sessionID,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };
}
