/**
 * Checkpoint disk cap + rotation (0.17, H8-B batch 1 item ②).
 *
 * The raw dump previously had no size limit and no retention — three distinct
 * dumps on one machine summed ≈292MB. These tests pin: per-file 20MB cap with
 * newest-messages-first truncation that keeps the dump valid JSON, UTF-8-safe
 * clipping for a single oversized message, rotation keeping the newest 3
 * dumps, and the 已截断 line recorded in checkpoint.md with the dump pointer.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  capRawDump,
  rotateRawDumps,
  pruneRawDumps,
  renderTruncationLine,
  CHECKPOINT_RAW_CAP_BYTES,
  CHECKPOINT_KEEP,
} from "../../src/extract/checkpoint-store.js";
import { captureMessages } from "../../src/extract/capture.js";
import { renderCheckpoint, writeCheckpoint } from "../../src/extract/checkpoint-writer.js";
import { extractHeuristics } from "../../src/extract/heuristics.js";
import { estimateTokensSum } from "../../src/shared/tokens.js";
import { mockHostClient } from "../helpers/mock-host.js";

function tmpProject(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "dm-ckpt-store-"));
}

function makeDump(messageCount: number, fillerKB: number): {
  capturedAt: string;
  sessionID: string;
  messageCount: number;
  messages: unknown[];
} {
  const filler = "x".repeat(fillerKB * 1024);
  return {
    capturedAt: "2026-12-22T00:00:00.000Z",
    sessionID: "ses-cap",
    messageCount,
    messages: Array.from({ length: messageCount }, (_, i) => ({
      info: { id: `m${i}`, role: i % 2 === 0 ? "user" : "assistant" },
      parts: [{ type: "text", text: `msg ${i} ${filler}` }],
    })),
  };
}

describe("capRawDump (per-file 20MB cap)", () => {
  it("passes small dumps through untouched", () => {
    const dump = makeDump(4, 1);
    const r = capRawDump(dump);
    expect(r.truncated).toBe(false);
    expect(JSON.parse(r.payload).messages).toHaveLength(4);
    expect(Buffer.byteLength(r.payload)).toBeLessThan(CHECKPOINT_RAW_CAP_BYTES);
  });

  it("truncates over-cap dumps keeping the NEWEST messages, JSON stays valid", () => {
    // 30 messages x ~780KB ≈ 23MB > 20MB cap.
    const dump = makeDump(30, 780);
    const r = capRawDump(dump);
    expect(r.truncated).toBe(true);
    expect(r.truncation).toBeDefined();
    expect(r.truncation!.originalBytes).toBeGreaterThan(CHECKPOINT_RAW_CAP_BYTES);
    // On disk: under the cap.
    expect(Buffer.byteLength(r.payload)).toBeLessThanOrEqual(CHECKPOINT_RAW_CAP_BYTES);
    // Valid JSON with the truncation record.
    const parsed = JSON.parse(r.payload) as {
      messages: Array<{ info: { id: string } }>;
      truncation: { keptMessages: number; totalMessages: number; truncated: boolean };
    };
    expect(parsed.truncation.truncated).toBe(true);
    expect(parsed.truncation.totalMessages).toBe(30);
    expect(parsed.truncation.keptMessages).toBe(parsed.messages.length);
    expect(parsed.messages.length).toBeGreaterThan(0);
    expect(parsed.messages.length).toBeLessThan(30);
    // Newest-first: the kept messages are the tail of the original.
    expect(parsed.messages[parsed.messages.length - 1].info.id).toBe("m29");
    expect(parsed.messages[0].info.id).toBe(`m${30 - parsed.messages.length}`);
  }, 30_000);

  it("clips a single oversized message UTF-8-safely instead of dropping everything", () => {
    // One message whose single text field alone blows the budget, with CJK +
    // astral content to exercise the surrogate-safe clip path.
    const giant = "中文" + "𠀀" + "y".repeat(CHECKPOINT_RAW_CAP_BYTES + 1024);
    const dump = makeDump(1, 0);
    dump.messages = [{ info: { id: "m0", role: "user" }, parts: [{ type: "text", text: giant }] }];
    const r = capRawDump(dump);
    expect(r.truncated).toBe(true);
    expect(Buffer.byteLength(r.payload)).toBeLessThanOrEqual(CHECKPOINT_RAW_CAP_BYTES);
    const parsed = JSON.parse(r.payload) as { messages: Array<{ parts: Array<{ text: string }> }> };
    expect(parsed.messages).toHaveLength(1);
    const kept = parsed.messages[0].parts[0].text;
    // Lossless UTF-8 round-trip → no split surrogate pair.
    expect(Buffer.from(kept, "utf8").toString("utf8")).toBe(kept);
    expect(kept.length).toBeLessThan(giant.length);
    expect(kept).toContain("characters omitted");
  }, 30_000);

  it("degenerate budget (skeleton alone over cap) yields messages-free valid JSON", () => {
    // Force a pathological cap far below the skeleton size.
    const dump = makeDump(2, 1);
    const r = capRawDump(dump, 64);
    expect(r.truncated).toBe(true);
    const parsed = JSON.parse(r.payload) as { messages: unknown[]; truncation: { keptMessages: number } };
    expect(parsed.messages).toHaveLength(0);
    expect(parsed.truncation.keptMessages).toBe(0);
  });

  it("degenerate cap honors the cap when the COMPACT skeleton fits, and reports true size when it cannot", () => {
    const dump = makeDump(3, 2);
    // Cap between the pretty-skeleton size (~298B) and the compact one (~238B):
    // the messageBudget<=0 path used to return the PRETTY skeleton unchecked —
    // e.g. 294 bytes against a declared capBytes of 64 (reviewer gap). It must
    // fall back to compact serialization and actually fit.
    const fits = capRawDump(dump, 280);
    expect(fits.truncated).toBe(true);
    expect(Buffer.byteLength(fits.payload)).toBeLessThanOrEqual(280);
    const parsedFits = JSON.parse(fits.payload) as { messages: unknown[] };
    expect(parsedFits.messages).toHaveLength(0);
    expect(fits.truncation?.keptBytes).toBe(Buffer.byteLength(fits.payload));

    // Cap below the irreducible skeleton floor (compact 238B): no shape-valid
    // dump fits; the payload stays valid JSON with messages:[] (memory_expand
    // reads only that) and keptBytes reports the TRUE size, never a fake fit.
    const floor = capRawDump(dump, 64);
    const parsedFloor = JSON.parse(floor.payload) as { messages: unknown[] };
    expect(parsedFloor.messages).toHaveLength(0);
    expect(floor.truncation?.keptBytes).toBe(Buffer.byteLength(floor.payload));
    expect(floor.truncation?.keptBytes).toBeGreaterThan(64); // honest, not "fit"
  });

  it("the single-message clip NEVER mutates the caller's message list (帽限磁盘备份)", () => {
    // Regression for the reviewer-blocking aliasing bug: dump.messages aliases
    // the caller's in-memory list (capture.ts passes result.data through), and
    // extractHeuristics reads that same list — the clip used to rewrite it in
    // place, letting the disk cap shape compression behavior.
    const giant = "中文" + "𠀀" + "y".repeat(CHECKPOINT_RAW_CAP_BYTES + 1024);
    const dump = makeDump(2, 0);
    dump.messages = [
      { info: { id: "m0", role: "user" }, parts: [{ type: "text", text: "短消息完整保留" }] },
      { info: { id: "m1", role: "assistant" }, parts: [{ type: "text", text: giant }] },
    ];
    const snapshot = JSON.parse(JSON.stringify(dump.messages));

    const r = capRawDump(dump);

    // Caller's list is byte-identical: m1 keeps its full 20MB+ text.
    expect(JSON.stringify(dump.messages)).toBe(JSON.stringify(snapshot));
    expect((dump.messages[1] as { parts: Array<{ text: string }> }).parts[0].text).toBe(giant);
    expect(dump.messages).toHaveLength(2);

    // While the returned dump payload holds the clipped COPY.
    const parsed = JSON.parse(r.payload) as { messages: Array<{ parts: Array<{ text: string }> }> };
    const keptText = parsed.messages[parsed.messages.length - 1].parts[0].text;
    expect(keptText.length).toBeLessThan(giant.length);
    expect(keptText).toContain("characters omitted");
  }, 30_000);

  it("clips strings INSIDE arrays (state.input.files:[giant]) instead of dropping the newest message", () => {
    // The old collectStrings skipped strings that are array elements entirely,
    // so a 21MB input.files:[giant] left no clippable string → keptMessages 0.
    const giant = "x".repeat(60_000);
    const dump = {
      capturedAt: "2026-12-22T00:00:00.000Z",
      sessionID: "ses-arr",
      messageCount: 1,
      messages: [
        {
          info: { id: "msg-arr", role: "assistant" },
          parts: [
            {
              type: "tool",
              tool: "bash",
              callID: "c-1",
              state: { status: "completed", output: "ok", input: { files: [giant] } },
            },
          ],
        },
      ],
    };
    const cap = 8 * 1024;
    const r = capRawDump(dump, cap);
    expect(r.truncated).toBe(true);
    const parsed = JSON.parse(r.payload) as {
      messages: Array<{ info: { id: string }; parts: Array<{ state: { input: { files: string[] } } }> }>;
      truncation: { keptMessages: number };
    };
    expect(parsed.truncation.keptMessages).toBe(1);
    expect(parsed.messages[0].info.id).toBe("msg-arr");
    expect(parsed.messages[0].parts[0].state.input.files[0].length).toBeLessThan(giant.length);
    expect(Buffer.byteLength(r.payload)).toBeLessThanOrEqual(cap);
  });

  it("never clips structural/identity fields (info.id, role, part.type/tool, state.status) under a tight cap", () => {
    const dump = {
      capturedAt: "2026-12-22T00:00:00.000Z",
      sessionID: "ses-struct",
      messageCount: 1,
      messages: [
        {
          info: { id: "msg-1", role: "assistant" },
          parts: [
            {
              type: "tool",
              tool: "shell",
              callID: "c-9",
              state: { status: "completed", output: "ok", input: { command: "ls", files: ["x".repeat(2000)] } },
            },
          ],
        },
      ],
    };
    for (const cap of [700, 1000, 1500]) {
      const r = capRawDump(dump, cap);
      const parsed = JSON.parse(r.payload) as {
        messages: Array<{
          info: { id: string; role: string };
          parts: Array<{ type: string; tool?: string; state?: { status?: string } }>;
        }>;
        truncation: { keptMessages: number };
      };
      expect(parsed.truncation.keptMessages).toBe(parsed.messages.length);
      for (const m of parsed.messages) {
        expect(m.info.id).toBe("msg-1");
        expect(m.info.role).toBe("assistant");
        expect(m.parts[0].type).toBe("tool");
        expect(m.parts[0].tool).toBe("shell");
        expect(m.parts[0].state?.status).toBe("completed");
      }
      if (cap === 1500) expect(parsed.messages.length).toBe(1);
    }

    // Tool-only fixture at the cap where the pre-whitelist code KEPT the
    // message but clipped id→"ms", role→"assi", status→"comp".
    const toolOnly = {
      capturedAt: "2026-12-22T00:00:00.000Z",
      sessionID: "ses-struct",
      messageCount: 1,
      messages: [
        {
          info: { id: "msg-1", role: "assistant" },
          parts: [{ type: "tool", tool: "shell", callID: "c-9", state: { status: "completed", output: "x".repeat(2000) } }],
        },
      ],
    };
    for (const cap of [625, 700]) {
      const r = capRawDump(toolOnly, cap);
      const parsed = JSON.parse(r.payload) as {
        messages: Array<{
          info: { id: string; role: string };
          parts: Array<{ type: string; tool?: string; state?: { status?: string } }>;
        }>;
      };
      for (const m of parsed.messages) {
        expect(m.info.id).toBe("msg-1");
        expect(m.info.role).toBe("assistant");
        expect(m.parts[0].type).toBe("tool");
        expect(m.parts[0].tool).toBe("shell");
        expect(m.parts[0].state?.status).toBe("completed");
      }
    }
  });
});

describe("cap precision (⑤ post-serialization byteLength re-check)", () => {
  /**
   * Structure-heavy dump: many messages × many parts, so the pretty-printed
   * serialization is line-dense. Embedded in the messages array every line
   * gains the array indent (4 bytes), and messages are joined by `,\n`
   * (2 bytes) — together far more than the estimator's per-message slack, so
   * the pre-check ("does this message fit?") alone cannot bound the payload.
   */
  function heavyDump(messageCount: number, partsPerMessage: number): {
    capturedAt: string;
    sessionID: string;
    messageCount: number;
    messages: unknown[];
  } {
    return {
      capturedAt: "2026-12-22T00:00:00.000Z",
      sessionID: "ses-heavy",
      messageCount,
      messages: Array.from({ length: messageCount }, (_, i) => ({
        info: { id: `m${i}`, role: i % 2 === 0 ? "user" : "assistant" },
        parts: Array.from({ length: partsPerMessage }, (_, j) => ({
          type: "text",
          text: `msg ${i} part ${j} ${"x".repeat(200)}`,
        })),
      })),
    };
  }

  it("structure-heavy multi-part dumps stay under the cap (estimator undershoots, re-check sheds the oldest)", () => {
    const cap = 256 * 1024;
    const dump = heavyDump(40, 30);
    const r = capRawDump(dump, cap);
    expect(r.truncated).toBe(true);
    // The actual written bytes — not the estimate — are what is bounded.
    expect(Buffer.byteLength(r.payload)).toBeLessThanOrEqual(cap);
    const parsed = JSON.parse(r.payload) as {
      messages: Array<{ info: { id: string } }>;
      truncation: { keptMessages: number; totalMessages: number; truncated: boolean };
    };
    expect(parsed.truncation.truncated).toBe(true);
    expect(parsed.truncation.totalMessages).toBe(40);
    expect(parsed.truncation.keptMessages).toBe(parsed.messages.length);
    expect(parsed.messages.length).toBeGreaterThan(0);
    expect(parsed.messages.length).toBeLessThan(40);
    // Newest-first kept, valid JSON throughout.
    expect(parsed.messages[parsed.messages.length - 1].info.id).toBe("m39");
    expect(parsed.messages[0].info.id).toBe(`m${40 - parsed.messages.length}`);
  });

  it("single-message bottom fallback: the newest message is clipped (not dropped) and the payload fits", () => {
    // One message whose single dominant string alone blows the budget plus
    // several small parts (line-heavy shape) — the estimate keeps 0 messages,
    // the clip fallback engages on the newest message, and the embed indent
    // overhead still cannot push the payload past the cap.
    const dump = heavyDump(1, 5);
    (dump.messages[0] as { parts: Array<{ text: string }> }).parts[0].text =
      "dominant " + "y".repeat(9000);
    const cap = 8 * 1024;
    const r = capRawDump(dump, cap);
    expect(r.truncated).toBe(true);
    expect(Buffer.byteLength(r.payload)).toBeLessThanOrEqual(cap);
    const parsed = JSON.parse(r.payload) as {
      messages: Array<{ parts: Array<{ text: string }> }>;
      truncation: { keptMessages: number };
    };
    expect(parsed.messages).toHaveLength(1);
    expect(parsed.truncation.keptMessages).toBe(1);
    const kept = parsed.messages[0].parts.map((p) => p.text).join("\n");
    expect(kept).toContain("characters omitted"); // surrogate-safe clip fired
  });

  it("single message with MULTIPLE dominant strings is clipped (never dropped) — 4×512KB at a 1.5MB cap", () => {
    // The old clipMessageToBudget returned undefined as soon as otherBytes >
    // budget - 64: 4 × 512KB strings at a 1.5MB cap meant the OTHER three
    // strings alone exceeded the budget, so the newest message was dropped
    // (keptMessages: 0) instead of clipping the strings one after another.
    const dump = {
      capturedAt: "2026-12-22T00:00:00.000Z",
      sessionID: "ses-multi-dominant",
      messageCount: 1,
      messages: [{
        info: { id: "m0", role: "user" },
        parts: [0, 1, 2, 3].map((i) => ({ type: "text", text: `s${i}` + "x".repeat(512 * 1024) })),
      }],
    };
    const cap = 1536 * 1024;
    const r = capRawDump(dump, cap);
    expect(r.truncated).toBe(true);
    expect(Buffer.byteLength(r.payload)).toBeLessThanOrEqual(cap);
    const parsed = JSON.parse(r.payload) as {
      messages: Array<{ parts: Array<{ text: string }> }>;
      truncation: { keptMessages: number };
    };
    expect(parsed.truncation.keptMessages).toBe(1);
    expect(parsed.messages).toHaveLength(1);
    const joined = parsed.messages[0].parts.map((p) => p.text).join("\n");
    expect(joined).toContain("characters omitted");
  }, 30_000);

  it("line-heavy single-message bottom fallback: embed indent overhead triggers the shrink re-clip (message kept)", () => {
    // 9,000-char dominant string + 105 tiny parts. The first clip fits the
    // STANDALONE budget, but the embedded pretty payload overshoots the cap
    // (array-indent overhead), so the bottom fallback re-clips with a smaller
    // budget. The old 0.75× shrink hit `allowance <= 0 → undefined` (the 105
    // parts' own bytes exceeded the shrunken budget) and dropped the message
    // to a 294B skeleton although a clipped payload fits (< 8KB).
    const dump = {
      capturedAt: "2026-12-22T00:00:00.000Z",
      sessionID: "ses-heavy",
      messageCount: 1,
      messages: [{
        info: { id: "m0", role: "user" },
        parts: [
          { type: "text", text: "dominant " + "y".repeat(9000) },
          ...Array.from({ length: 105 }, (_, j) => ({ type: "text", text: `part ${j}` })),
        ],
      }],
    };
    const cap = 8 * 1024;
    const r = capRawDump(dump, cap);
    expect(r.truncated).toBe(true);
    expect(Buffer.byteLength(r.payload)).toBeLessThanOrEqual(cap);
    const parsed = JSON.parse(r.payload) as {
      messages: Array<{ parts: Array<{ text: string }> }>;
      truncation: { keptMessages: number };
    };
    expect(parsed.truncation.keptMessages).toBe(1);
    expect(parsed.messages).toHaveLength(1);
    expect(parsed.messages[0].parts).toHaveLength(106);
  });

  it("a huge single cap still truncates nothing (re-check is a no-op under cap)", () => {
    const dump = heavyDump(4, 5);
    const r = capRawDump(dump, 4 * 1024 * 1024);
    expect(r.truncated).toBe(false);
    expect(JSON.parse(r.payload).messages).toHaveLength(4);
  });
});

describe("cap boundary regressions: shrinking selection + bottom-fallback budget search", () => {
  it("does not drop a message when the byte-longest string is a 1-cp emoji but shorter strings can shrink", () => {
    // "😀" is 4 UTF-8 bytes but 1 code point; the 150 "abc" strings (3 bytes /
    // 3 cp each) are shrinkable. The old cpLen<=1 check on the byte-longest
    // string returned undefined and dropped the whole message (keptMessages 0)
    // even though clipping the short strings fits the cap.
    const dump = {
      capturedAt: "2026-12-22T00:00:00.000Z",
      sessionID: "ses-emoji",
      messageCount: 1,
      messages: [{
        info: { id: "msg-1", role: "assistant" },
        parts: [
          { type: "text", text: "😀" },
          ...Array.from({ length: 150 }, () => ({ type: "text", text: "abc" })),
        ],
      }],
    };
    const cap = 10_900;
    expect(Buffer.byteLength(JSON.stringify(dump, null, 2), "utf8")).toBeGreaterThan(cap);
    const r = capRawDump(dump, cap);
    expect(r.truncated).toBe(true);
    expect(r.truncation?.keptMessages).toBe(1);
    expect(Buffer.byteLength(r.payload, "utf8")).toBeLessThanOrEqual(cap);
    const parsed = JSON.parse(r.payload) as { messages: Array<{ parts: Array<{ text: string }> }> };
    expect(parsed.messages).toHaveLength(1);
    expect(parsed.messages[0].parts).toHaveLength(151);
    expect(parsed.messages[0].parts[0].text).toBe("😀"); // scalar preserved, not dropped
  });

  it("bottom fallback binary-search finds a feasible budget below messageBudget instead of dropping the newest message", () => {
    // The structural floor here is ~4.4KB; a fixed 0.75× first step from
    // messageBudget (~5.7KB) lands below the floor, clip returns undefined and
    // the old ladder aborted. The binary retry finds a budget whose embedded
    // payload fits cap 6,100 without dropping the message to the skeleton.
    const dump = {
      capturedAt: "2026-12-22T00:00:00.000Z",
      sessionID: "ses-floor",
      messageCount: 1,
      messages: [{
        info: { id: "msg-1", role: "assistant" },
        parts: [
          { type: "text", text: "x".repeat(20_000) },
          ...Array.from({ length: 80 }, (_, i) => ({ type: "text", text: `p${i}` })),
        ],
      }],
    };
    for (const cap of [6_200, 6_100]) {
      const r = capRawDump(dump, cap);
      expect(r.truncated).toBe(true);
      expect(r.truncation?.keptMessages).toBe(1);
      expect(Buffer.byteLength(r.payload, "utf8")).toBeLessThanOrEqual(cap);
      const parsed = JSON.parse(r.payload) as { messages: Array<{ parts: Array<{ text: string }> }> };
      expect(parsed.messages).toHaveLength(1);
      expect(parsed.messages[0].parts).toHaveLength(81);
    }
  });
});

describe("rotation (keep the newest 3 dumps)", () => {
  let project: string;

  beforeEach(() => {
    project = tmpProject();
  });

  afterEach(() => {
    fs.rmSync(project, { recursive: true, force: true });
  });

  const currentPath = (p: string) => path.join(p, ".deep-memory", "checkpoint.raw.json");
  const archiveDir = (p: string) => path.join(p, ".deep-memory", "checkpoints");

  function writeCurrent(p: string, body: string): void {
    fs.mkdirSync(path.dirname(currentPath(p)), { recursive: true });
    fs.writeFileSync(currentPath(p), body, "utf8");
    // Distinct mtimes make the ordering deterministic.
    const t = Date.parse("2026-12-01T00:00:00Z") + fs.statSync(currentPath(p)).size * 1000;
    fs.utimesSync(currentPath(p), new Date(t), new Date(t));
  }

  it("moves the current dump into the archive on rotation", async () => {
    writeCurrent(project, "old dump");
    const result = await rotateRawDumps(project);
    expect(result.archived).toBeDefined();
    expect(fs.existsSync(currentPath(project))).toBe(false);
    expect(fs.readdirSync(archiveDir(project))).toHaveLength(1);
    expect(result.pruned).toHaveLength(0);
  });

  it("keeps at most 3 dumps on disk (current + newest archives)", async () => {
    // 4 writes → 4 total dumps; the oldest archive must be pruned.
    for (let round = 0; round < 4; round++) {
      const rotation = await rotateRawDumps(project);
      writeCurrent(project, `dump round ${round}`);
      void rotation;
    }
    const archives = fs.readdirSync(archiveDir(project));
    const total = archives.length + (fs.existsSync(currentPath(project)) ? 1 : 0);
    expect(total).toBeLessThanOrEqual(CHECKPOINT_KEEP);
    // Newest content survives: the current file is the last write...
    expect(fs.readFileSync(currentPath(project), "utf8")).toBe("dump round 3");
    // ...and the pruned one was the OLDEST archive (round 0).
    const archivedBodies = archives.map((name) => fs.readFileSync(path.join(archiveDir(project), name), "utf8"));
    expect(archivedBodies).not.toContain("dump round 0");
    expect(archivedBodies).toContain("dump round 1");
  });

  it("pruneRawDumps is a no-op under the retention limit", async () => {
    writeCurrent(project, "only");
    const pruned = await pruneRawDumps(project);
    expect(pruned).toHaveLength(0);
    expect(fs.existsSync(currentPath(project))).toBe(true);
  });

  it("pruneRawDumps swallows an unlink failure on the oldest entry and still prunes the next oldest", async () => {
    const dir = archiveDir(project);
    fs.mkdirSync(dir, { recursive: true });
    // Oldest "archive" is a DIRECTORY named *.raw.json → unlink throws
    // (EISDIR/EPERM), the catch must keep the loop going.
    const oldestUnremovable = path.join(dir, "checkpoint-2026-12-01T00-00-00-000Z-0000.raw.json");
    fs.mkdirSync(oldestUnremovable);
    fs.utimesSync(oldestUnremovable, new Date(1_000), new Date(1_000));

    const middle = path.join(dir, "checkpoint-2026-12-02T00-00-00-000Z-0000.raw.json");
    const newest = path.join(dir, "checkpoint-2026-12-03T00-00-00-000Z-0000.raw.json");
    for (const [p, body, t] of [[middle, "mid", 2_000], [newest, "new", 3_000]] as const) {
      fs.writeFileSync(p, body, "utf8");
      fs.utimesSync(p, new Date(t), new Date(t));
    }

    // keep=1 with no current dump → excess 2: oldest unlink fails, middle pruned.
    const pruned = await pruneRawDumps(project, 1);
    expect(pruned).toEqual([middle]);
    expect(fs.existsSync(middle)).toBe(false);
    expect(fs.existsSync(newest)).toBe(true);
    expect(fs.existsSync(oldestUnremovable)).toBe(true);
  });
});

describe("truncation reaches checkpoint.md (已截断 line + dump pointer)", () => {
  let project: string;

  beforeEach(() => {
    project = tmpProject();
  });

  afterEach(() => {
    fs.rmSync(project, { recursive: true, force: true });
  });

  it("end-to-end: an over-cap capture truncates the dump, heuristics still run on FULL data, checkpoint.md records the truncation", async () => {
    // 30 messages x ~780KB: over 20MB on disk.
    const filler = "x".repeat(780 * 1024);
    const messages = Array.from({ length: 30 }, (_, i) => ({
      info: { id: `m${i}`, role: i % 2 === 0 ? "user" : "assistant", sessionID: "ses-cap" },
      parts: [{ type: "text", text: i === 4 ? "Build the parser with a streaming interface" : `msg ${i} ${filler}` }],
    })) as never;
    const client = mockHostClient({ messages }) as never;

    const capture = await captureMessages({ client, sessionID: "ses-cap", projectPath: project });

    // Disk dump: capped, valid JSON.
    const rawPath = path.join(project, ".deep-memory", "checkpoint.raw.json");
    expect(capture.truncation).toBeDefined();
    expect(fs.statSync(rawPath).size).toBeLessThanOrEqual(CHECKPOINT_RAW_CAP_BYTES);
    const onDisk = JSON.parse(fs.readFileSync(rawPath, "utf8")) as { truncation: { truncated: boolean } };
    expect(onDisk.truncation.truncated).toBe(true);

    // Heuristics run on the FULL in-memory list (帽限磁盘备份，不限压缩行为):
    // the intent planted in message 4 — long truncated away on disk — is found.
    const result = extractHeuristics(capture.messages as never);
    expect(result.userIntents.some((line) => line.includes("streaming interface"))).toBe(true);

    // checkpoint.md records the truncation with the dump pointer.
    const markdown = renderCheckpoint({
      sessionID: "ses-cap",
      tokenEstimate: estimateTokensSum(result.userIntents),
      result,
      rawDumpTruncationLine: renderTruncationLine(capture.truncation!, capture.rawFilePath),
    });
    await writeCheckpoint({ projectPath: project, sessionID: "ses-cap", content: markdown });
    const checkpoint = fs.readFileSync(path.join(project, ".deep-memory", "checkpoint.md"), "utf8");
    expect(checkpoint).toContain("已截断");
    expect(checkpoint).toContain("checkpoint.raw.json");
    expect(checkpoint).toContain(`kept ${capture.truncation!.keptMessages}/${capture.truncation!.totalMessages} messages`);
  }, 30_000);

  it("a within-cap capture records no truncation line", async () => {
    const messages = [
      { info: { id: "m1", role: "user", sessionID: "s1" }, parts: [{ type: "text", text: "hello there" }] },
    ] as never;
    const client = mockHostClient({ messages }) as never;
    const capture = await captureMessages({ client, sessionID: "s1", projectPath: project });
    expect(capture.truncation).toBeUndefined();
    const markdown = renderCheckpoint({
      sessionID: "s1",
      tokenEstimate: 1,
      result: extractHeuristics(capture.messages as never),
    });
    expect(markdown).not.toContain("已截断");
    expect(markdown).not.toContain("## Raw Dump");
  });

  it("an over-cap single-message capture leaves capture.messages untouched (reviewer aliasing regression)", async () => {
    // mockHostClient resolves { data: messages } with the SAME array reference,
    // so this reproduces the exact aliasing chain the reviewer probed:
    // dump.messages === result.data === the caller's array.
    const giant = "中文" + "𠀀" + "y".repeat(CHECKPOINT_RAW_CAP_BYTES + 1024);
    const messages = [
      { info: { id: "m1", role: "user", sessionID: "s1" }, parts: [{ type: "text", text: giant }] },
    ];
    const client = mockHostClient({ messages: messages as never }) as never;
    const capture = await captureMessages({ client, sessionID: "s1", projectPath: project });

    expect(capture.truncation).toBeDefined();
    expect(capture.truncation!.keptMessages).toBe(1);

    // In-memory list untouched: the full text survives for extractHeuristics.
    const inMemory = (capture.messages![0].parts as Array<{ text: string }>)[0].text;
    expect(inMemory).toBe(giant);

    // The disk dump holds the clipped copy, valid JSON, under the cap.
    const rawPath = path.join(project, ".deep-memory", "checkpoint.raw.json");
    expect(fs.statSync(rawPath).size).toBeLessThanOrEqual(CHECKPOINT_RAW_CAP_BYTES);
    const onDisk = JSON.parse(fs.readFileSync(rawPath, "utf8")) as {
      messages: Array<{ parts: Array<{ text: string }> }>;
    };
    const kept = onDisk.messages[0].parts[0].text;
    expect(kept.length).toBeLessThan(giant.length);
    expect(Buffer.from(kept, "utf8").toString("utf8")).toBe(kept);
  }, 30_000);

  it("captureMessages rotates the previous raw dump into checkpoints/ on the second capture (archived branch)", async () => {
    const messages = [
      { info: { id: "m1", role: "user", sessionID: "s-rot" }, parts: [{ type: "text", text: "hello" }] },
    ];
    const client = mockHostClient({ messages: messages as never }) as never;
    const logger = { debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() };

    const first = await captureMessages({ client, sessionID: "s-rot", projectPath: project, logger: logger as never });
    expect(first.messageCount).toBe(1);
    expect(fs.existsSync(path.join(project, ".deep-memory", "checkpoint.raw.json"))).toBe(true);

    const second = await captureMessages({ client, sessionID: "s-rot", projectPath: project, logger: logger as never });
    expect(second.messageCount).toBe(1);
    const archiveDir = path.join(project, ".deep-memory", "checkpoints");
    const archives = fs.readdirSync(archiveDir).filter((f) => f.endsWith(".raw.json"));
    expect(archives.length).toBeGreaterThanOrEqual(1);
    expect(logger.debug).toHaveBeenCalledWith(
      "captureMessages: archived previous raw dump",
      expect.objectContaining({ archive: expect.any(String) }),
    );
    expect(fs.existsSync(path.join(project, ".deep-memory", "checkpoint.raw.json"))).toBe(true);
  });

  it("captureMessages degrades when rotation fails (rotation-failed warn branch, capture still writes)", async () => {
    const deepDir = path.join(project, ".deep-memory");
    fs.mkdirSync(deepDir, { recursive: true });
    // Seed a previous current dump so rotateRawDumps attempts to archive it,
    // then make the archive dir path a FILE so its mkdir throws.
    fs.writeFileSync(path.join(deepDir, "checkpoint.raw.json"), "{}", "utf8");
    fs.writeFileSync(path.join(deepDir, "checkpoints"), "not a directory", "utf8");

    const messages = [
      { info: { id: "m1", role: "user", sessionID: "s-rotfail" }, parts: [{ type: "text", text: "hello" }] },
    ];
    const client = mockHostClient({ messages: messages as never }) as never;
    const logger = { debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() };

    const capture = await captureMessages({ client, sessionID: "s-rotfail", projectPath: project, logger: logger as never });
    expect(capture.messageCount).toBe(1);
    expect(logger.warn).toHaveBeenCalledWith(
      "captureMessages: rotation failed (non-fatal)",
      expect.objectContaining({ error: expect.any(String) }),
    );
    const onDisk = JSON.parse(fs.readFileSync(path.join(deepDir, "checkpoint.raw.json"), "utf8")) as { sessionID: string };
    expect(onDisk.sessionID).toBe("s-rotfail");
  });

  it("concurrent captures serialize rotate+write under ONE lock — neither dump is lost", async () => {
    const mkClient = (sessionID: string) =>
      mockHostClient({
        messages: [{ info: { id: `${sessionID}-m1`, role: "user", sessionID }, parts: [{ type: "text", text: `hello ${sessionID}` }] }] as never,
      }) as never;
    const [a, b] = await Promise.all([
      captureMessages({ client: mkClient("sess-A"), sessionID: "sess-A", projectPath: project }),
      captureMessages({ client: mkClient("sess-B"), sessionID: "sess-B", projectPath: project }),
    ]);
    expect(a.messageCount).toBe(1);
    expect(b.messageCount).toBe(1);
    const deepDir = path.join(project, ".deep-memory");
    const archiveDir = path.join(deepDir, "checkpoints");
    const files = [
      path.join(deepDir, "checkpoint.raw.json"),
      ...fs.readdirSync(archiveDir).map((f) => path.join(archiveDir, f)),
    ];
    const sessions = files.map((f) => (JSON.parse(fs.readFileSync(f, "utf8")) as { sessionID: string }).sessionID);
    expect(new Set(sessions)).toEqual(new Set(["sess-A", "sess-B"]));
  });
});
