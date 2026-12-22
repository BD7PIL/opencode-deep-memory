import type { PluginState } from "../hooks/shared-state.js";
import { tool } from "../shared/tool.js";
import { createContextCompressTool } from "./context-compress.js";
import { createMemoryExpandTool } from "./memory-expand.js";
import { ccrRetrieve } from "../compress/ccr.js";
import { COMPRESSION_DEFAULTS, type CompressionConfig } from "../shared/compression-config.js";

/**
 * 0.17 stripped the memory layer: the BM25 memory tools (memory_search /
 * memory_store / memory_forget / memory_topic) and their SearchService are
 * gone. What remains is the recoverable-compression surface:
 *   - context_compress — agent-initiated compression, optional subagent summary
 *   - deep_expand      — CCR restore of capture-time-capped tool output
 *   - memory_expand    — restore of a compressed message from checkpoint.raw.json
 *     (the reader half of the checkpoint 落盘 recovery surface; kept despite the
 *     legacy memory_* name)
 */
export function createCompressionTools(
  state: PluginState,
  opts?: { projectPath?: string; client?: unknown; compression?: Partial<CompressionConfig> },
) {
  const compression: CompressionConfig = {
    ...COMPRESSION_DEFAULTS,
    ...opts?.compression,
    retention: { ...COMPRESSION_DEFAULTS.retention, ...opts?.compression?.retention },
  };
  const compress = createContextCompressTool(
    state,
    opts?.client,
    opts?.projectPath ?? "",
    compression,
  );
  const expand = createMemoryExpandTool({ projectPath: opts?.projectPath ?? "" });

  return {
    context_compress: compress,
    memory_expand: expand,
  };
}

export function createDeepExpandTool(state: PluginState) {
  return tool({
    description: "Retrieve original content that was previously compressed. Use hash from [ccr:...] markers.",
    args: {
      hash: tool.schema.string().describe("The hash from the [ccr:HASH] marker"),
    },
    execute: async (args) => {
      const original = ccrRetrieve(state, args.hash);
      if (original) return { title: "Expanded content", output: original };
      return { title: "Not found", output: "Content expired or hash not found." };
    },
  });
}

export { createMemoryExpandTool } from "./memory-expand.js";
export { createContextCompressTool } from "./context-compress.js";
