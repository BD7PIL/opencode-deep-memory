import type { PluginState } from "../hooks/shared-state.js";
import type { RetentionConfig } from "../shared/compression-config.js";
import { hasCcrMarker } from "./ccr.js";

export interface SinglePassStats {
  toolDedup: number;
  errorPurge: number;
}

interface Message {
  info: { role: string };
  parts: unknown[];
}

const PROTECTED_TOOLS = new Set([
  "question", "edit", "write", "apply_patch", "todowrite",
  "memory_expand",
  "deep_expand",
  "skill",
  "context_compress",
]);

/** Never dedup-marked. `search` is a legacy alias name — opencode 1.18.31 registers `websearch` (not in this set → summarize class). */
const NEVER_DEDUP = new Set(["read", "bash", "grep", "glob", "find", "search"]);

const ERROR_PURGE_TURN_THRESHOLD = 4;
const PROTECTED_HEAD_SINGLE = 2;

/**
 * Identifying-input keys preserved VERBATIM on an OLD error part — this is
 * what keeps a failed call's identifying INPUTS for the engine's built-in
 * tools (messages-transform header: the identifying inputs of a failed call
 * are never purged by the deep pipeline).
 *
 * The purge is keyed on a GLOBAL allow-list, NOT per tool: any input key in
 * this set survives on any tool's error part, every other key is dropped. So a
 * tool outside the known parameter face keeps only the keys that happen to
 * collide with the list (plus its error string) — typically just the error
 * string; an MCP tool whose input contains a generic `query` keeps it. This
 * key-based scope is deliberately conservative and documented in README.
 *
 * Keys are the ENGINE'S REAL WIRE FORM (opencode 1.18.31), extracted from the
 * installed binary's tool schemas — NOT imagined camelCase:
 *   read = {filePath, offset?, limit?} (Ks = Struct(...) @byte 101036180);
 *   task = {description, prompt, subagent_type, task_id?, command?,
 *     background?} (Ms = Struct({...ai, background: optional(Boolean)})
 *     @byte 101048290) — `background` is a run parameter and stays OUT of the
 *     keep-list (dropped, like bash `timeout`);
 *   bash = {command, timeout?, workdir?} — command + workdir are identifying;
 *     `timeout` is a run parameter and stays OUT of the keep-list (dropped);
 *   grep = {pattern, path?, include?};
 *   lsp = {operation, filePath, line, character, query?} (@byte 101065998);
 *   read_mcp_resource = {server, uri} (@byte ~100943570);
 *   list_mcp_resources / list_mcp_resource_templates = {server?} (@byte ~100939946);
 *   websearch = {query, numResults?, livecrawl?, type?, contextMaxCharacters?}
 *     (@byte ~101101211; opencode 1.18.31 registers `websearch`, NOT `search`);
 *   invalid = {tool, error} (String, String @byte 101062827) — the always-
 *     registered built-in validation-error tool; both keys are identifying
 *     (which tool was rejected + the validation error) and stay in the list;
 *   webfetch → url.
 * apply_patch = {patchText} (@byte 101076860) is in PROTECTED_TOOLS, so its
 * entire input (incl. patchText) is untouched before the keep-list is ever
 * consulted — no patchText key is needed here.
 *   task → prompt, description, subagent_type, task_id, command;
 *   bash, shell → command, workdir; read, edit, write, lsp → filePath;
 *   read → offset, limit; lsp → operation, line, character, query;
 *   read_mcp_resource → server, uri; list_mcp_resources* → server;
 *   grep, glob, find → pattern (+ path); grep/glob → include; websearch → query;
 *   invalid → tool, error; webfetch → url.
 * Any key not in IDENTIFYING_INPUT_KEYS (including non-identifying schema
 * fields like bash `timeout` or task `background`) is dropped from an OLD
 * error part.
 */
const IDENTIFYING_INPUT_KEYS = new Set([
  "command",       // bash / shell / task (the command that triggered a task)
  "workdir",       // bash — where a failed command ran
  "filePath",      // read / edit / write / lsp (engine runtime: input.filePath)
  "offset",        // read — the line the failed read started from
  "limit",         // read — how many lines the failed read asked for
  "path",          // grep / glob / find / generic path inputs
  "include",       // grep / glob — the file-pattern filter
  "pattern",       // grep / glob / find
  "query",         // websearch / lsp workspaceSymbol (legacy `search` not a 1.18.31 tool)
  "url",           // webfetch
  "prompt",        // task
  "description",   // task (bash carries the same one-line label)
  "subagent_type", // task — which agent ran is part of the failure record
  "task_id",       // task — identifies the (resumed) subagent session
  "operation",     // lsp — which language-server operation was attempted
  "line",          // lsp — 1-based line of the failed query/definition
  "character",     // lsp — 1-based column of the failed query/definition
  "server",        // read_mcp_resource / list_mcp_resources* — which MCP server
  "uri",           // read_mcp_resource — the resource URI that was read
  "tool",          // invalid — which tool call was rejected as invalid
  "error",         // invalid — the validation error string for that tool call
]);

function simpleHash(s: string): string {
  const len = s.length;
  const sampleSize = 500;
  let h = len;
  for (let i = 0; i < Math.min(len, sampleSize); i++) {
    h = (h * 31 + s.charCodeAt(i)) | 0;
  }
  const tailStart = Math.max(sampleSize, len - sampleSize);
  for (let i = tailStart; i < len; i++) {
    h = (h * 31 + s.charCodeAt(i)) | 0;
  }
  return `${len}:${h.toString(36)}`;
}

/**
 * Per-turn pruning boundary (H8 方案 B 批次 2 ②): the ONLY things this pass may
 * clean are old tool results and old error details. Assistant text is decision
 * text — the previous LLMLingua-style line filter
 * (`compressAssistantText`) rewrote it every turn and is GONE (Manus:
 * "Erasing failure removes evidence" — and erasing decisions removes intent).
 * Error purge keeps the error string and IDENTIFYING_INPUT_KEYS (the real
 * wire keys: command / workdir / filePath / offset / limit / path / include /
 * pattern / query / url / prompt / description / subagent_type / task_id /
 * operation / line / character / server / uri / tool / error — lsp, read,
 * invalid and the MCP resource tools included; the list is key-based, so
 * tools outside the known faces keep only colliding keys plus their error
 * string); it only drops verbose non-identifying input fields, and it now
 * runs strictly OUTSIDE the protected tail, so the head/tail zones stay
 * byte-inviolate.
 *
 * Old-result capping is NOT part of this pass (类盲帽收编, 0.17 follow-up):
 * every cap decision — transient by type cap, oversized summarize — fires
 * ONCE at capture time in tool.execute.after, on bytes the provider has never
 * seen (`preserve` is keep-only and never capped). This pass therefore never
 * truncates output bytes; its byte-rewriting surface is exactly the two
 * boundary-② cleaners below.
 *
 * Duplicate marking is gated by the typed retention table (D2 ①): `keep`
 * leaves superseded duplicates verbatim, `expand`/`delete` both mark the old
 * copy (the identical content survives in the newer call). Defaults reproduce
 * the previous behavior exactly.
 */
export function singlePassCompress(
  messages: Message[],
  state: PluginState,
  protectedTail: number,
  retention?: RetentionConfig,
): SinglePassStats {
  const stats: SinglePassStats = {
    toolDedup: 0,
    errorPurge: 0,
  };

  const totalMessages = messages.length;
  if (totalMessages <= PROTECTED_HEAD_SINGLE) return stats;

  const seen = new Map<string, { msgIdx: number; outputHash: string }>();

  for (let i = PROTECTED_HEAD_SINGLE; i < totalMessages; i++) {
    const msg = messages[i];
    if (!msg?.parts?.length) continue;
    if (msg.info.role === "user") continue;

    // Protected tail is byte-inviolate: no error purge, no dedup, no cap.
    if (i >= protectedTail) continue;

    for (let j = msg.parts.length - 1; j >= 0; j--) {
      const part = msg.parts[j];
      if (typeof part !== "object" || part === null) continue;
      const p = part as Record<string, unknown>;
      if (p["type"] !== "tool") continue;

      const toolName = p["tool"] as string | undefined;
      const callID = p["callID"] as string | undefined;

      // === Error detail purge (old error DETAILS only — the error string and
      // the identifying inputs of the engine's built-in tools survive; this
      // pass never erases failure evidence; the error string itself is never
      // truncated — messages-transform O17 was removed 2026-12-22) ===
      // The counter reports ACTUAL deletions: re-running the pass over
      // already-purged input must report zero, not a phantom purge per turn.
      const toolState = p["state"] as Record<string, unknown> | undefined;
      if (toolState?.["status"] === "error" && !PROTECTED_TOOLS.has(toolName ?? "")) {
        const age = totalMessages - i;
        if (age >= ERROR_PURGE_TURN_THRESHOLD) {
          if (typeof toolState["input"] === "object" && toolState["input"] !== null) {
            const input = toolState["input"] as Record<string, unknown>;
            let dropped = 0;
            for (const key of Object.keys(input)) {
              if (IDENTIFYING_INPUT_KEYS.has(key)) continue;
              delete input[key];
              dropped++;
            }
            if (dropped > 0) stats.errorPurge++;
          }
        }
      }

      if (!toolName || !callID) continue;
      if (toolState?.["status"] !== "completed") continue;

      const output = typeof toolState?.["output"] === "string" ? toolState["output"] : undefined;
      if (!output) continue;
      // Already-marked outputs (dedup marker, stale-read marker) are never
      // dedup anchors. The old equality check compared against a marker string
      // that is never written ("superseded by duplicate call") and was dead
      // code; the prefix form matches everything this pipeline actually
      // writes, consistent with the inner !includes("[OUTDATED") guard below.
      if (output.includes("[OUTDATED")) continue;
      // Complete pointer form (`deep_expand("<24-hex>")`), not the bare
      // substring: output that merely MENTIONS deep_expand( (a README/source
      // read) must still dedup like any other output.
      if (hasCcrMarker(output)) continue;

      // === Stale marking (Layer 2): superseded duplicate calls. Gated by the
      // `stale` retention row. The identical output also lives on in the NEWER
      // call, so expand and delete both boil down to marking the old copy —
      // only `keep` changes behavior (the duplicate stays verbatim). ===
      if (retention?.stale !== "keep" && !PROTECTED_TOOLS.has(toolName) && !NEVER_DEDUP.has(toolName)) {
        const input = toolState["input"] as Record<string, unknown> | undefined;
        const signature = `${toolName}:${JSON.stringify(input ?? {})}`;
        const outputHash = simpleHash(output);

        const existing = seen.get(signature);
        if (existing && existing.outputHash === outputHash) {
          if (existing.msgIdx === i) {
            // Same assistant message: the reverse parts walk already saw the
            // NEWER twin (higher part index). Mark THIS (older) copy; the
            // newer copy stays verbatim — otherwise both copies in the message
            // were marked and the "identical content lives on in the newer
            // call" invariant broke with no backup.
            toolState["output"] = "[OUTDATED — superseded by newer identical call]";
            stats.toolDedup++;
          } else {
            const prevMsg = messages[existing.msgIdx];
            for (const prevPart of prevMsg.parts) {
              if (typeof prevPart !== "object" || prevPart === null) continue;
              const pp = prevPart as Record<string, unknown>;
              const ppState = pp["state"] as Record<string, unknown> | undefined;
              if (typeof ppState?.["output"] === "string" &&
                  !ppState["output"].includes("[OUTDATED") &&
                  simpleHash(ppState["output"]) === outputHash) {
                ppState["output"] = "[OUTDATED — superseded by newer identical call]";
                stats.toolDedup++;
              }
            }
          }
        }
        seen.set(signature, { msgIdx: i, outputHash });
      }

      // No cap here. The old per-turn cap (capToolOutput + CCR marker, gated
      // by this tool's retention row) rewrote already-sent bytes every time an
      // output aged into scope — a standing per-turn cache break. The cap
      // decision now happens once at capture time (tool-execute-after), so
      // mid-history output bytes never change after the turn they were
      // captured in.
    }
  }

  return stats;
}
