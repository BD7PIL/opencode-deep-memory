/**
 * Idempotence lock for the frozen destructive-clear infrastructure (D2 ⑤,
 * H9-Q4): the placeholder generator must render byte-identical output for the
 * same message on every turn — no timestamps, no turn numbers, no length
 * drift, no dependence on classification verdicts that change over turns.
 * The staging interface must persist the exact original bytes at a
 * deterministic path.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  outputHash,
  originalDumpPath,
  placeholderFor,
  stageOriginalOutput,
} from "../../src/compress/placeholder.js";

function tmpProject(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "dm-placeholder-test-"));
}

describe("placeholderFor byte idempotence (H9-Q4)", () => {
  const longCrlfOutput = "line1\r\nline2\r\n" + "中文行\r\n".repeat(200) + "🚀 emoji tail";

  it("same input renders byte-identical output across repeated calls", () => {
    const input = { tool: "grep", callID: "call-77", hash: outputHash(longCrlfOutput), originalPath: "/p/.tool-outputs/grep-abc.txt" };
    const a = placeholderFor(input);
    const b = placeholderFor(input);
    expect(a).toBe(b);
  });

  it("renders identical bytes for the same original regardless of WHEN it is rendered (no clock read)", () => {
    // Simulated "turn 5" and "turn 9": the generator takes no turn/timestamp
    // argument, so the only way bytes could drift is hidden state — assert
    // there is none by interleaving renders of the same message.
    const hash = outputHash(longCrlfOutput);
    const p1 = placeholderFor({ tool: "bash", callID: "call-1", hash, originalPath: "/p/.tool-outputs/bash-x.txt" });
    placeholderFor({ tool: "other", callID: "call-2", hash: "different", originalPath: "/p/.tool-outputs/other-y.txt" });
    const p2 = placeholderFor({ tool: "bash", callID: "call-1", hash, originalPath: "/p/.tool-outputs/bash-x.txt" });
    expect(p1).toBe(p2);
  });

  it("embeds no timestamp, no turn number, and no original-length figure", () => {
    const text = placeholderFor({ tool: "read", callID: "call-9", hash: outputHash(longCrlfOutput), originalPath: "/p/.tool-outputs/read-h.txt" });
    expect(text).not.toMatch(/20\d\d-\d\d-\d\d/);      // ISO date
    expect(text).not.toMatch(/turn/i);                 // turn index wording
    expect(text).not.toContain(String(longCrlfOutput.length)); // original char count
    expect(text).not.toContain(String(Buffer.byteLength(longCrlfOutput))); // byte count
  });

  it("a message reclassified between turns (stale → fresh) still renders the same bytes — no reason/verdict input exists", () => {
    // The API has no `reason` field by construction; render the same message
    // twice the way two turns would and require identical bytes even though a
    // classification verdict would have differed.
    const hash = outputHash(longCrlfOutput);
    const turn5 = placeholderFor({ tool: "read", callID: "call-5", hash, originalPath: "/p/read-x.txt" });
    const turn9 = placeholderFor({ tool: "read", callID: "call-5", hash, originalPath: "/p/read-x.txt" });
    expect(turn5).toBe(turn9);
    // A DIFFERENT classification must not be expressible via the input shape:
    // an object carrying the extra keys a classification verdict would bring
    // ({reason, turn, ts}) must render BYTE-IDENTICAL to the pure four-field
    // version — the generator reads nothing beyond the stable identity inputs.
    const clean = { tool: "read", callID: "call-5", hash, originalPath: "/p/read-x.txt" };
    const polluted = { ...clean, reason: "stale", turn: 5, ts: 1_766_400_000_000 };
    expect(Object.keys(polluted)).toEqual(["tool", "callID", "hash", "originalPath", "reason", "turn", "ts"]);
    expect(placeholderFor(polluted)).toBe(turn5);
    // Same message "rendered later" (different turn/ts values) — still the
    // same bytes, proving the extra keys are unread, not merely unknown.
    const later = { ...polluted, reason: "fresh", turn: 9, ts: polluted.ts + 5000 };
    expect(placeholderFor(later)).toBe(turn5);
  });

  it("CRLF content does not perturb the rendered template (only its hash enters)", () => {
    // The template accepts a stable hash, never the content: CRLF vs LF
    // originals hash differently, yet the rendered template shape is identical
    // apart from that hash value — no raw CR/LF leaks into the placeholder.
    const crlfHash = outputHash("a\r\nb\r\n");
    const lfHash = outputHash("a\nb\n");
    expect(crlfHash).not.toBe(lfHash);
    const crlf = placeholderFor({ tool: "grep", callID: "crlf-1", hash: crlfHash, originalPath: "/p/grep-x.txt" });
    const lf = placeholderFor({ tool: "grep", callID: "crlf-1", hash: lfHash, originalPath: "/p/grep-x.txt" });
    expect(crlf.replace(crlfHash, "<H>")).toBe(lf.replace(lfHash, "<H>"));
    expect(crlf).not.toContain("\r");
    expect(crlf).not.toContain("\n");
    expect(crlf.startsWith("[grep output (call crlf-1) cleared")).toBe(true);
  });

  it("hash+originalPath main branch embeds BOTH the dump pointer and deep_expand(hash)", () => {
    const hash = outputHash(longCrlfOutput);
    const originalPath = "/p/.tool-outputs/grep-recovery.txt";
    const text = placeholderFor({ tool: "grep", callID: "call-77", hash, originalPath });
    // The primary recoverable branch must actually offer both recovery channels:
    // deleting the template's path or hash would previously leave all 11 tests green.
    expect(text).toContain(originalPath);
    expect(text).toContain(`Full original: ${originalPath}`);
    expect(text).toContain(`deep_expand("${hash}")`);
    expect(text).toContain("read or grep");
    expect(text).not.toContain("original not retained");
  });

  it("hash-only input renders the recoverable deep_expand variant (never 'original not retained')", () => {
    // The hash-only shape (what the capture-time CCR fallbacks would pass)
    // used to fall through to the non-recoverable branch despite a hash being
    // supplied. Presence of hash flips to recoverable, as the interface docs.
    const hash = outputHash(longCrlfOutput);
    const text = placeholderFor({ tool: "read", callID: "call-h", hash });
    expect(text).toContain(`deep_expand("${hash}")`);
    expect(text).not.toContain("original not retained");
    expect(placeholderFor({ tool: "read", callID: "call-h", hash })).toBe(text);
  });

  it("absent hash/path renders the non-recoverable variant, deterministically", () => {
    const a = placeholderFor({ tool: "bash", callID: "call-3" });
    const b = placeholderFor({ tool: "bash", callID: "call-3" });
    expect(a).toBe(b);
    expect(a).toContain("original not retained");
    expect(a).not.toContain("deep_expand");
  });

  it("different messages (different callID) render different bytes", () => {
    const a = placeholderFor({ tool: "bash", callID: "call-a" });
    const b = placeholderFor({ tool: "bash", callID: "call-b" });
    expect(a).not.toBe(b);
  });
});

describe("stageOriginalOutput pre-disk dump (原文预落盘)", () => {
  let projectPath: string;

  beforeEach(() => {
    projectPath = tmpProject();
  });

  afterEach(() => {
    try { fs.rmSync(projectPath, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it("persists the exact original bytes at a deterministic path", async () => {
    const original = "_original_ 讀取輸出 \r\n with crlf";
    const staged = await stageOriginalOutput({ projectPath, tool: "grep", output: original });
    expect(staged.path).toBe(originalDumpPath(projectPath, "grep", original));
    expect(fs.readFileSync(staged.path, "utf8")).toBe(original);
    expect(staged.hash).toBe(outputHash(original));
    expect(staged.hash).toHaveLength(24);
  });

  it("is idempotent: re-staging the same content resolves to the same file with identical bytes", async () => {
    const original = "repeat me".repeat(100);
    const first = await stageOriginalOutput({ projectPath, tool: "bash", output: original });
    const second = await stageOriginalOutput({ projectPath, tool: "bash", output: original });
    expect(second.path).toBe(first.path);
    expect(fs.readFileSync(first.path, "utf8")).toBe(original);
    // One file per unique content hash, not one per call.
    const dir = path.join(projectPath, ".deep-memory", ".tool-outputs");
    expect(fs.readdirSync(dir)).toEqual([path.basename(first.path)]);
  });

  it("different content lands on different paths", async () => {
    const a = await stageOriginalOutput({ projectPath, tool: "bash", output: "content a" });
    const b = await stageOriginalOutput({ projectPath, tool: "bash", output: "content b" });
    expect(a.path).not.toBe(b.path);
  });
});
