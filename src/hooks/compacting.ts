/**
 * Compacting hook — captures the conversation and writes the recoverable
 * checkpoint right before the host compacts a session (destroys older messages).
 *
 * CHECKPOINT-ONLY + BYTE-SYMMETRY BRIDGE (0.17.1, fix/compaction-byte-symmetry):
 * this hook does not touch the compaction prompt or re-inject anything. The
 * former 1,397B STRUCTURED_COMPACTION_PROMPT replacement (long sessions) and
 * the 5-file post-compact re-injection chain are gone — the host's native
 * summary runs unbundled. What remains:
 *
 *   capture messages → extract heuristics (from the FULL in-memory list, not
 *   the disk-capped dump) → render + write checkpoint.md → hand over ONE
 *   stable archive-index line ("Prior conversation archived to <path>").
 *
 * 0.17.1 BYTE SYMMETRY (probe: scripts/diagnose-compaction-symmetry.mjs):
 * primary requests run `experimental.chat.messages.transform`, so the provider
 * implicit cache (zhipuai) holds the TRANSFORMED bytes. The compaction request
 * must therefore carry the SAME transformed bytes, not the raw database bytes
 * — otherwise the cached prefix breaks at the first rewritten message and the
 * whole request re-prefills (measured: cacheRead=0% on a real auto-compaction,
 * 2026-12-24). When the host hands the compaction request's message list over
 * on `output.messages` (opencode ≥2.6 face; the v2 adapter bridges
 * event.messages onto it — src/v2/entry.ts), this handler runs the EXACT
 * `createMessagesTransformHandler` over that list (same shared PluginState,
 * same compression config, same code path the context domain uses), so the
 * two domains are byte-identical by construction, and the archive-index line
 * is appended as a TAIL MESSAGE of that stream instead of being pushed onto
 * the system/prompt context:
 *
 *   - tail position = bytes the provider has never seen → the cached prefix
 *     through the last real message stays intact (append-only, no rewrite);
 *   - the summarizer still SEES the line (it rides the request like any
 *     message), so the post-compaction context keeps knowing checkpoint.md
 *     exists and `deep_expand` can restore originals — the handoff function
 *     of the old system-tail line is preserved without its cache cost.
 *
 * When NO message surface exists (v1 SDK hosts: the compacting hook hands
 * over {context, prompt} only), the line falls back to `output.context` — the
 * host appends those strings to the compaction prompt per the SDK contract,
 * and there is no other surface to carry it. Nothing else is injected.
 *
 * KNOWN TRADE-OFF (H9 Q7 / H8-D3): after the bridge, the compaction summarizer
 * sees the CAPPED/marked content — exactly what the primary requests showed
 * the provider (capture-time caps, dedup markers, stale markers). It may
 * summarize from markers instead of full originals; the summary-quality impact
 * was never measured (the wrapper's benefit wasn't either) and is accepted as
 * the price of prefix symmetry. The originals remain recoverable:
 * checkpoint.md + checkpoint.raw.json + `deep_expand`/`memory_expand`.
 *
 * The raw dump carries a per-file disk cap and a 3-copy rotation
 * (src/extract/checkpoint-store.ts) — the cap bounds the backup on disk,
 * never the extraction itself.
 */

import type { Logger } from "../shared/log.js";
import type { Hooks } from "@opencode-ai/plugin";
import type { RepoMapTracker } from "../repomap/tracker.js";
import type { PluginState } from "./shared-state.js";
import type { CompressionConfig } from "../shared/compression-config.js";
import { captureMessages } from "../extract/capture.js";
import { extractHeuristics } from "../extract/heuristics.js";
import { renderCheckpoint, writeCheckpoint } from "../extract/checkpoint-writer.js";
import { renderTruncationLine } from "../extract/checkpoint-store.js";
import { estimateTokensSum } from "../shared/tokens.js";
import { createMessagesTransformHandler } from "./messages-transform.js";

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

/**
 * Compaction hook output as this plugin consumes it. `context`/`prompt` are
 * the declared SDK face; `messages` is the opencode ≥2.6 message-list surface
 * (not yet in the 1.17.6 typings) read STRUCTURALLY so the handler stays
 * assignable to `Hooks["experimental.session.compacting"]` everywhere.
 */
export interface CompactionOutput {
  context: string[];
  prompt?: string;
  messages?: Array<{ info: { role: string }; parts: unknown[] }>;
}

export interface CompactingHandlerArgs {
  client: SessionClient;
  projectPath: string;
  logger?: Logger;
  tracker?: RepoMapTracker;
  /**
   * 0.17.1 byte-symmetry bridge: MUST be the SAME instance the context-domain
   * `experimental.chat.messages.transform` handler uses (src/index.ts passes
   * the shared one). A detached state would let the two domains diverge (CCR
   * markers / edit tracking / pending compression are state-shaped).
   */
  state?: PluginState;
  /** Shared with the context-domain handler for the same reason. */
  compression?: CompressionConfig;
}

/**
 * Run the context-domain transform pipeline over the compaction request's
 * message list, in place. Exported so the offline probe and the tests drive
 * the EXACT function the hook runs — symmetry is measured, never re-modeled.
 *
 * Byte-identity by construction: this calls the very same
 * `createMessagesTransformHandler` factory the context hook is built from,
 * with the same shared state, client, projectPath, logger and compression
 * config (src/index.ts wires both handlers from one buildHooks call).
 */
export async function bridgeCompactionMessages(args: {
  messages: Array<{ info: { role: string }; parts: unknown[] }>;
  state: PluginState;
  client: unknown;
  projectPath: string;
  logger?: Logger;
  compression?: CompressionConfig;
}): Promise<void> {
  const transform = createMessagesTransformHandler(
    args.state,
    args.client,
    args.projectPath,
    args.logger,
    args.compression,
  );
  await transform({} as never, { messages: args.messages } as never);
}

/** The opencode ≥2.6 message-list surface, read structurally. */
function messagesSurfaceOf(output: unknown): Array<{ info: { role: string }; parts: unknown[] }> | undefined {
  const messages = (output as { messages?: unknown })?.messages;
  return Array.isArray(messages) ? (messages as Array<{ info: { role: string }; parts: unknown[] }>) : undefined;
}

/**
 * Factory that creates the experimental.session.compacting hook handler.
 *
 * Returns an async function matching the SDK hook signature:
 *   (input: { sessionID }, output: { context, prompt?, messages? }) => Promise<void>
 *
 * output.prompt is never set (checkpoint-only downgrade). The archive-index
 * line goes onto output.messages (tail message) when that surface exists,
 * onto output.context otherwise.
 */
export function createCompactingHandler(
  args: CompactingHandlerArgs,
): NonNullable<Hooks["experimental.session.compacting"]> {
  const { client, projectPath, logger, tracker, state, compression } = args;

  return async (input, output) => {
    const { sessionID } = input;
    const surface = messagesSurfaceOf(output);

    try {
      // Step 0 (0.17.1): byte-symmetry bridge. Runs BEFORE capture so the
      // request bytes stay symmetric even when the checkpoint capture itself
      // fails (client outage) — the two concerns are independent.
      if (surface && state) {
        logger?.info("compacting hook: bridging messages.transform onto the compaction request", {
          sessionID,
          messages: surface.length,
        });
        await bridgeCompactionMessages({ messages: surface, state, client, projectPath, logger, compression });
      }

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
      //
      // Placement (0.17.1): with a message surface the line is a TAIL MESSAGE
      // — appended AFTER the bridge so the transform never sees it and the
      // bridged prefix stays exactly the context domain's bytes. Tail bytes
      // are new bytes, so the cached prefix through the last real message
      // survives. Without a surface, `output.context` is the only handoff
      // channel the SDK gives us (host appends it to the compaction prompt).
      const indexLine = `Prior conversation archived to ${checkpointPath}`;
      if (surface) {
        surface.push({
          info: { role: "user" },
          parts: [{ type: "text", text: indexLine }],
        });
        logger?.info("compacting hook: index line appended to the message stream (tail)", {
          sessionID,
          checkpointPath,
        });
      } else {
        output.context.push(indexLine);
      }

      logger?.info("compacting hook: checkpoint written", {
        sessionID,
        checkpointPath,
        rawDumpTruncated: Boolean(capture.truncation),
        intents: result.userIntents.length,
        decisions: result.decisions.length,
        constraints: result.constraints.length,
        gotchas: result.gotchas.length,
        fileChanges: result.fileChanges.length,
        bridged: Boolean(surface && state),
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
