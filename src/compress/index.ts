import type { PluginState } from "../hooks/shared-state.js";
import type { Logger } from "../shared/log.js";
import type { DeepCompressionStats } from "../hooks/shared-state.js";
import type { RetentionConfig } from "../shared/compression-config.js";
import { detectPressure } from "./pressure.js";
import { singlePassCompress, type SinglePassStats } from "./single-pass.js";

interface Message {
  info: { role: string };
  parts: unknown[];
}

interface PipelineContext {
  messages: Message[];
  state: PluginState;
  /** Typed retention table (classifier 四类 → keep/expand/delete); defaults apply when omitted. */
  retention?: RetentionConfig;
  sessionID?: string;
  logger?: Logger;
}

interface PipelineResult {
  stats: DeepCompressionStats;
}

const KEEP_RECENT_TOKENS = 4000;

function estimateMessageTokens(msg: Message): number {
  let t = 0;
  for (const part of msg.parts) {
    if (typeof part !== "object" || part === null) continue;
    const p = part as Record<string, unknown>;
    const text = typeof p["text"] === "string" ? p["text"] : "";
    if (p["type"] === "tool") {
      const s = p["state"] as Record<string, unknown> | undefined;
      const out = typeof s?.["output"] === "string" ? s["output"] : "";
      t += Math.ceil((text.length + out.length) / 4);
    } else {
      t += Math.ceil(text.length / 4);
    }
  }
  return t;
}

/**
 * Index from which the trailing protected-tail window starts: walking from
 * the end, the first message whose cumulative token estimate reaches
 * KEEP_RECENT_TOKENS. Exported so tests pin the SAME boundary computation
 * the pipeline runs — no test-side re-derivation that can drift.
 */
export function computeProtectedTail(messages: Message[]): number {
  let tokens = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    tokens += estimateMessageTokens(messages[i]);
    if (tokens >= KEEP_RECENT_TOKENS) return i;
  }
  return 0;
}

export function runCompressionPipeline(ctx: PipelineContext): PipelineResult {
  const { messages, state, retention, logger } = ctx;
  const pressure = detectPressure(messages as Array<{ info: { role: string }; parts: unknown[] }>, state.getModelContextWindow());
  state.recordInputTokens(pressure.estimatedTokens);

  const protectedTail = computeProtectedTail(messages);

  const spStats: SinglePassStats = singlePassCompress(messages, state, protectedTail, retention);

  const stats: DeepCompressionStats = {
    toolDedup: spStats.toolDedup,
    errorPurge: spStats.errorPurge,
    pressureLevel: pressure.level,
    estimatedTokens: pressure.estimatedTokens,
  };

  const active = stats.toolDedup > 0 || stats.errorPurge > 0;
  if (active) {
    logger?.debug("compress: pipeline result", { ...stats });
  } else {
    logger?.debug("compress: no action needed", { ratio: pressure.ratio.toFixed(2) });
  }
  return { stats };
}
