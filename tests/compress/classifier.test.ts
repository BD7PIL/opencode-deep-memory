import { describe, it, expect } from "vitest";
import { classifyForCompression, extractReadFilePath, pathsReferToSameFile } from "../../src/compress/classifier.js";

describe("P1: classifyForCompression", () => {
  it("preserves protected tools (edit, deep_expand, etc)", () => {
    expect(classifyForCompression("edit", "", undefined)).toBe("preserve");
    expect(classifyForCompression("apply_patch", "", undefined)).toBe("preserve"); // engine's edit/write substitute
    expect(classifyForCompression("deep_expand", "", undefined)).toBe("preserve");
    expect(classifyForCompression("memory_expand", "", undefined)).toBe("preserve");
    expect(classifyForCompression("question", "", undefined)).toBe("preserve");
    expect(classifyForCompression("context_compress", "", undefined)).toBe("preserve");
  });

  it("marks bash/grep/glob as transient", () => {
    expect(classifyForCompression("bash", "output", undefined)).toBe("transient");
    expect(classifyForCompression("grep", "output", undefined)).toBe("transient");
    expect(classifyForCompression("glob", "output", undefined)).toBe("transient");
  });

  it("marks unknown tools as summarize", () => {
    expect(classifyForCompression("webfetch", "output", undefined)).toBe("summarize");
    expect(classifyForCompression("read", "output", undefined)).toBe("summarize");
  });

  it("marks read of edited files as stale", () => {
    const output = "src/index.ts\nsome content\n";
    const recentlyEdited = new Set(["src/index.ts"]);
    expect(classifyForCompression("read", output, recentlyEdited)).toBe("stale");
  });

  it("marks read of unedited files as summarize", () => {
    const output = "src/other.ts\nsome content\n";
    const recentlyEdited = new Set(["src/index.ts"]);
    expect(classifyForCompression("read", output, recentlyEdited)).toBe("summarize");
  });

  it("parses the engine's real read output (<path>…</path>) and tolerates relative edit refs via projectPath", () => {
    // opencode 1.18.31 read output shape:
    //   `<path>/abs/proj/src/index.ts</path>\n<type>file</type>\n<content>\n1: ...`
    const output = "<path>/abs/proj/src/index.ts</path>\n<type>file</type>\n<content>\n1: hello\n</content>";
    expect(extractReadFilePath(output)).toBe("/abs/proj/src/index.ts");
    expect(classifyForCompression("read", output, new Set(["src/index.ts"]), "/abs/proj")).toBe("stale");
    expect(classifyForCompression("read", output, new Set([".\\src\\index.ts"]), "/abs/proj")).toBe("stale");
    expect(classifyForCompression("read", output, new Set(["src/other.ts"]), "/abs/proj")).toBe("summarize");
    // NO suffix/filename matching: a bare "index.ts" resolves to
    // /abs/proj/index.ts — NOT /abs/proj/src/index.ts (wrong-file stale).
    expect(classifyForCompression("read", output, new Set(["index.ts"]), "/abs/proj")).toBe("summarize");
    const readme = "<path>/abs/proj/docs/README.md</path>\n<type>file</type>\n<content>\n1: docs\n</content>";
    expect(classifyForCompression("read", readme, new Set(["README.md"]), "/abs/proj")).toBe("summarize");
    // Legacy/synthetic first-line shape still works (exact / resolved match).
    expect(classifyForCompression("read", "src/index.ts\ncontent", new Set(["src/index.ts"]))).toBe("stale");
    expect(extractReadFilePath("<type>file</type>\n<content>x</content>")).toBeNull();
  });

  it("pathsReferToSameFile: strict full-path equality with projectPath resolution (no suffix matching)", () => {
    expect(pathsReferToSameFile("src/a.ts", "src/a.ts")).toBe(true);
    expect(pathsReferToSameFile("C:\\proj\\Src\\A.TS", "c:/proj/src/a.ts")).toBe(true);
    // Relative refs resolve against the project root when supplied.
    expect(pathsReferToSameFile("src/a.ts", "/abs/proj/src/a.ts", "/abs/proj")).toBe(true);
    expect(pathsReferToSameFile("/abs/proj/src/a.ts", "src/a.ts", "/abs/proj")).toBe(true);
    // Without a root there is NO suffix fallback.
    expect(pathsReferToSameFile("src/a.ts", "/abs/proj/src/a.ts")).toBe(false);
    expect(pathsReferToSameFile("src/a.ts", "/abs/other-src/a.ts", "/abs/proj")).toBe(false);
    // Bare filenames must not match nested paths elsewhere.
    expect(pathsReferToSameFile("index.ts", "/abs/proj/src/index.ts", "/abs/proj")).toBe(false);
    expect(pathsReferToSameFile("README.md", "/abs/proj/docs/README.md", "/abs/proj")).toBe(false);
    expect(pathsReferToSameFile("index.ts", "/abs/proj/index.ts", "/abs/proj")).toBe(true);
    expect(pathsReferToSameFile("", "src/a.ts")).toBe(false);
  });
});
