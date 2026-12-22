/**
 * Capture-time size caps: applied ONCE when a tool result first appears,
 * not post-hoc on subsequent turns.
 *
 * Values from Cline's production output-limits.ts.
 */

export type ToolName = string;

export const DEFAULT_CAPS: Record<string, number> = {
  bash: 48_000,
  read: 50_000,
  grep: 10_000,
  glob: 10_000,
  task: 30_000,
  background_output: 30_000,
  webfetch: 20_000,
  generic: 40_000,
};

export interface CapResult {
  output: string;
  capped: boolean;
}

/**
 * Count Unicode code points without materializing an array (surrogate-safe):
 * a high surrogate followed by a low surrogate counts as one code point.
 * O(n) scan, zero allocation — Array.from(value) on a 30M-char output
 * allocated ~270MB and blocked the hook.
 */
export function countCodePoints(value: string): number {
  let count = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
    }
    count++;
  }
  return count;
}

/**
 * Code-point slice `[start, end)` that never splits a surrogate pair. Only
 * the returned substring is allocated (no full-string code-unit array).
 */
export function sliceCodePoints(value: string, start: number, end?: number): string {
  const from = Math.max(0, Math.floor(start));
  const limit = end === undefined ? Number.POSITIVE_INFINITY : Math.max(from, Math.floor(end));
  let cp = 0;
  let startUnit = -1;
  let endUnit = value.length;
  let i = 0;
  while (i < value.length) {
    if (cp >= limit) {
      endUnit = i;
      break;
    }
    if (cp === from && startUnit < 0) startUnit = i;
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      i += next >= 0xdc00 && next <= 0xdfff ? 2 : 1;
    } else {
      i += 1;
    }
    cp++;
  }
  if (startUnit < 0) return "";
  return value.slice(startUnit, endUnit);
}

function truncateMiddle(content: string, maxChars: number, hint: string): { output: string; clipped: boolean } {
  if (content.length <= maxChars) return { output: content, clipped: false };
  // Code-point budget (the same promise clipUtf8Safe keeps): UTF-16 slicing
  // can cut a surrogate pair in half. Counting/slicing scans code points
  // without materializing the whole string (see countCodePoints).
  const total = countCodePoints(content);
  // String length counts UTF-16 units; a text dense in astral chars can be
  // within the code-point budget once counted as code points — the SAME
  // metric the clipper uses. Reporting clipped=true here while returning the
  // input unchanged made the capture hook append pointer+marker and dump
  // bytes nothing had clipped.
  if (total <= maxChars) return { output: content, clipped: false };
  const headLen = Math.floor(maxChars * 0.45);
  const tailLen = Math.floor(maxChars * 0.40);
  const head = sliceCodePoints(content, 0, headLen);
  const tail = sliceCodePoints(content, total - tailLen);
  return { output: `${head}\n\n[... truncated — ${hint} ...]\n\n${tail}`, clipped: true };
}

function hintFor(tool: string): string {
  switch (tool) {
    case "bash":
      return "use grep or read with offset for specifics";
    case "read":
      return "re-read with offset parameter for the omitted section";
    case "grep":
    case "search":
      return "narrow your search pattern for fewer results";
    case "webfetch":
      return "the full page was larger than the cap";
    default:
      return "output was capped at capture time";
  }
}

export function capToolOutput(
  content: string,
  tool: ToolName,
  opts?: { cap?: number },
): CapResult {
  const limit = opts?.cap ?? DEFAULT_CAPS[tool] ?? DEFAULT_CAPS.generic;
  // The clipper is the single source of truth for "over budget": it measures
  // the same code-point budget it clips against, so capped=false means the
  // bytes came back untouched (a UTF-16 .length pre-check would report
  // capped:true for astral-dense text within the code-point cap).
  const clipped = truncateMiddle(content, limit, hintFor(tool));
  return { output: clipped.output, capped: clipped.clipped };
}

// ─── A-plan capture-time transient cap (tool.execute.after) ──────────────────
//
// The P1 transient cap moved here from messages.transform (H9-A, cache-preserving
// repositioning): bytes mutated in tool.execute.after have never been sent to the
// provider, so capping at capture time structurally cannot break the prompt-cache
// prefix, while capping the same output mid-history always did.

/** Head/tail line window — inherits the P1 messages.transform semantics. */
export const TRANSIENT_HEAD_LINES = 10;
export const TRANSIENT_TAIL_LINES = 10;
/**
 * Outputs shorter than this many lines are never line-windowed. Must exceed
 * HEAD+TAIL by at least one: at exactly HEAD+TAIL (20) a window would omit
 * 0 lines while still reporting capped=true — the "capped" output grew longer
 * than the input and carried `[... 0 lines omitted ...]`.
 */
export const TRANSIENT_MIN_LINES = TRANSIENT_HEAD_LINES + TRANSIENT_TAIL_LINES + 1;
/**
 * Secondary char budget. The line window alone cannot bound output with very
 * long lines (minified bundles, base64 blobs), so the windowed — or raw — text
 * is clipped to this many characters, head half + tail half.
 */
export const TRANSIENT_CHAR_CAP = 4_000;

/**
 * Clip `value` to `maxChars` code points from its start and end, never
 * splitting a surrogate pair. Mirrors the engine's own `clip()` (opencode
 * packages/core/src/session/compaction.ts:1290-1298) in code-point terms;
 * counting/slicing scans code points without materializing an array, so
 * astral characters (surrogate pairs, incl. rare CJK extensions and emoji)
 * survive whole instead of being cut in half and emitting lone surrogates —
 * "中文劈半" would corrupt the persisted bytes.
 */
export function clipUtf8Safe(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  const total = countCodePoints(value);
  // String length counts UTF-16 units; a text dense in astral chars can be
  // within budget once counted as code points.
  if (total <= maxChars) return value;
  if (maxChars < 2) {
    // Degenerate budget (0/1, and defensively negatives): there is no room for
    // a head+tail split. half === 0 previously fell through to
    // `slice(-0)` — which is slice(0), the WHOLE string — so the "clip"
    // output was LONGER than its input (clipUtf8Safe('abcdefgh', 1) measured
    // 36 chars). Keep only the first maxChars code points plus the omission
    // marker: output length is bounded by maxChars + marker length — longer
    // than the input ONLY when the input itself is shorter than that bound
    // (e.g. clipUtf8Safe('ab', 1) measures 28: the marker cannot shrink).
    const keep = Math.max(0, maxChars);
    const omitted = total - keep;
    return `${sliceCodePoints(value, 0, keep)}\n[… ${omitted} characters omitted …]`;
  }
  const half = Math.floor(maxChars / 2);
  // The head+tail split keeps 2*half code points — one FEWER than maxChars on
  // an odd budget — so the omitted count must be measured against what is
  // actually kept, not against maxChars (odd budgets misreported by 1).
  const omitted = total - 2 * half;
  return `${sliceCodePoints(value, 0, half)}\n[… ${omitted} characters omitted …]\n${sliceCodePoints(value, total - half)}`;
}

export interface TransientCapResult extends CapResult {
  /** Number of lines the original had (0 = no line-windowing applied). */
  originalLines: number;
  /** Whether the char-budget clip was applied on top of the line window. */
  charClipped: boolean;
}

/**
 * Split output into logical lines, ignoring the single trailing empty element
 * a final newline produces (`"a\nb\n".split("\n")` is ["a","b",""]). Counting
 * that phantom element made a 20-line output ending in "\n" look like 21
 * lines and wrongly pass the TRANSIENT_MIN_LINES floor.
 */
export function splitOutputLines(output: string): { lines: string[]; trailingNewline: boolean } {
  const parts = output.split("\n");
  if (parts.length > 1 && parts[parts.length - 1] === "") {
    return { lines: parts.slice(0, -1), trailingNewline: true };
  }
  return { lines: parts, trailingNewline: false };
}

/** UTF-8 byte length — the measure the engine persists and sends. */
function utf8ByteLength(s: string): number {
  return Buffer.byteLength(s, "utf8");
}

/**
 * Capture-time cap for transient-class tool outputs (bash/grep/glob/find/search).
 *
 * Deterministic pure function: the same input always yields the same bytes, so
 * the capped output that lands in the persisted history is byte-stable. Applied
 * ONCE per tool result at tool.execute.after — never re-applied to history.
 *
 * Non-growth guarantee is measured in UTF-8 BYTES — what the engine persists
 * and sends, not UTF-16 `.length`: the omission/pointer markers contain 3-byte
 * characters (…, —), so a candidate that is 1 char shorter can still be a few
 * BYTES longer. A transformation that is not strictly shorter in bytes is
 * rejected (`capped:false`, original returned).
 */
export function capTransientCapture(output: string): TransientCapResult {
  const outputBytes = utf8ByteLength(output);
  const { lines, trailingNewline } = splitOutputLines(output);
  let text = output;
  let windowed = false;
  let originalLines = 0;
  if (lines.length >= TRANSIENT_MIN_LINES) {
    const omitted = lines.length - TRANSIENT_HEAD_LINES - TRANSIENT_TAIL_LINES;
    const candidate =
      lines.slice(0, TRANSIENT_HEAD_LINES).join("\n") +
      `\n[... ${omitted} lines omitted ...]\n` +
      lines.slice(-TRANSIENT_TAIL_LINES).join("\n") +
      (trailingNewline ? "\n" : "");
    // Non-growth: a 21-line short output would GROW under marker overhead —
    // only window when the candidate actually saves UTF-8 bytes.
    if (utf8ByteLength(candidate) < outputBytes) {
      text = candidate;
      windowed = true;
      originalLines = lines.length;
    }
  }
  // Code-point budget, NOT UTF-16 .length: astral-dense text can be within
  // the 4000-code-point cap while its UTF-16 length is above it; the old
  // pre-check then reported charClipped=true for text clipUtf8Safe returned
  // unchanged (the capture hook appended pointer+marker to uncapped bytes).
  const charBudgetFits = text.length <= TRANSIENT_CHAR_CAP || countCodePoints(text) <= TRANSIENT_CHAR_CAP;
  if (charBudgetFits) {
    return { output: text, capped: windowed, originalLines: windowed ? originalLines : 0, charClipped: false };
  }
  const clipped = clipUtf8Safe(text, TRANSIENT_CHAR_CAP);
  if (utf8ByteLength(clipped) >= outputBytes) {
    // The char clip did not beat the original in BYTES (e.g. a ~4,030-char
    // line whose 3-byte marker characters outweigh the saved characters).
    return windowed
      ? { output: text, capped: true, originalLines, charClipped: false }
      : { output, capped: false, originalLines: 0, charClipped: false };
  }
  if (windowed && utf8ByteLength(clipped) >= utf8ByteLength(text)) {
    // Windowed text is already shorter than the clipped form.
    return { output: text, capped: true, originalLines, charClipped: false };
  }
  // Case C (few long lines — under TRANSIENT_MIN_LINES but over the char
  // budget): NO windowing was applied, so originalLines must stay 0 per the
  // interface contract above. Returning lines.length here made the caller
  // re-derive a phantom window (overlapping head/tail slices on a
  // short-line output, a negative omitted count) and char-clip the pointer
  // away.
  return { output: clipped, capped: true, originalLines: windowed ? originalLines : 0, charClipped: true };
}
