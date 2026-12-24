/**
 * opencode-deep-memory — Plugin Entry
 *
 * 0.17 ("压缩专注件"): the memory layer is removed. What remains is the
 * deterministic, recoverable compression surface:
 *   - tool.execute.after: capture-time caps for BOTH transient and summarize
 *     outputs (transient line-window cap + oversized-summarize capToolOutput,
 *     each governed by its own typed retention row — transient / summarize,
 *     D2 ①; cache-preserving — the provider never sees the original bytes) +
 *     stale-read classification/skip + edit tracking/fresh-read call markers +
 *     repo-map read tracking
 *   - messages.transform: per-turn pruning within the redrawn boundary (only
 *     old tool results + old error details; failure evidence and decision
 *     text preserved — D2 ②) + agent-requested context_compress application;
 *     O15 (per-turn reasoning strip) is deprecated (D2 ③)
 *   - compacting: checkpoint capture (capped + rotated on disk) + one index
 *     line — the native compaction prompt runs unbundled (D2 ④)
 *   - tools: context_compress / deep_expand / memory_expand
 *   - event: pressure calibration + compaction audit log
 *
 * Removed with the memory layer: memory_* tools, MEMORY.md consolidation
 * sub-sessions, first-turn whisper, nudges, system.transform injection
 * (MEMORY.md + TOOL_HINT). See README ("What this plugin is now").
 *
 * Storage: <projectPath>/.deep-memory/ (project); layout in src/shared/paths.ts.
 */

import type { Plugin, PluginInput, PluginModule, Hooks } from "@opencode-ai/plugin";

import { appendFile, mkdir, readdir, unlink } from "node:fs/promises";
import path from "node:path";

import { createLogger, resolveDataRoot, acquireLock } from "./shared/index.js";
import { installPluginCommands } from "./shared/install-commands.js";
import { projectMemoryDir } from "./shared/paths.js";
import { createPluginState } from "./hooks/shared-state.js";
import { createChatParamsHandler } from "./hooks/chat-params.js";
import { createToolExecuteAfterHandler } from "./hooks/tool-execute-after.js";
import { createCompressionTools, createDeepExpandTool } from "./tools/index.js";
import { createCompactingHandler } from "./hooks/compacting.js";
import { createMessagesTransformHandler } from "./hooks/messages-transform.js";
import { calibrateFromCompaction, getCalibratedMaxContext } from "./compress/pressure.js";
import { RepoMapTracker } from "./repomap/tracker.js";
import { resolveCompressionConfig, type CompressionOptions } from "./shared/compression-config.js";
import { existsSync as existsSyncSync, statSync } from "node:fs";

/**
 * Hooks memo, keyed by project directory.
 *
 * v2 hosts instantiate plugins PER LOCATION. A single shared hooks object meant
 * only the first location's projectPath/state/client were ever used.
 *
 * Entries hold the in-flight PROMISE, not just the finished hooks: building is
 * async, so two concurrent setups for one directory would both miss a
 * finished-only memo and produce TWO live instances — each with its own event
 * subscription. The promise placeholder closes that race.
 * One global Map, so `delete globalThis["__deepMemoryCachedHooks"]` still
 * invalidates everything; v1 hosts (one call, one directory) are unaffected.
 */
export const HOOKS_CACHE_KEY = "__deepMemoryCachedHooks";

export const deepMemoryPlugin: Plugin = async (input: PluginInput, options?: unknown): Promise<Hooks> => {
  const projectPath = input.directory;
  let memo = (globalThis as Record<string, unknown>)[HOOKS_CACHE_KEY] as
    | Map<string, Hooks | Promise<Hooks>>
    | undefined;
  if (!(memo instanceof Map)) {
    memo = new Map<string, Hooks | Promise<Hooks>>();
    (globalThis as Record<string, unknown>)[HOOKS_CACHE_KEY] = memo;
  }
  const existing = memo.get(projectPath);
  if (existing) return existing;

  const building = buildHooks(input, options);
  memo.set(projectPath, building);
  try {
    const hooks = await building;
    memo.set(projectPath, hooks);
    return hooks;
  } catch (err) {
    memo.delete(projectPath);
    throw err;
  }
};

async function buildHooks(input: PluginInput, options?: unknown): Promise<Hooks> {
  const projectPath = input.directory;

  const logger = createLogger();
  const state = createPluginState();
  const compression = resolveCompressionConfig(options as CompressionOptions | undefined);

  const dataRoot = resolveDataRoot();

  logger.info("opencode-deep-memory starting", {
    projectPath,
    dataRoot,
    serverUrl: input.serverUrl.toString(),
  });

  installPluginCommands(projectPath, logger.for("installCommands"));

  const tracker = new RepoMapTracker();

  try {
    input.client.config.get().then((configResult) => {
      const defaultModel = configResult.data?.model;
      if (typeof defaultModel === "string" && defaultModel.includes("/")) {
        const slashIdx = defaultModel.indexOf("/");
        state.recordFallbackModel({
          providerID: defaultModel.slice(0, slashIdx),
          modelID: defaultModel.slice(slashIdx + 1),
        });
      }
    }).catch((err) => {
      logger.debug("config.get failed, compression subagent will omit model", {
        error: err instanceof Error ? err.message : String(err),
      });
    });
  } catch (err) {
    logger.debug("config.get sync error (non-blocking)", {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  const compressionTools = createCompressionTools(state, { projectPath, client: input.client, compression });

  const hooks: Hooks = {
    "chat.params": createChatParamsHandler(
      state,
      logger.for("chat-params"),
    ),

    event: async ({ event }) => {
      try {
        // v2 broadcasts every session event to every plugin instance, with the
        // owning location attached. Acting on a foreign location means doing
        // THIS project's work while someone works in another one. Events
        // without a location (v1 hosts) keep the old behaviour.
        const eventLocation = (event.properties as { locationDirectory?: string }).locationDirectory;
        if (typeof eventLocation === "string" && eventLocation.length > 0 && eventLocation !== projectPath) {
          return;
        }

        if (event.type === "session.compacted") {
          const compactedSessionID = (event.properties as { sessionID?: string }).sessionID;
          logger.info("event session.compacted", { sessionID: compactedSessionID });

          const lastTokens = state.lastInputTokens();
          if (lastTokens > 0) {
            calibrateFromCompaction(lastTokens);
            logger.info("pressure calibrated", {
              trigger: "compaction",
              lastInputTokens: lastTokens,
              derivedMaxContext: getCalibratedMaxContext(),
            });
          }

          try {
            const auditLogDir = projectMemoryDir(projectPath);
            await mkdir(auditLogDir, { recursive: true });
            const auditLogPath = path.join(auditLogDir, ".compaction-log.jsonl");
            const line = JSON.stringify({ timestamp: new Date().toISOString(), sessionID: compactedSessionID }) + "\n";

            const releaseLock = await acquireLock(auditLogPath);
            try {
              await appendFile(auditLogPath, line, "utf-8");
            } finally {
              releaseLock();
            }
          } catch (auditErr) {
            // Must not throw from event handler — swallow and log.
            logger.warn("Failed to write compaction audit log", {
              error: auditErr instanceof Error ? auditErr.message : String(auditErr),
            });
          }

          // G5 cleanup: remove .tool-outputs/ files older than 7 days
          // (best-effort). Lives here since the idle channel that used to run
          // it (consolidation) was removed with the memory layer.
          try {
            const toolOutputDir = path.join(projectMemoryDir(projectPath), ".tool-outputs");
            if (existsSyncSync(toolOutputDir)) {
              const entries = await readdir(toolOutputDir);
              const now = Date.now();
              let cleaned = 0;
              for (const entry of entries) {
                const filePath = path.join(toolOutputDir, entry);
                const stat = statSync(filePath);
                if (now - stat.mtimeMs > 7 * 24 * 60 * 60 * 1000) {
                  await unlink(filePath);
                  cleaned++;
                }
              }
              if (cleaned > 0) logger.info("event: cleaned old tool outputs", { cleaned });
            }
          } catch {
            // Cleanup is best-effort
          }

          return;
        }

        if (event.type === "session.error") {
          const props = event.properties as { sessionID?: string; error?: unknown };
          logger.warn("event session.error", {
            sessionID: props.sessionID,
            error: props.error,
          });
          return;
        }

        if (event.type === "session.deleted") {
          const info = (event.properties as { info?: { id?: string } }).info;
          if (info?.id) {
            state.forgetAgent(info.id);
          }
          return;
        }
      } catch (err) {
        // Event handler must NEVER throw — would break OpenCode event loop.
        logger.error("event handler threw (swallowed)", {
          type: event.type,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    },

    tool: { ...compressionTools, deep_expand: createDeepExpandTool(state) },

    "tool.execute.after": createToolExecuteAfterHandler({
      state,
      projectPath,
      logger: logger.for("execute-after"),
      tracker,
      compression,
    }),

    "experimental.session.compacting": createCompactingHandler({
      client: input.client as never,
      projectPath,
      logger: logger.for("compacting"),
      tracker,
      // 0.17.1 byte-symmetry bridge: the SAME state/compression instances the
      // messages.transform handler below receives — a detached state would let
      // the compaction domain's transformed bytes diverge from the context
      // domain's (CCR markers, edit tracking, pending compression are all
      // state-shaped). See scripts/diagnose-compaction-symmetry.mjs.
      state,
      compression,
    }),

    "experimental.chat.messages.transform": createMessagesTransformHandler(
      state,
      input.client,
      projectPath,
      logger.for("messages-transform"),
      compression,
    ),
  };

  return hooks;
}

const pluginModule: PluginModule & { setup?: typeof v2Setup } = {
  id: "opencode-deep-memory",
  server: deepMemoryPlugin,
  setup: v2Setup,
};

export default pluginModule;

// v2 re-exports: dual-form entry — v1 hosts keep calling the default (input)
// function; v2 hosts read .setup (E5-verified contract: {id, setup} -> disposer).
// See src/v2/entry.ts for the adapter semantics.
export { v2Setup, V2_PLUGIN_ID, buildV2Client } from "./v2/entry.js";
import { v2Setup } from "./v2/entry.js";

// Frozen destructive-clear primitives (H8 方案 B 批次 2 ⑤ / H9 §5.1 step 2 —
// BUILT BUT NOT WIRED). No production call site invokes `placeholderFor` yet
// (the trigger scheduler stays frozen until cache-invalidation pricing becomes
// obtainable); they are re-exported here so the SHIPPED BUNDLE carries the
// byte-idempotence guarantee verifiably — e2e:v2 asserts it against dist, not
// against sources.
export {
  placeholderFor,
  outputHash,
  originalDumpPath,
  stageOriginalOutput,
} from "./compress/placeholder.js";
