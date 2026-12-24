/**
 * Compaction byte-symmetry core — measurement primitives shared by the CLI
 * probe (scripts/diagnose-compaction-symmetry.mjs) and the unit tests.
 *
 * WHY (2026-12-24, cacheRead=0% on a real auto-compaction request): primary
 * requests run `experimental.chat.messages.transform` and the zhipuai implicit
 * cache caches the TRANSFORMED bytes. The compaction request went out with the
 * RAW database bytes plus one plugin line pushed onto the compaction request's
 * SYSTEM tail (the v2 bridge, src/v2/entry.ts `event.system.push(...)`) — a
 * line the primary requests never carry. The prefix therefore breaks at the
 * system tail (or, if the transform rewrote anything, even earlier). These
 * primitives locate the first byte-level divergence between the two domains
 * and quantify the re-prefill surface.
 *
 * Both domains are serialized with the SAME canonical serializer (segment
 * order: system → tools → messages), so byte offsets are directly comparable.
 * The plugin never mutates per-request tool definitions (tools are registered
 * once via tool.transform / the tool map; neither hook's I/O carries a tools
 * surface), so the tools segment is modelled host-identical in both domains.
 *
 * PRIVACY: these primitives return offsets/counts/sizes/hashes only. They are
 * used against dumps carrying user content — never stringify their RESULTS
 * into user-facing logs beyond the numeric fields defined here.
 */

import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createPluginState } from "../src/hooks/shared-state.js";
import { createMessagesTransformHandler } from "../src/hooks/messages-transform.js";
import { bridgeCompactionMessages } from "../src/hooks/compacting.js";
import { estimateTokens } from "../src/shared/tokens.js";
import { resolveCompressionConfig } from "../src/shared/compression-config.js";

/** Canonical message shape every v1 hook uses. */
export interface SymmetryMessage {
  info: { role: string } & Record<string, unknown>;
  parts: unknown[];
}

export interface SymmetryRequest {
  system: string[];
  tools: unknown;
  messages: SymmetryMessage[];
}

/** Segment order of a serialized request — classification ranges build on this. */
export const SEGMENT_ORDER = ["system", "tools", "messages"] as const;
export type SegmentName = (typeof SEGMENT_ORDER)[number];

/**
 * Canonical request serialization: `{"system":…,"tools":…,"messages":…}`.
 * Both domains pass through this function, so diffs are meaningful regardless
 * of the provider's true wire format.
 */
export function serializeRequest(request: SymmetryRequest): string {
  return JSON.stringify({ system: request.system, tools: request.tools, messages: request.messages });
}

/** Per-message canonical serialization (array of JSON strings). */
export function serializeMessages(messages: SymmetryMessage[]): string[] {
  return messages.map((m) => JSON.stringify(m));
}

/** First differing byte offset between two strings (-1 when identical). */
export function firstDiffOffset(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a[i] === b[i]) i++;
  if (i < n) return i;
  return a.length === b.length ? -1 : i;
}

/** Truncated sha256 — digests let reports compare segments without content. */
export function sha256(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex").slice(0, 16);
}

/** Byte ranges of each segment inside serializeRequest()'s output. */
export function segmentRanges(request: SymmetryRequest): Record<SegmentName, { start: number; length: number }> {
  const sysPart = JSON.stringify(request.system);
  const toolsPart = JSON.stringify(request.tools);
  const head = 1 + '"system":'.length; // right after '{"system":'
  const startTools = head + sysPart.length + ',"tools":'.length;
  const startMessages = startTools + toolsPart.length + ',"messages":'.length;
  return {
    system: { start: head, length: sysPart.length },
    tools: { start: startTools, length: toolsPart.length },
    messages: { start: startMessages, length: JSON.stringify(request.messages).length },
  };
}

/** Which serialized segment a byte offset falls into (tail → last segment). */
export function classifyOffset(ranges: Record<SegmentName, { start: number; length: number }>, offset: number): SegmentName {
  for (const seg of SEGMENT_ORDER) {
    const r = ranges[seg];
    if (offset >= r.start && offset < r.start + r.length) return seg;
  }
  return "messages";
}

export interface MessagesSegmentAnalysis {
  /** -1 when the transform changed nothing. */
  firstRewrittenIndex: number;
  /** First differing byte offset inside that message's serialization (-1 when untouched). */
  firstDiffByteOffsetWithin: number;
  /** Serialized bytes from the first divergence to the messages-segment end. */
  breakageBytes: number;
  /** Repo estimator over those bytes (src/shared/tokens.js). */
  breakageTokens: number;
  rewrittenCount: number;
}

/**
 * Messages-segment analysis: raw (compaction source bytes) vs transformed
 * (context-domain bytes). The breakage surface is measured over the
 * TRANSFORMED (cache-shaped) request: everything from the first rewritten
 * message's start to the segment end must be re-prefilled when the raw bytes
 * go out unbridged.
 */
export function analyzeMessagesSegment(rawMessages: SymmetryMessage[], transformedMessages: SymmetryMessage[]): MessagesSegmentAnalysis {
  const rawSer = serializeMessages(rawMessages);
  const newSer = serializeMessages(transformedMessages);
  const limit = Math.min(rawSer.length, newSer.length);
  let first = -1;
  const rewritten: number[] = [];
  for (let i = 0; i < limit; i++) {
    if (rawSer[i] !== newSer[i]) {
      rewritten.push(i);
      if (first === -1) first = i;
    }
  }
  if (first === -1 && rawSer.length !== newSer.length) first = limit; // appended/removed message
  if (first === -1) {
    return { firstRewrittenIndex: -1, firstDiffByteOffsetWithin: -1, breakageBytes: 0, breakageTokens: 0, rewrittenCount: 0 };
  }
  const within = first < rawSer.length && first < newSer.length ? firstDiffOffset(rawSer[first], newSer[first]) : 0;
  const remainder = newSer.slice(first).join("");
  return {
    firstRewrittenIndex: first,
    firstDiffByteOffsetWithin: within,
    breakageBytes: remainder.length,
    breakageTokens: estimateTokens(remainder),
    rewrittenCount: rewritten.length,
  };
}

export interface DomainComparison {
  /** Segment the FIRST difference falls in (null when byte-identical). */
  segment: SegmentName | null;
  firstDiffByteOffset: number;
  /** Bytes from the first divergence to the request end (re-prefill surface). */
  breakageBytes: number;
  /** Repo estimator over the divergent remainder. */
  breakageTokens: number;
  contextTotalBytes: number;
  compactionTotalBytes: number;
  sharedPrefixBytes: number;
  digestContext: string;
  digestCompaction: string;
}

/**
 * Compare a compaction-domain request against the context-domain request.
 * Offsets/segments/tokens only — no content crosses back.
 */
export function compareDomains(contextDomain: SymmetryRequest, compactionDomain: SymmetryRequest): DomainComparison {
  const a = serializeRequest(contextDomain);
  const b = serializeRequest(compactionDomain);
  const offset = firstDiffOffset(a, b);
  const seg = offset === -1 ? null : classifyOffset(segmentRanges(contextDomain), offset);
  const breakageBytes = offset === -1 ? 0 : Math.max(a.length, b.length) - offset;
  const tailString = offset === -1 ? "" : (a.length >= b.length ? a : b).slice(offset);
  return {
    segment: seg,
    firstDiffByteOffset: offset,
    breakageBytes,
    breakageTokens: offset === -1 ? 0 : estimateTokens(tailString),
    contextTotalBytes: a.length,
    compactionTotalBytes: b.length,
    sharedPrefixBytes: offset === -1 ? Math.max(a.length, b.length) : offset,
    digestContext: sha256(a),
    digestCompaction: sha256(b),
  };
}

/** The archive-index line the compacting hook hands over (stable format). */
export function archiveIndexLine(checkpointPath: string): string {
  return `Prior conversation archived to ${checkpointPath}`;
}

export interface CompactionDomains {
  /** ≤0.17.0 shipped behaviour: raw bytes + ONE system-tail context line. */
  preFix: SymmetryRequest;
  /** 0.17.1: transformed bytes + the index line as a TAIL MESSAGE. */
  postFix: SymmetryRequest;
}

/** Build the two compaction-domain request models from one message list. */
export function buildCompactionDomains(args: {
  rawMessages: SymmetryMessage[];
  contextMessages: SymmetryMessage[];
  indexLine: string;
}): CompactionDomains {
  const tailMessage: SymmetryMessage = {
    info: { role: "user" },
    parts: [{ type: "text", text: args.indexLine }],
  };
  return {
    preFix: { system: [args.indexLine], tools: null, messages: args.rawMessages },
    postFix: { system: [], tools: null, messages: [...args.contextMessages, tailMessage] },
  };
}

function tempProject(): string {
  return mkdtempSync(join(tmpdir(), "dm-symmetry-"));
}

/**
 * Run the real context-domain pipeline: a FRESH PluginState + the real
 * createMessagesTransformHandler over a deep clone of the raw messages.
 */
export async function runContextDomain(rawMessages: SymmetryMessage[]): Promise<SymmetryMessage[]> {
  const state = createPluginState();
  const handler = createMessagesTransformHandler(state, {}, tempProject(), undefined, resolveCompressionConfig(undefined));
  const messages = structuredClone(rawMessages) as SymmetryMessage[];
  await handler({ sessionID: "ses_probe" } as never, { messages } as never);
  return messages;
}

/**
 * Run the shipped 0.17.1 compaction bridge (the exact function the compacting
 * hook runs) over a deep clone — the post-fix compaction domain, measured, not
 * re-modeled.
 */
export async function runBridgeDomain(rawMessages: SymmetryMessage[]): Promise<SymmetryMessage[]> {
  const state = createPluginState();
  const messages = structuredClone(rawMessages) as SymmetryMessage[];
  await bridgeCompactionMessages({ messages, state, client: {}, projectPath: tempProject() });
  return messages;
}
