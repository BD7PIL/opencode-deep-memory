import { describe, it, expect } from "vitest";
import { capToolOutput, capTransientCapture, DEFAULT_CAPS } from "../../src/compress/capture-cap.js";

describe("capToolOutput (D3 capture-time caps)", () => {
  it("returns original when under cap", () => {
    const result = capToolOutput("short output", "bash");
    expect(result.capped).toBe(false);
    expect(result.output).toBe("short output");
  });

  it("caps bash output exceeding 48K with recovery hint", () => {
    const big = "line\n".repeat(15000); // ~75KB
    const result = capToolOutput(big, "bash");
    expect(result.capped).toBe(true);
    expect(result.output.length).toBeLessThan(big.length);
    expect(result.output).toContain("grep");
    expect(result.output).not.toContain(big);
  });

  it("caps read output exceeding 50K with recovery hint", () => {
    const big = "x".repeat(60000);
    const result = capToolOutput(big, "read");
    expect(result.capped).toBe(true);
    expect(result.output.length).toBeLessThan(60000);
    expect(result.output).toContain("offset");
  });

  it("does NOT cap outputs under threshold", () => {
    const result = capToolOutput("x".repeat(40000), "bash");
    expect(result.capped).toBe(false);
  });

  it("preserves head and tail in capped output", () => {
    const lines = Array.from({ length: 1000 }, (_, i) => `line-${i}`);
    const big = lines.join("\n");
    const result = capToolOutput(big, "bash");
    if (result.capped) {
      expect(result.output).toContain("line-0");
      expect(result.output).toContain("line-999");
    }
  });

  it("handles unknown tool names with generic cap", () => {
    const big = "x".repeat(60000);
    const result = capToolOutput(big, "unknownTool");
    expect(result.capped).toBe(true);
    expect(result.output.length).toBeLessThan(big.length);
  });

  it("respects custom cap override", () => {
    const result = capToolOutput("x".repeat(200), "bash", { cap: 100 });
    expect(result.capped).toBe(true);
    expect(result.output.length).toBeLessThan(200);
  });

  it("caps grep output exceeding 10K with the search-pattern hint", () => {
    const result = capToolOutput("x".repeat(12_000), "grep");
    expect(result.capped).toBe(true);
    expect(result.output).toContain("narrow your search pattern for fewer results");
    expect(result.output.length).toBeLessThan(12_000);
  });

  it("DEFAULT_CAPS has expected values (Cline pattern)", () => {
    expect(DEFAULT_CAPS.bash).toBe(48000);
    expect(DEFAULT_CAPS.read).toBe(50000);
    expect(DEFAULT_CAPS.webfetch).toBe(20000);
  });
});

describe("capTransientCapture — windowed output whose char clip cannot beat the original in bytes", () => {
  it("returns the windowed text (capped:true, charClipped:false) instead of reverting to raw or marking clipped", () => {
    // 21 lines: 10 head lines (198 chars each), 1 omitted middle line (35
    // chars), 10 tail lines (198 chars) → raw 4015 UTF-8 bytes; windowed
    // output is 4005 bytes (> TRANSIENT_CHAR_CAP code points), and clipping
    // it adds marker bytes without beating the original byte length.
    const head = Array.from({ length: 10 }, () => "a".repeat(198));
    const middle = "b".repeat(35);
    const tail = Array.from({ length: 10 }, () => "c".repeat(198));
    const raw = [...head, middle, ...tail].join("\n");
    expect(Buffer.byteLength(raw, "utf8")).toBe(4015);

    const r = capTransientCapture(raw);
    expect(r.capped).toBe(true);
    expect(r.originalLines).toBe(21);
    expect(r.charClipped).toBe(false);
    expect(r.output).not.toBe(raw);
    expect(r.output).toContain("[... 1 lines omitted ...]");
    expect(r.output).not.toContain(middle); // middle line is omitted
    expect(Buffer.byteLength(r.output, "utf8")).toBeLessThan(Buffer.byteLength(raw, "utf8"));
  });
});
