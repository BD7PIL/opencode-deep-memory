/**
 * A-plan capture-time cap (tool.execute.after) — the 0.17 repositioning.
 *
 * The provider has never seen the bytes this hook mutates (the engine
 * normalizes afterEvent.result only after the after-hooks run), so capping
 * here structurally cannot break the prompt-cache prefix. These tests pin the
 * three properties the ask names: determinism, once-per-output, and the
 * clip()-style UTF-8 surrogate-pair protection (中文不劈半).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createToolExecuteAfterHandler, PROCESSED_CALL_ID_LIMIT } from "../../src/hooks/tool-execute-after.js";
import { capToolOutput, capTransientCapture, clipUtf8Safe, countCodePoints, sliceCodePoints, TRANSIENT_CHAR_CAP } from "../../src/compress/capture-cap.js";
import { COMPRESSION_DEFAULTS, type RetentionConfig } from "../../src/shared/compression-config.js";
import { createPluginState, type PluginState } from "../../src/hooks/shared-state.js";

function tmpProject(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "dm-exec-after-"));
}

describe("capTransientCapture (pure cap function)", () => {
  it("leaves short outputs untouched", () => {
    const r = capTransientCapture("short output");
    expect(r.capped).toBe(false);
    expect(r.output).toBe("short output");
  });

  it("line-windows >20 lines (TRANSIENT_MIN_LINES=21) to head 10 + tail 10", () => {
    const lines = Array.from({ length: 40 }, (_, i) => `L${i}`);
    const r = capTransientCapture(lines.join("\n"));
    expect(r.capped).toBe(true);
    expect(r.output).toContain("L0");
    expect(r.output).toContain("L39");
    expect(r.output).not.toContain("L20\n");
    expect(r.output).toContain("20 lines omitted");
    expect(r.originalLines).toBe(40);
  });

  it("line-window floor: 19 and 20 lines are untouched, 21 windows with exactly 1 line omitted (never 0)", () => {
    // TRANSIENT_MIN_LINES was 20 == HEAD(10)+TAIL(10): at exactly 20 lines the
    // window omitted 0 lines while still reporting capped=true — the "capped"
    // output GREW (marker overhead) and carried `[... 0 lines omitted ...]`.
    // Lines are long enough that omitting 1 line saves more than the marker
    // costs (short 21-line outputs are now rejected by the non-growth guard).
    const mk = (n: number) => Array.from({ length: n }, (_, i) => `L${i} ${"x".repeat(40)}`).join("\n");
    for (const n of [19, 20]) {
      const r = capTransientCapture(mk(n));
      expect(r.capped).toBe(false);
      expect(r.output).toBe(mk(n));
    }
    const raw21 = mk(21);
    const r21 = capTransientCapture(raw21);
    expect(r21.capped).toBe(true);
    expect(r21.output).toContain("1 lines omitted");
    expect(r21.output).not.toContain("0 lines omitted");
    expect(r21.originalLines).toBe(21);
    expect(r21.output).not.toContain("L10 ");
    expect(r21.output.length).toBeLessThan(raw21.length);
  });

  it("trailing newline is NOT counted as an extra line: 20 lines + \\n stays untouched", () => {
    // split("\n") yields a phantom trailing "" — that made 20 lines ending in
    // a newline look like 21 entries and wrongly pass the line floor. Lines
    // are long enough that the buggy window WOULD be shorter (otherwise the
    // non-growth guard would mask the counting bug).
    const text = Array.from({ length: 20 }, (_, i) => `L${i} ${"x".repeat(40)}`).join("\n") + "\n";
    const r = capTransientCapture(text);
    expect(r.capped).toBe(false);
    expect(r.output).toBe(text);
  });

  it("non-growth guarantee: capped output is NEVER longer than its input (UTF-8 BYTES)", () => {
    // Reviewer cases: 21 short lines (73B) used to become 95B, 40 short lines
    // 149B became grow-prone, a 4001-char single line became 4028B. The
    // measure is UTF-8 bytes (what is persisted/sent): markers contain 3-byte
    // chars, so "x".repeat(4030) was 1 char shorter but 3 BYTES longer.
    const fixtures = [
      "short output",
      Array.from({ length: 19 }, (_, i) => `L${i}`).join("\n"),
      Array.from({ length: 20 }, (_, i) => `L${i}`).join("\n"),
      Array.from({ length: 20 }, (_, i) => `L${i}`).join("\n") + "\n",
      Array.from({ length: 21 }, (_, i) => `L${i}`).join("\n"),
      Array.from({ length: 21 }, (_, i) => `L${i}`).join("\n") + "\n",
      Array.from({ length: 40 }, (_, i) => `L${i}`).join("\n"),
      "x".repeat(4001),
      "x".repeat(4030),
      "x".repeat(4286),
      "x".repeat(4000),
      "𝕏".repeat(5000),
      Array.from({ length: 21 }, (_, i) => `line ${i} ${"x".repeat(40)}`).join("\n"),
    ];
    for (const f of fixtures) {
      const r = capTransientCapture(f);
      const srcBytes = Buffer.byteLength(f, "utf8");
      const outBytes = Buffer.byteLength(r.output, "utf8");
      expect(outBytes).toBeLessThanOrEqual(srcBytes); // never grows (bytes)
      if (r.capped) expect(outBytes).toBeLessThan(srcBytes); // capped ⇒ strictly shorter
    }
    // The specific "just over floor" short shapes stay uncapped.
    expect(capTransientCapture(Array.from({ length: 21 }, (_, i) => `L${i}`).join("\n")).capped).toBe(false);
    expect(capTransientCapture("x".repeat(4001)).capped).toBe(false);
    expect(capTransientCapture("x".repeat(4030)).capped).toBe(false);
  });

  it("char-clips few very long lines (single-line blob)", () => {
    const blob = "x".repeat(TRANSIENT_CHAR_CAP + 5000);
    const r = capTransientCapture(blob);
    expect(r.capped).toBe(true);
    expect(r.charClipped).toBe(true);
    expect(r.output.length).toBeLessThan(blob.length);
    expect(r.output).toContain("characters omitted");
  });

  it("is deterministic: same input → byte-identical output", () => {
    const text = Array.from({ length: 100 }, (_, i) => `中文行 ${i} content`).join("\n") + "\n" + "y".repeat(TRANSIENT_CHAR_CAP + 100);
    const a = capTransientCapture(text);
    const b = capTransientCapture(text);
    expect(a.output).toBe(b.output);
    expect(a.capped).toBe(b.capped);
  });

  it("Case C (few long lines, <TRANSIENT_MIN_LINES): char-only clip reports originalLines=0 — never a phantom window", () => {
    // 15 lines x ~300 chars: over the 4,000-char budget but under the
    // TRANSIENT_MIN_LINES(21) window floor. The contract (originalLines 0 = no
    // line-windowing applied) must hold on this path — returning lines.length
    // made the caller re-derive an overlapping window with a negative omitted
    // count and clip the recovery pointer out of the inline bytes.
    const lines = Array.from({ length: 15 }, (_, i) => ("line " + i + " ").padEnd(300, "x"));
    const r = capTransientCapture(lines.join("\n"));
    expect(r.capped).toBe(true);
    expect(r.charClipped).toBe(true);
    expect(r.originalLines).toBe(0);
  });

  it("astral-dense text within the CODE-POINT budget is NOT capped (UTF-16 length > cap, code points ≤ cap)", () => {
    // 2,500 😀 = 5,000 UTF-16 units > 4,000 char cap, but only 2,500 code
    // points ≤ 4,000. The old UTF-16 .length pre-check reported capped:true /
    // charClipped:true while clipUtf8Safe returned the text UNCHANGED — the
    // handler then appended pointer + deep_expand marker to uncapped bytes.
    const text = "😀".repeat(2500);
    expect(text.length).toBeGreaterThan(TRANSIENT_CHAR_CAP);
    expect(Array.from(text).length).toBeLessThanOrEqual(TRANSIENT_CHAR_CAP);
    const r = capTransientCapture(text);
    expect(r.capped).toBe(false);
    expect(r.charClipped).toBe(false);
    expect(r.output).toBe(text);
  });

  it("astral-dense text ABOVE the code-point budget is still char-clipped", () => {
    const text = "😀".repeat(5000); // 5,000 code points > 4,000 budget
    const r = capTransientCapture(text);
    expect(r.capped).toBe(true);
    expect(r.charClipped).toBe(true);
    expect(r.output.length).toBeLessThan(text.length);
    expect(Buffer.from(r.output, "utf8").toString("utf8")).toBe(r.output);
  });

  it("windowed text slightly over the char budget: clip is not shorter → returns windowed text with charClipped:false", () => {
    // 21 × 198-char lines (4,178B): windowed text is 4,006B — over the 4,000
    // cap, but clipUtf8Safe(text, 4000) would be LONGER than the windowed text
    // (2,000+marker+2,000). The windowed text must win, charClipped=false.
    const lines = Array.from({ length: 21 }, (_, i) => String(i).padEnd(198, "x"));
    const raw = lines.join("\n");
    const r = capTransientCapture(raw);
    expect(r.capped).toBe(true);
    expect(r.originalLines).toBe(21);
    expect(r.charClipped).toBe(false);
    expect(r.output.length).toBeGreaterThan(4000); // really on the char-budget edge
    expect(r.output).toContain("1 lines omitted");
    expect(r.output).not.toContain("characters omitted");
    expect(r.output).toBe(
      lines.slice(0, 10).join("\n") + "\n[... 1 lines omitted ...]\n" + lines.slice(-10).join("\n"),
    );
    expect(Buffer.byteLength(r.output, "utf8")).toBeLessThan(Buffer.byteLength(raw, "utf8"));
  });
});

describe("clipUtf8Safe (clip()-style surrogate protection)", () => {
  it("never splits an astral surrogate pair (中文/𝕏 劈半防护) — cut points land INSIDE pairs", () => {
    // Adversarial alignment: the 1-unit BMP prefix 'a' shifts every astral
    // pair to an ODD UTF-16 start, so naive UTF-16 slicing at half=1000 units
    // cuts pair 499 in half (and slice(-1000) starts on pair 2000's low
    // surrogate). With an even prefix the naive version accidentally lands on
    // pair boundaries and the assertions below pass — that was the gap.
    const text = "a" + "𝕏".repeat(3000) + "b";
    expect(Array.from(text).length).toBe(3002); // code points (UTF-16: 6002)
    const clipped = clipUtf8Safe(text, 2000);
    expect(clipped.length).toBeLessThan(text.length);
    // A lone surrogate survives a JS string round-trip but becomes U+FFFD when
    // re-encoded — the round-trip equality proves no pair was split.
    expect(Buffer.from(clipped, "utf8").toString("utf8")).toBe(clipped);
    // The astral character appears intact (2 UTF-16 units together).
    expect(clipped).toContain("𝕏");
    expect(clipped.startsWith("a𝕏")).toBe(true);
    expect(clipped.endsWith("𝕏b")).toBe(true);
    // Code-point count, exact: 3002 total − 2000 kept = 1002 omitted.
    expect(clipped).toContain("1002 characters omitted");
  });

  it("respects the budget and keeps head+tail", () => {
    const text = "中".repeat(6000);
    const clipped = clipUtf8Safe(text, 1000);
    expect(Array.from(clipped).length).toBeLessThanOrEqual(1000 + 100); // marker adds chars
    expect(clipped.startsWith("中")).toBe(true);
    expect(clipped.endsWith("中")).toBe(true);
    expect(clipped).toContain("characters omitted");
  });

  it("returns the value unchanged when within budget (code-point counting)", () => {
    // 3000 astral chars = 6000 UTF-16 units but 3000 code points.
    const text = "𠀀".repeat(3000);
    expect(text.length).toBe(6000);
    expect(clipUtf8Safe(text, 3000)).toBe(text);
  });

  it("hits the UTF-16-length early return when value.length <= maxChars", () => {
    expect(clipUtf8Safe("abcd", 4)).toBe("abcd");
    expect(clipUtf8Safe("a", 1)).toBe("a");
    expect(clipUtf8Safe("", 0)).toBe("");
    expect(clipUtf8Safe("中", 1)).toBe("中");
  });

  it("degenerate budgets return exact-budget astral input unchanged (never a '0 characters omitted' marker)", () => {
    // value.length > maxChars but code points == maxChars: the total<=maxChars
    // early return must run BEFORE the maxChars<2 degenerate branch.
    expect(clipUtf8Safe("𝕏", 1)).toBe("𝕏");
    expect(clipUtf8Safe("😀", 1)).toBe("😀");
    expect(clipUtf8Safe("a𝕏", 2)).toBe("a𝕏");
    expect(clipUtf8Safe("😀😀", 2)).toBe("😀😀");
  });

  it("maxChars=1 no longer balloons past maxChars + marker length (slice(-0) regression)", () => {
    // Regression: half = floor(1/2) = 0 fell through to chars.slice(-0) —
    // which is slice(0), the WHOLE array — so the "clip" output contained the
    // full original plus the marker and was LONGER than the input
    // (clipUtf8Safe('abcdefgh', 1) measured 36 chars).
    const markerFor = (omitted: number) => `\n[… ${omitted} characters omitted …]\n`;
    const input = "abcdefgh";
    const out = clipUtf8Safe(input, 1);
    // Output bounded by maxChars + the omission marker.
    expect(out.length).toBeLessThanOrEqual(1 + markerFor(input.length - 1).length);
    // The FIRST code point is what is kept (slice(-keep) would keep 'h'):
    expect(out).toBe("a\n[… 7 characters omitted …]");
    expect(out.startsWith("a")).toBe(true);
    // The full original must not survive inside the "clipped" output.
    expect(out).not.toContain(input);
    // Failure evidence is still on the record: the marker names the count.
    expect(out).toContain("7 characters omitted");

    // Same bounds on a longer input, where the output also stays below the
    // original length (the degenerate branch keeps 1 code point + marker).
    const long = "y".repeat(400);
    const longOut = clipUtf8Safe(long, 1);
    expect(longOut.length).toBeLessThanOrEqual(1 + markerFor(long.length - 1).length);
    expect(longOut.length).toBeLessThanOrEqual(long.length);
    expect(longOut.startsWith("y\n")).toBe(true);
  });

  it("maxChars=2 is the head+tail boundary (NOT the degenerate branch): keeps first AND last code point", () => {
    // `maxChars < 2` is the degenerate branch cutoff. At exactly 2 the
    // head+tail split applies: half = floor(2/2) = 1 → 'a' + marker + 'h'.
    // A `< 3` drift would produce 'ab' + marker (no tail) and fail this.
    const out = clipUtf8Safe("abcdefgh", 2);
    expect(out).toBe("a\n[… 6 characters omitted …]\nh");
    expect(out.startsWith("a")).toBe(true);
    expect(out.endsWith("h")).toBe(true);
  });

  it("countCodePoints / sliceCodePoints are surrogate-pair safe without materializing arrays", () => {
    const s = "a𝕏b😀c"; // 5 code points, 7 UTF-16 units
    expect(s.length).toBe(7);
    expect(countCodePoints(s)).toBe(5);
    expect(countCodePoints("")).toBe(0);
    expect(sliceCodePoints(s, 0, 2)).toBe("a𝕏");
    expect(sliceCodePoints(s, 1, 4)).toBe("𝕏b😀");
    expect(sliceCodePoints(s, 4)).toBe("c");
    expect(sliceCodePoints(s, 5)).toBe("");
    expect(sliceCodePoints(s, 9)).toBe("");
    expect(sliceCodePoints(s, 0, 0)).toBe("");
    expect(sliceCodePoints("", 0)).toBe("");
    // Slices never contain lone surrogates.
    for (let start = 0; start <= 5; start++) {
      for (let end = start; end <= 5; end++) {
        const part = sliceCodePoints(s, start, end);
        expect(Buffer.from(part, "utf8").toString("utf8")).toBe(part);
      }
    }
  });

  it("maxChars=0 degrades to marker-only output instead of echoing the input", () => {
    const out = clipUtf8Safe("z".repeat(50), 0);
    expect(out).not.toContain("z");
    expect(out).toContain("50 characters omitted");
  });

  it("maxChars<2 degenerate branch is surrogate-pair safe on astral input", () => {
    const astral = "𝕏".repeat(5); // 5 code points, 10 UTF-16 units
    const one = clipUtf8Safe(astral, 1);
    // Keeps the FIRST whole code point (not a lone high surrogate) and counts
    // what is actually kept in code points.
    expect(one).toBe("𝕏\n[… 4 characters omitted …]");
    expect(one.startsWith("𝕏\n")).toBe(true);
    expect(Buffer.from(one, "utf8").toString("utf8")).toBe(one);
    expect(one).not.toContain(astral);

    const zero = clipUtf8Safe(astral, 0);
    expect(zero).toBe("\n[… 5 characters omitted …]");
    expect(zero).not.toContain("𝕏");
    expect(Buffer.from(zero, "utf8").toString("utf8")).toBe(zero);

    // Negative budgets take the same degenerate branch (keep = 0).
    expect(clipUtf8Safe(astral, -1)).toBe(zero);

    // BMP + astral mix: keeps 'a' intact, no split pair.
    const mixed = "a" + astral;
    const mixedOut = clipUtf8Safe(mixed, 1);
    expect(mixedOut).toBe("a\n[… 5 characters omitted …]");
    expect(Buffer.from(mixedOut, "utf8").toString("utf8")).toBe(mixedOut);
  });

  it("odd maxChars reports the count of what is ACTUALLY kept, not the budget", () => {
    // maxChars=5 → half=2 → head 'ab' + tail 'gh' = 4 kept; omitted must be 4,
    // not maxChars(5)-based 3 (the old off-by-one).
    const out = clipUtf8Safe("abcdefgh", 5);
    expect(out).toContain("4 characters omitted");
    expect(out.startsWith("ab")).toBe(true);
    expect(out.endsWith("gh")).toBe(true);
    // Even budgets keep exactly maxChars and the count stays exact.
    const even = clipUtf8Safe("abcdefgh", 6);
    expect(even).toBe("abc\n[… 2 characters omitted …]\nfgh");
  });
});

describe("tool.execute.after — capture-time capping", () => {
  let state: PluginState;
  let project: string;

  beforeEach(() => {
    state = createPluginState();
    project = tmpProject();
  });

  afterEach(() => {
    fs.rmSync(project, { recursive: true, force: true });
  });

  const bigBash = () => Array.from({ length: 60 }, (_, i) => `noise line ${i}`).join("\n");

  const run = (tool: string, output: string, callID?: string, args?: Record<string, unknown>) => {
    const handler = createToolExecuteAfterHandler({ state, projectPath: project });
    const outputBag = { title: "", output, metadata: undefined };
    return handler({ tool, sessionID: "s1", callID, args: args ?? {} } as never, outputBag as never).then(() => outputBag);
  };

  it("caps a transient bash output with a deep_expand marker and dumps the original", async () => {
    const bag = await run("bash", bigBash(), "call-1");
    expect(bag.output).toContain("deep_expand(");
    expect(bag.output).not.toContain("noise line 30\n");
    expect(bag.output).toContain(".tool-outputs");
    // Full original recoverable from the dump + CCR.
    const dumpDir = path.join(project, ".deep-memory", ".tool-outputs");
    const files = fs.readdirSync(dumpDir);
    expect(files.length).toBe(1);
    expect(fs.readFileSync(path.join(dumpDir, files[0]), "utf8")).toContain("noise line 30");
  });

  it("processes one callID once within the bounded window: replaying UNCAPPED bytes with the same callID is a no-op", async () => {
    // ONE handler instance across all events — processedCallIDs lives in the
    // handler's closure, so the previous version of this test (which built a
    // fresh handler per call) could never reach the one-shot guard at all.
    const handler = createToolExecuteAfterHandler({ state, projectPath: project });
    const fresh = bigBash();

    const firstBag = { title: "", output: fresh, metadata: undefined };
    await handler({ tool: "bash", sessionID: "s1", callID: "call-once", args: {} } as never, firstBag as never);
    expect(firstBag.output).not.toBe(fresh);
    expect(firstBag.output).toContain("deep_expand(");

    // The engine replays the SAME callID with the same UNCAPPED bytes: the
    // callID one-shot guard must return untouched. isAlreadyCapped cannot
    // catch this (the replayed bytes are raw), so this is the ONLY guard
    // standing between a replayed after-event and a second cap of bytes the
    // provider has already seen.
    const replayBag = { title: "", output: fresh, metadata: undefined };
    await handler({ tool: "bash", sessionID: "s1", callID: "call-once", args: {} } as never, replayBag as never);
    expect(replayBag.output).toBe(fresh);
    // Exactly one dump exists — the replay wrote nothing.
    expect(fs.readdirSync(path.join(project, ".deep-memory", ".tool-outputs"))).toHaveLength(1);

    // The OTHER guard still holds: already-capped bytes under a new callID
    // are skipped by the marker check.
    const thirdBag = { title: "", output: firstBag.output, metadata: undefined };
    await handler({ tool: "bash", sessionID: "s1", callID: "call-other", args: {} } as never, thirdBag as never);
    expect(thirdBag.output).toBe(firstBag.output);
    expect(fs.readdirSync(path.join(project, ".deep-memory", ".tool-outputs"))).toHaveLength(1);
  });

  it("untouched when below the capture cap (preserve edit / summarize read)", async () => {
    const big = bigBash();
    const editBag = await run("edit", big, "call-e");
    expect(editBag.output).toBe(big);
    const readBag = await run("read", big, "call-r");
    expect(readBag.output).toBe(big);
    // No dumps were written — nothing crossed its DEFAULT_CAPS entry.
    expect(fs.existsSync(path.join(project, ".deep-memory", ".tool-outputs"))).toBe(false);
  });

  it("STALE reads return untouched at capture time — the per-turn paths own the [OUTDATED] marking", async () => {
    // classifier: a read whose first line is a tracked-edit path → "stale".
    // The early return (tool-execute-after "capture time owns caps only")
    // must fire BEFORE the retention lookup: without it the stale read would
    // be capped + dumped + CCR'd HERE and then per-turn marked [OUTDATED] —
    // double processing, and a dump of bytes about to be marked stale.
    state.trackEdit("src/auth.ts");
    const bigStale = `src/auth.ts\n${"x".repeat(60_000)}`; // > read cap 50_000
    const bag = await run("read", bigStale, "call-stale");
    expect(bag.output).toBe(bigStale); // byte-identical — no cap fired
    expect(bag.output).not.toContain("deep_expand(");
    expect(bag.output).not.toContain("[OUTDATED");
    // No dump was written for the stale read.
    expect(fs.existsSync(path.join(project, ".deep-memory", ".tool-outputs"))).toBe(false);
    // Fresh read consumed only the CAPTURE-TIME pending marker: the full edit
    // set is kept so per-turn path 4 still marks old reads stale.
    expect(state.getRecentEdits()).toEqual(["src/auth.ts"]);
    expect(state.getPendingRecentEdits()).toEqual([]);
    // A later read of the SAME path is no longer stale → summarize-capped.
    const bigAgain = `src/auth.ts\n${"z".repeat(60_000)}`;
    const againBag = await run("read", bigAgain, "call-again");
    expect(againBag.output).not.toBe(bigAgain);
    expect(againBag.output.length).toBeLessThan(bigAgain.length);
    // A NON-stale read of the same size IS capped (same handler, no trackEdit
    // hit): proves the skip above came from the stale verdict, not from size.
    const bigFresh = `src/other.ts\n${"x".repeat(60_000)}`;
    const freshBag = await run("read", bigFresh, "call-fresh");
    expect(freshBag.output).not.toBe(bigFresh);
    expect(freshBag.output.length).toBeLessThan(bigFresh.length);
  });

  it("stale-read detection parses the engine's real read output (<path>…</path>) and resolves relative edit refs against projectPath", async () => {
    // opencode 1.18.31 file-read output template:
    //   `<path>/abs/.../src/auth.ts</path>\n<type>file</type>\n<content>\n1: ...`
    // The edit arg is relative; projectPath resolves both sides to full paths.
    state.trackEdit("src/auth.ts");
    const absReadPath = path.join(project, "src", "auth.ts");
    const realOutput = `<path>${absReadPath}</path>\n<type>file</type>\n<content>\n1: ${"x".repeat(60_000)}\n</content>`;
    const bag = await run("read", realOutput, "call-stale-real");
    expect(bag.output).toBe(realOutput); // stale skip — NOT summarize-capped
    expect(fs.existsSync(path.join(project, ".deep-memory", ".tool-outputs"))).toBe(false);
    // Full edit set kept for path 4; capture-time pending consumed.
    expect(state.getRecentEdits()).toEqual(["src/auth.ts"]);
    expect(state.getPendingRecentEdits()).toEqual([]);
    // Fresh read of the same path is classified summarize and capped.
    const realFresh = `<path>${absReadPath}</path>\n<type>file</type>\n<content>\n1: ${"z".repeat(60_000)}\n</content>`;
    const freshBag = await run("read", realFresh, "call-fresh-real");
    expect(freshBag.output).not.toBe(realFresh);
    expect(freshBag.output.length).toBeLessThan(realFresh.length);
  });

  it("path matching is full-path: a bare-filename read elsewhere does NOT steal a nested edit's stale status", async () => {
    // Former suffix match: edit "src/index.ts" matched read "index.ts" in ANY
    // directory (and "README.md" matched docs/README.md). Now relative refs
    // resolve against projectPath and compare as full paths only.
    state.trackEdit("src/index.ts");
    const otherIndex = path.join(project, "index.ts");
    const readOther = `<path>${otherIndex}</path>\n<type>file</type>\n<content>\n1: ${"q".repeat(60_000)}\n</content>`;
    const bag = await run("read", readOther, "call-other-index");
    expect(bag.output).not.toBe(readOther); // summarize-capped, NOT stale-skipped
    expect(bag.output.length).toBeLessThan(readOther.length);
    // The pending edit marker for src/index.ts was not consumed.
    expect(state.getPendingRecentEdits()).toEqual(["src/index.ts"]);
  });

  it("non-growth through the handler: just-over-floor short outputs stay untouched, no dump/CCR", async () => {
    // 21 short lines (73B) / 20 lines + trailing newline / 40 short lines
    // (149B) — the replacement text including pointer + deep_expand marker
    // would be LONGER than the input, so the handler must skip the cap and
    // leave no .tool-outputs dump / CCR entry behind.
    const short21 = Array.from({ length: 21 }, (_, i) => `L${i}`).join("\n");
    const twentyNl = Array.from({ length: 20 }, (_, i) => `L${i}`).join("\n") + "\n";
    const short40 = Array.from({ length: 40 }, (_, i) => `L${i}`).join("\n");
    for (const [i, raw] of [short21, twentyNl, short40].entries()) {
      const bag = await run("glob", raw, `call-nogrow-${i}`);
      expect(bag.output).toBe(raw); // NOT grown, not windowed
      expect(bag.output.length).toBeLessThanOrEqual(raw.length);
    }
    expect(fs.existsSync(path.join(project, ".deep-memory", ".tool-outputs"))).toBe(false);
    expect(state.ccrEntries()).toHaveLength(0);

    // 4001-char single line: omission marker outweighs the saved character.
    const line4001 = "x".repeat(4001);
    const bag = await run("bash", line4001, "call-nogrow-4001");
    expect(bag.output).toBe(line4001);
    expect(fs.existsSync(path.join(project, ".deep-memory", ".tool-outputs"))).toBe(false);

    // UTF-8 byte probe: "x".repeat(4030) → pure clip would be 1 char shorter
    // but 3 BYTES longer (3-byte marker chars), so the pure non-growth guard
    // rejects it before the handler sees it — environment-independent.
    const raw4030 = "x".repeat(4030);
    const b4030 = await run("bash", raw4030, "call-nogrow-4030");
    expect(b4030.output).toBe(raw4030); // unchanged — not byte-grown
    expect(Buffer.byteLength(b4030.output, "utf8")).toBeLessThanOrEqual(Buffer.byteLength(raw4030, "utf8"));
    expect(fs.existsSync(path.join(project, ".deep-memory", ".tool-outputs"))).toBe(false);
    expect(state.ccrEntries()).toHaveLength(0);

    // 4286 chars: whether the handler accepts or rejects the cap depends on
    // the project-path length embedded in the pointer (long Windows temp vs
    // short Linux /tmp) — assert only the unconditional byte non-growth
    // invariant here; the exact accept/reject boundary is probed dynamically
    // in the next test.
    const raw4286 = "x".repeat(4286);
    const b4286 = await run("bash", raw4286, "call-nogrow-4286");
    const outB = Buffer.byteLength(b4286.output, "utf8");
    const inB = Buffer.byteLength(raw4286, "utf8");
    expect(outB).toBeLessThanOrEqual(inB);
    if (b4286.output !== raw4286) expect(outB).toBeLessThan(inB);
  });

  it("handler non-growth holds around the exact char-length boundary (UTF-8 bytes; pointer/marker have 3-byte chars)", async () => {
    // Measure the handler's candidate length C once (pointer path + deep_expand
    // marker included), then probe n = C-2 .. C+6: a .length-based guard admits
    // n > C while the 3-byte marker chars (…, —) make the BYTES grow.
    const probeRaw = "x".repeat(5000);
    const probeBag = await run("bash", probeRaw, "call-probe-5000");
    expect(probeBag.output).toContain("deep_expand(");
    const overhead = probeBag.output.length - capTransientCapture(probeRaw).output.length;
    const clipped4300 = capTransientCapture("x".repeat(4300)).output.length;
    const candidateLen = clipped4300 + overhead;
    for (let n = candidateLen - 2; n <= candidateLen + 6; n++) {
      const raw = "x".repeat(n);
      const bag = await run("bash", raw, `call-byte-edge-${n}`);
      const outBytes = Buffer.byteLength(bag.output, "utf8");
      const inBytes = Buffer.byteLength(raw, "utf8");
      expect(outBytes, `n=${n}`).toBeLessThanOrEqual(inBytes);
      if (bag.output !== raw) expect(outBytes, `n=${n}`).toBeLessThan(inBytes);
    }
  });

  it("tracker wiring: read reaches tracker.recordRead; edit/write feed trackEdit; apply_patch parses its patch paths", async () => {
    const recorded: Array<{ path: string; content: string }> = [];
    const tracker = { recordRead: (p: string, c: string) => recorded.push({ path: p, content: c }) };
    const handler = createToolExecuteAfterHandler({ state, projectPath: project, tracker: tracker as never });

    const readBag = { title: "", output: "small output", metadata: undefined };
    await handler({ tool: "read", sessionID: "s1", callID: "tr-1", args: { filePath: "src/a.ts" } } as never, readBag as never);
    expect(recorded).toEqual([{ path: "src/a.ts", content: "small output" }]);

    const editBag = { title: "", output: "ok", metadata: undefined };
    await handler({ tool: "edit", sessionID: "s1", callID: "tr-2", args: { filePath: "src/edited.ts" } } as never, editBag as never);
    const writeBag = { title: "", output: "ok", metadata: undefined };
    await handler({ tool: "write", sessionID: "s1", callID: "tr-3", args: { filePath: "src/written.ts" } } as never, writeBag as never);
    expect(state.getRecentEdits()).toEqual(expect.arrayContaining(["src/edited.ts", "src/written.ts"]));

    // apply_patch carries only patchText (no filePath): paths come from the
    // `*** Update File:` / `*** Move to:` / `*** Add File:` / `*** Delete File:` headers.
    const patch = [
      "*** Begin Patch",
      "*** Update File: src/patched.ts",
      "@@",
      "-a",
      "+b",
      "*** Move to: src/moved.ts",
      "*** Add File: src/new.ts",
      "*** Delete File: src/old.ts",
      "*** End Patch",
    ].join("\n");
    const patchBag = { title: "", output: "applied", metadata: undefined };
    await handler({ tool: "apply_patch", sessionID: "s1", callID: "tr-4", args: { patchText: patch } } as never, patchBag as never);
    expect(state.getRecentEdits()).toEqual(
      expect.arrayContaining(["src/patched.ts", "src/moved.ts", "src/new.ts", "src/old.ts"]),
    );
  });

  it("callID one-shot guard is bounded: the oldest id is evicted after PROCESSED_CALL_ID_LIMIT", async () => {
    const handler = createToolExecuteAfterHandler({ state, projectPath: project });
    const rawBig = bigBash();
    const first = { title: "", output: rawBig, metadata: undefined };
    await handler({ tool: "bash", sessionID: "s1", callID: "evict-me", args: {} } as never, first as never);
    expect(first.output).toContain("deep_expand(");

    for (let i = 0; i < PROCESSED_CALL_ID_LIMIT; i++) {
      const filler = { title: "", output: "small output", metadata: undefined };
      await handler({ tool: "bash", sessionID: "s1", callID: `filler-${i}`, args: {} } as never, filler as never);
    }

    // "evict-me" left the bounded set: a raw replay is processed (capped) again.
    const replay = { title: "", output: rawBig, metadata: undefined };
    await handler({ tool: "bash", sessionID: "s1", callID: "evict-me", args: {} } as never, replay as never);
    expect(replay.output).not.toBe(rawBig);
    expect(replay.output).toContain("deep_expand(");
  });

  it("中文边界: capped bytes never split a surrogate pair", async () => {
    // Single long line mixing BMP Chinese and astral chars — forces the char
    // clip path. The 5-unit BMP prefix misaligns the astral run to an odd
    // UTF-16 start, so half=2000 units lands on a HIGH surrogate (a naive
    // UTF-16 slice would emit a lone surrogate here).
    const cjkBlob = "构建失败：" + "𝕏".repeat(5000) + "回滚";
    const bag = await run("bash", cjkBlob, "call-cjk");
    expect(bag.output).not.toBe(cjkBlob);
    // Round-trip through UTF-8 is lossless → no lone surrogate anywhere.
    expect(Buffer.from(bag.output, "utf8").toString("utf8")).toBe(bag.output);
    expect(bag.output).toContain("deep_expand(");
  });

  it("Case C: pointer survives for few-long-lines outputs (no phantom window, no negative omitted)", async () => {
    // 15 lines x 300 chars — under the TRANSIENT_MIN_LINES window floor but over the
    // 4,000-char budget. Regression for the originalLines contract breach: the
    // caller must take the char-only branch (pointer appended as its own
    // line), never re-derive a window whose middle clip swallows the pointer.
    const lines = Array.from({ length: 15 }, (_, i) => ("line " + i + " ").padEnd(300, "x"));
    const bag = await run("bash", lines.join("\n"), "call-caseC");
    expect(bag.output).toContain(".tool-outputs");
    expect(bag.output).toContain("use read or grep");
    expect(bag.output).toContain("deep_expand(");
    expect(bag.output).not.toMatch(/-\d+ lines omitted/);
    // The durable channel still holds the full original — including middle
    // lines the honest char clip omits inline.
    const dumpDir = path.join(project, ".deep-memory", ".tool-outputs");
    const files = fs.readdirSync(dumpDir);
    expect(fs.readFileSync(path.join(dumpDir, files[0]), "utf8")).toContain("line 7 ");
  });

  it("windowed output over the char budget keeps the pointer (re-attached trailing line)", async () => {
    // 30 lines x 300 chars: a genuine window, but the windowed text itself
    // exceeds the char budget — a blind clip would cut the middle marker line
    // and the .tool-outputs pointer inside it.
    const lines = Array.from({ length: 30 }, (_, i) => ("row " + i + " ").padEnd(300, "x"));
    const bag = await run("bash", lines.join("\n"), "call-winbig");
    expect(bag.output).toContain(".tool-outputs");
    expect(bag.output).toContain("use read or grep");
    expect(bag.output).toContain("deep_expand(");
    // Dump is intact.
    const dumpDir = path.join(project, ".deep-memory", ".tool-outputs");
    const files = fs.readdirSync(dumpDir);
    expect(fs.readFileSync(path.join(dumpDir, files[0]), "utf8")).toContain("row 15 ");
  });

  it("does not reprocess an output that already carries a marker from a previous turn", async () => {
    const hash24 = "a".repeat(24);
    const preCapped = bigBash() + `\n[compressed — call deep_expand("${hash24}") to restore original]`;
    const bag = await run("bash", preCapped, "call-marked");
    expect(bag.output).toBe(preCapped);
  });

  it("natural output that merely MENTIONS deep_expand( is still capped (marker guard needs the full pointer form)", async () => {
    // 60 lines (> TRANSIENT_MIN_LINES); one line contains the literal
    // "deep_expand(" the way a README/source read would. The old bare-substring
    // guard treated it as already capped and skipped the cap entirely.
    const lines = Array.from({ length: 60 }, (_, i) => `line ${i}`);
    lines[5] = 'docs mention deep_expand( "abc") and deep_expand(hash) here';
    const raw = lines.join("\n");
    const bag = await run("bash", raw, "call-mentions");
    expect(bag.output).not.toBe(raw);
    expect(bag.output).toContain("lines omitted");
    // A real injected pointer carries a 24-hex hash.
    expect(bag.output).toMatch(/deep_expand\("[0-9a-f]{24}"\)/);
  });

  it("natural output containing a deep_expand pointer still runs tracker/edit/fresh-read bookkeeping", async () => {
    const recorded: Array<{ path: string; content: string }> = [];
    const tracker = { recordRead: (p: string, c: string) => recorded.push({ path: p, content: c }) };
    const handler = createToolExecuteAfterHandler({ state, projectPath: project, tracker: tracker as never });
    const markerLine = 'const clue = deep_expand("aaaaaaaaaaaaaaaaaaaaaaaa");';

    // Edit output whose NATURAL text happens to contain the full pointer form:
    // the marker guard must not skip state.trackEdit.
    const editOut = `updated src/marked.ts\n${markerLine}`;
    const editBag = { title: "", output: editOut, metadata: undefined };
    await handler(
      { tool: "edit", sessionID: "s1", callID: "m-edit", args: { filePath: "src/marked.ts" } } as never,
      editBag as never,
    );
    expect(state.getRecentEdits()).toEqual(["src/marked.ts"]);
    expect(editBag.output).toBe(editOut); // marker-bearing output is not re-capped

    // Read of the edited file whose content contains the marker: tracker read,
    // fresh-read call marker and pending-edit consumption must all run.
    const readOut = `src/marked.ts\n${markerLine}\nbody after edit`;
    const readBag = { title: "", output: readOut, metadata: undefined };
    await handler(
      { tool: "read", sessionID: "s1", callID: "m-read", args: { filePath: "src/marked.ts" } } as never,
      readBag as never,
    );
    expect(recorded).toEqual([{ path: "src/marked.ts", content: readOut }]);
    expect(state.isFreshReadCall("m-read")).toBe(true);
    expect(state.getPendingRecentEdits()).toEqual([]);
    expect(state.getRecentEdits()).toEqual(["src/marked.ts"]);
    expect(readBag.output).toBe(readOut);
  });

  it("cap log reports UTF-8 byte lengths, not UTF-16 code units (CJK output)", async () => {
    const debug = vi.fn();
    const logger = {
      debug,
      warn: vi.fn(),
      info: vi.fn(),
      error: vi.fn(),
      trace: vi.fn(),
      for: vi.fn().mockReturnThis(),
      traceDir: vi.fn().mockReturnValue(null),
    };
    const handler = createToolExecuteAfterHandler({ state, projectPath: project, logger: logger as never });
    const original = "中".repeat(5000); // 5000 UTF-16 units, 15000 UTF-8 bytes
    const bag = { title: "", output: original, metadata: undefined };
    await handler({ tool: "bash", sessionID: "s1", callID: "call-log-bytes", args: {} } as never, bag as never);
    expect(bag.output).not.toBe(original);
    const call = debug.mock.calls.find(([msg]) => msg === "tool.execute.after: transient output capped at capture time");
    expect(call).toBeDefined();
    const meta = call?.[1] as { originalBytes: number; cappedBytes: number };
    expect(meta.originalBytes).toBe(Buffer.byteLength(original, "utf8"));
    expect(meta.cappedBytes).toBe(Buffer.byteLength(bag.output, "utf8"));
    expect(meta.originalBytes).toBe(15000);
    expect(meta.originalBytes).not.toBe(original.length);
  });

  it("empty output is a no-op", async () => {
    const bag = await run("bash", "", "call-empty");
    expect(bag.output).toBe("");
    expect(fs.existsSync(path.join(project, ".deep-memory", ".tool-outputs"))).toBe(false);
  });

  it("undefined output is a no-op, never a TypeError (v1 failed subtask G)", async () => {
    const handler = createToolExecuteAfterHandler({ state, projectPath: project });
    // A failed subtask can reach tool.execute.after with output undefined (and
    // a read tool with args still set). The old handler dereferenced
    // hookOutput.output before any validation and threw.
    await expect(
      handler({ tool: "bash", sessionID: "s1", callID: "undef-1", args: {} } as never, undefined as never),
    ).resolves.toBeUndefined();
    await expect(
      handler({ tool: "read", sessionID: "s1", callID: "undef-2", args: { filePath: "src/a.ts" } } as never, undefined as never),
    ).resolves.toBeUndefined();
    // Non-object outputs are guarded too.
    await expect(
      handler({ tool: "bash", sessionID: "s1", callID: "undef-3", args: {} } as never, "oops" as never),
    ).resolves.toBeUndefined();
    expect(state.getRecentEdits()).toEqual([]);
  });

  it("failed edit/write/apply_patch (empty output) never enters recentEdits", async () => {
    const handler = createToolExecuteAfterHandler({ state, projectPath: project });
    const empty = () => ({ title: "", output: "", metadata: undefined });
    await handler({ tool: "edit", sessionID: "s1", callID: "fail-e", args: { filePath: "src/failed.ts" } } as never, empty() as never);
    await handler({ tool: "write", sessionID: "s1", callID: "fail-w", args: { filePath: "src/failed-w.ts" } } as never, empty() as never);
    await handler(
      { tool: "apply_patch", sessionID: "s1", callID: "fail-p", args: { patchText: "*** Begin Patch\n*** Update File: src/failed-p.ts\n@@\n*** End Patch" } } as never,
      empty() as never,
    );
    expect(state.getRecentEdits()).toEqual([]);

    // A completed edit (non-empty output) still records its path.
    const ok = { title: "", output: "ok", metadata: undefined };
    await handler({ tool: "edit", sessionID: "s1", callID: "ok-e", args: { filePath: "src/ok.ts" } } as never, ok as never);
    expect(state.getRecentEdits()).toEqual(["src/ok.ts"]);
  });

  it("marks EVERY read of an edited path fresh (not only the first stale read), and a new edit invalidates earlier fresh reads", async () => {
    const handler = createToolExecuteAfterHandler({ state, projectPath: project });
    const editBag = { title: "", output: "ok", metadata: undefined };
    await handler({ tool: "edit", sessionID: "s1", callID: "e-1", args: { filePath: "src/auth.ts" } } as never, editBag as never);

    // First read after the edit: classified stale, consumes the pending marker.
    const read1 = "src/auth.ts\nbody after first edit";
    await handler({ tool: "read", sessionID: "s1", callID: "r-1", args: { filePath: "src/auth.ts" } } as never, { title: "", output: read1, metadata: undefined } as never);
    expect(state.isFreshReadCall("r-1")).toBe(true);

    // Second read of the SAME post-edit path: now summarize-class (pending
    // already consumed), but it STILL holds the current content — it must be
    // marked fresh too, or path 4 would mark it OUTDATED.
    const read2 = "src/auth.ts\nbody after first edit, second read";
    await handler({ tool: "read", sessionID: "s1", callID: "r-2", args: { filePath: "src/auth.ts" } } as never, { title: "", output: read2, metadata: undefined } as never);
    expect(state.isFreshReadCall("r-2")).toBe(true);

    // A NEW edit of the same path invalidates both earlier fresh-read markers
    // (they are stale relative to this newer edit)…
    await handler({ tool: "edit", sessionID: "s1", callID: "e-2", args: { filePath: "src/auth.ts" } } as never, { title: "", output: "ok", metadata: undefined } as never);
    expect(state.isFreshReadCall("r-1")).toBe(false);
    expect(state.isFreshReadCall("r-2")).toBe(false);

    // …while a read captured AFTER the new edit is fresh again. Relative edit
    // ref vs absolute <path> output resolves through projectPath.
    const absRead3 = `<path>${path.join(project, "src", "auth.ts")}</path>\n<type>file</type>\n<content>\n3: newest body\n</content>`;
    await handler({ tool: "read", sessionID: "s1", callID: "r-3", args: { filePath: "src/auth.ts" } } as never, { title: "", output: absRead3, metadata: undefined } as never);
    expect(state.isFreshReadCall("r-3")).toBe(true);
    expect(state.isFreshReadCall("r-1")).toBe(false);
  });
});

describe("capture-time cap — summarize/preserve rows (类盲帽收编)", () => {
  let state: PluginState;
  let project: string;

  beforeEach(() => {
    state = createPluginState();
    project = tmpProject();
  });

  afterEach(() => {
    fs.rmSync(project, { recursive: true, force: true });
  });

  // webfetch's DEFAULT_CAPS entry is 20,000 chars — stay above it.
  const bigPage = () => `page body\n` + "x".repeat(25_000);
  const bigBash = () => Array.from({ length: 60 }, (_, i) => `noise line ${i}`).join("\n");

  const runWith = async (retention: RetentionConfig, tool: string, output: string, callID: string) => {
    const handler = createToolExecuteAfterHandler({
      state,
      projectPath: project,
      compression: { agent: "general", retention },
    });
    const bag = { title: "", output, metadata: undefined };
    await handler({ tool, sessionID: "s1", callID, args: {} } as never, bag as never);
    return bag;
  };

  it("summarize=expand (default): oversized output capped ONCE at capture — dump + CCR dual channel", async () => {
    const original = bigPage();
    const bag = await runWith({ ...COMPRESSION_DEFAULTS.retention }, "webfetch", original, "wf-1");
    expect(bag.output.length).toBeLessThan(original.length);
    expect(bag.output).toContain("deep_expand(");
    expect(bag.output).toContain(".tool-outputs");
    // The full original sits on disk before the capped bytes replaced it.
    const dumpDir = path.join(project, ".deep-memory", ".tool-outputs");
    const files = fs.readdirSync(dumpDir);
    expect(files).toHaveLength(1);
    expect(fs.readFileSync(path.join(dumpDir, files[0]), "utf8")).toBe(original);
    // And CCR holds it too.
    expect(state.ccrEntries()).toHaveLength(1);
  });

  it("summarize=keep: oversized output lands verbatim, nothing persisted", async () => {
    const original = bigPage();
    const bag = await runWith({ ...COMPRESSION_DEFAULTS.retention, summarize: "keep" }, "webfetch", original, "wf-2");
    expect(bag.output).toBe(original);
    expect(fs.existsSync(path.join(project, ".deep-memory", ".tool-outputs"))).toBe(false);
  });

  it("summarize=delete: capped without recovery (no marker, no dump, no CCR)", async () => {
    const original = bigPage();
    const bag = await runWith({ ...COMPRESSION_DEFAULTS.retention, summarize: "delete" }, "webfetch", original, "wf-3");
    expect(bag.output.length).toBeLessThan(original.length);
    expect(bag.output).not.toContain("deep_expand(");
    expect(bag.output).toContain("original not retained");
    expect(fs.existsSync(path.join(project, ".deep-memory", ".tool-outputs"))).toBe(false);
    expect(state.ccrEntries()).toHaveLength(0);
  });

  it("preserve default keep: oversized edit output stays verbatim", async () => {
    const original = bigPage();
    const bag = await runWith({ ...COMPRESSION_DEFAULTS.retention }, "edit", original, "ed-1");
    expect(bag.output).toBe(original);
    expect(fs.existsSync(path.join(project, ".deep-memory", ".tool-outputs"))).toBe(false);
  });

  it("transient=keep: oversized bash output lands verbatim — no cap, no dump, no CCR", async () => {
    const original = bigBash();
    const bag = await runWith({ ...COMPRESSION_DEFAULTS.retention, transient: "keep" }, "bash", original, "tr-keep");
    expect(bag.output).toBe(original);
    expect(fs.existsSync(path.join(project, ".deep-memory", ".tool-outputs"))).toBe(false);
    expect(state.ccrEntries()).toHaveLength(0);
  });

  it("transient=delete: capped window without recovery (fixed suffix, no marker, no dump, no CCR)", async () => {
    const original = bigBash();
    const bag = await runWith({ ...COMPRESSION_DEFAULTS.retention, transient: "delete" }, "bash", original, "tr-del");
    expect(bag.output.length).toBeLessThan(original.length);
    expect(bag.output).toContain("original not retained");
    expect(bag.output).not.toContain("deep_expand(");
    expect(fs.existsSync(path.join(project, ".deep-memory", ".tool-outputs"))).toBe(false);
    expect(state.ccrEntries()).toHaveLength(0);
  });

  it("summarize cap is code-point safe: never splits a surrogate pair (webfetch path)", async () => {
    // The 20000-char webfetch cap's UTF-16 head cut at 9000 falls inside the
    // emoji pair for a naive slice: 8999 'a' + 😀 (2 units) + 25000 'b'.
    const original = "a".repeat(8999) + "😀" + "b".repeat(25_000);
    const direct = capToolOutput(original, "webfetch");
    expect(direct.capped).toBe(true);
    // The cap ACTUALLY truncated (zero-truncation with capped:true was the
    // metric-mismatch bug).
    expect(direct.output.length).toBeLessThan(original.length);
    expect(Buffer.from(direct.output, "utf8").toString("utf8")).toBe(direct.output);
    expect(direct.output).toContain("😀");
    // Through the handler (webfetch → summarize row, expand default).
    const bag = await runWith({ ...COMPRESSION_DEFAULTS.retention }, "webfetch", original, "wf-surrogate");
    expect(bag.output).not.toBe(original);
    expect(bag.output.length).toBeLessThan(original.length);
    expect(Buffer.from(bag.output, "utf8").toString("utf8")).toBe(bag.output);
    expect(bag.output).toContain("deep_expand(");
  });

  it("astral-dense webfetch output within the CODE-POINT cap stays uncapped (no marker, no dump, no growth)", async () => {
    // 15,000 😀 = 30,000 UTF-16 units > 20,000 webfetch cap, but only 15,000
    // code points ≤ 20,000. The old UTF-16 pre-check said capped:true while
    // truncateMiddle returned it unchanged; the handler then appended the
    // pointer + deep_expand marker and wrote a dump — the output GREW from
    // 60,000 to 60,229 and a dump appeared for uncapped bytes.
    const original = "😀".repeat(15_000);
    expect(original.length).toBeGreaterThan(20_000);
    const direct = capToolOutput(original, "webfetch");
    expect(direct.capped).toBe(false);
    expect(direct.output).toBe(original);
    const bag = await runWith({ ...COMPRESSION_DEFAULTS.retention }, "webfetch", original, "wf-astral-dense");
    expect(bag.output).toBe(original); // byte-identical, NOT grown
    expect(fs.existsSync(path.join(project, ".deep-memory", ".tool-outputs"))).toBe(false);
    expect(state.ccrEntries()).toHaveLength(0);
  });

  it("astral-dense read and bash outputs within the code-point cap are not capped by the handler", async () => {
    // read 30,000 𝕏: UTF-16 60,000 > read cap 50,000, code points 30,000 ≤ cap.
    const readOriginal = "𝕏".repeat(30_000);
    expect(readOriginal.length).toBeGreaterThan(50_000);
    const readBag = await runWith({ ...COMPRESSION_DEFAULTS.retention }, "read", readOriginal, "rd-astral-dense");
    expect(readBag.output).toBe(readOriginal);
    // bash 2,500 𝕏: UTF-16 5,000 > TRANSIENT_CHAR_CAP 4,000, cp 2,500 ≤ cap.
    const bashOriginal = "𝕏".repeat(2500);
    expect(bashOriginal.length).toBeGreaterThan(TRANSIENT_CHAR_CAP);
    const bashBag = await runWith({ ...COMPRESSION_DEFAULTS.retention }, "bash", bashOriginal, "bash-astral-dense");
    expect(bashBag.output).toBe(bashOriginal);
    expect(fs.existsSync(path.join(project, ".deep-memory", ".tool-outputs"))).toBe(false);
    expect(state.ccrEntries()).toHaveLength(0);
  });

  it("below the capture cap: summarize output untouched", async () => {
    const small = "small page body";
    const bag = await runWith({ ...COMPRESSION_DEFAULTS.retention }, "webfetch", small, "wf-4");
    expect(bag.output).toBe(small);
    expect(fs.existsSync(path.join(project, ".deep-memory", ".tool-outputs"))).toBe(false);
  });

  it("fallback: transient .tool-outputs write failure degrades to CCR-only cap (marker present, no pointer)", async () => {
    // Blocking the dump directory with a regular file makes mkdir/write fail.
    fs.mkdirSync(path.join(project, ".deep-memory"), { recursive: true });
    fs.writeFileSync(path.join(project, ".deep-memory", ".tool-outputs"), "not a directory", "utf8");

    const original = bigBash();
    const bag = await runWith({ ...COMPRESSION_DEFAULTS.retention }, "bash", original, "tr-dump-fail");
    expect(bag.output).not.toBe(original);
    expect(bag.output).toContain("deep_expand(");
    expect(bag.output).not.toContain(".tool-outputs");
    // CCR still holds the full original, reachable by the marker hash.
    const hash = bag.output.match(/deep_expand\("([0-9a-f]{24})"\)/)?.[1];
    expect(hash).toBeDefined();
    if (!hash) throw new Error("missing deep_expand marker");
    expect(state.ccrGet(hash)?.original).toBe(original);
  });

  it("fallback: summarize stageOriginalOutput failure degrades to CCR-only cap (marker present, no pointer)", async () => {
    fs.mkdirSync(path.join(project, ".deep-memory"), { recursive: true });
    fs.writeFileSync(path.join(project, ".deep-memory", ".tool-outputs"), "not a directory", "utf8");

    const original = bigPage();
    const bag = await runWith({ ...COMPRESSION_DEFAULTS.retention }, "webfetch", original, "wf-dump-fail");
    expect(bag.output).not.toBe(original);
    expect(bag.output).toContain("deep_expand(");
    expect(bag.output).not.toContain(".tool-outputs");
    const hash = bag.output.match(/deep_expand\("([0-9a-f]{24})"\)/)?.[1];
    expect(hash).toBeDefined();
    if (!hash) throw new Error("missing deep_expand marker");
    expect(state.ccrGet(hash)?.original).toBe(original);
  });

  it("cap failure is non-fatal: a thrown ccrStore error is caught, logged, and leaves the output verbatim", async () => {
    // ccrStore() calls state.ccStore() — throwing there makes both the try and
    // its CCR-only fallback fail, so the exception reaches the handler's catch.
    vi.spyOn(state, "ccStore").mockImplementation(() => {
      throw new Error("ccr boom");
    });
    const logger = {
      debug: vi.fn(),
      warn: vi.fn(),
      info: vi.fn(),
      error: vi.fn(),
      trace: vi.fn(),
      for: vi.fn().mockReturnThis(),
      traceDir: vi.fn().mockReturnValue(null),
    };
    const handler = createToolExecuteAfterHandler({
      state,
      projectPath: project,
      logger: logger as never,
      compression: { agent: "general", retention: { ...COMPRESSION_DEFAULTS.retention } },
    });
    const original = bigPage();
    const bag = { title: "", output: original, metadata: undefined };
    await expect(
      handler({ tool: "webfetch", sessionID: "s1", callID: "wf-boom", args: {} } as never, bag as never),
    ).resolves.toBeUndefined();
    expect(bag.output).toBe(original);
    expect(logger.debug).toHaveBeenCalledWith(
      "tool.execute.after: cap failed (non-fatal)",
      { tool: "webfetch", error: "ccr boom" },
    );
  });
});
