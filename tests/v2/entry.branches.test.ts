/**
 * v2 adapter branch coverage for the shapes the happy-path bridge tests miss:
 * the execute.after write-back matrix, normalizeContextList input variants,
 * the reduced-host early return, and the inserted-message rebuild path
 * (fromV1Messages non-origin branch, driven by a real context_compress flow).
 */
import { describe, expect, it, beforeEach } from "vitest";
import { rmSync, mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { v2Setup, buildV2Client, normalizeContextList } from "../../src/v2/entry.js";
import { mockV2Ctx } from "../helpers/mock-host.js";

beforeEach(() => {
  delete (globalThis as Record<string, unknown>)["__deepMemoryCachedHooks"];
});

describe("test environment isolation", () => {
  it("host compression env vars are cleared by the global test setup", () => {
    // setup-env.ts snapshots/clears the documented v2 config surface before
    // each test; without it, DEEP_MEMORY_RETENTION_TRANSIENT=keep on the host
    // changes the write-back matrix below.
    expect(Object.keys(process.env).filter((k) => k.startsWith("DEEP_MEMORY_RETENTION_"))).toEqual([]);
    expect(process.env["DEEP_MEMORY_COMPRESSION_AGENT"]).toBeUndefined();
    expect(process.env["DEEP_MEMORY_CONSOLIDATION_AGENT"]).toBeUndefined();
  });
});

describe("reduced host / degenerate ctx", () => {
  it("setup on a reduced host registers nothing and returns a noop disposer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dm-reduced-"));
    const host = mockV2Ctx({ directory: dir, reducedHost: true });
    const dispose = await v2Setup(host.ctx as never);
    expect(host.registered).toHaveLength(0);
    expect(typeof dispose).toBe("function");
    expect(() => dispose()).not.toThrow();
    rmSync(dir, { recursive: true, force: true });
  });

  it("setup with a null-ish ctx returns a noop disposer (never throws)", async () => {
    const dispose = await v2Setup(undefined as never);
    expect(typeof dispose).toBe("function");
    expect(() => dispose()).not.toThrow();
  });
});

describe("execute.after write-back matrix", () => {
  function tmpProject(): string {
    return mkdtempSync(join(tmpdir(), "dm-wb-"));
  }

  async function setup(project: string) {
    const host = mockV2Ctx({ directory: project });
    await v2Setup(host.ctx as never);
    return host.handlerFor("tool", "execute.after")!;
  }

  it("error-status events are passed through untouched and never reach the v1 handler", async () => {
    const project = tmpProject();
    try {
      const handler = await setup(project);
      const big = Array.from({ length: 60 }, (_, i) => `row ${i} ${"x".repeat(30)}`).join("\n");
      const result = { output: big, content: [{ type: "text", text: big }] };
      // Failed edit-shaped event: the bridge must not touch event.id/input (it
      // returns before building the v1 handler call), or the v1 handler would
      // record the edit and could cap a stale result.
      let touchedId = false;
      let touchedInput = false;
      const errorEvent: Record<string, unknown> = {
        tool: "edit",
        sessionID: "s",
        status: "error",
        error: "boom",
        result,
      };
      Object.defineProperty(errorEvent, "id", { get() { touchedId = true; return "c1"; } });
      Object.defineProperty(errorEvent, "input", { get() { touchedInput = true; return { filePath: "src/err.ts" }; } });
      await handler(errorEvent);
      // No completed event: the error payload must pass through byte-identical
      // (neither re-read nor written back) and the capture hook must not run.
      expect(result.output).toBe(big);
      expect((result.content[0] as { text: string }).text).toBe(big);
      expect(existsSync(join(project, ".deep-memory", ".tool-outputs"))).toBe(false);
      expect(touchedId).toBe(false);
      expect(touchedInput).toBe(false);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it("string-only result (no content array) is written through the string face", async () => {
    const project = tmpProject();
    try {
      const handler = await setup(project);
      const big = Array.from({ length: 60 }, (_, i) => `row ${i} ${"x".repeat(30)}`).join("\n");
      const result: { output: unknown; content?: unknown } = { output: big };
      await handler({ tool: "bash", sessionID: "s", id: "c2", input: {}, status: "completed", result });
      expect(String(result.output)).toContain("deep_expand(");
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it("mixed content: the content array is the read face — text parts fold and cap, non-text survives, nothing unread is dropped", async () => {
    const project = tmpProject();
    try {
      const handler = await setup(project);
      const big = Array.from({ length: 80 }, (_, i) => `row ${i} ${"x".repeat(50)}`).join("\n");
      const image = { type: "image", data: "keep-me" };
      const result = {
        output: "short string face — NOT the read source when content exists",
        content: [
          { type: "text", text: `part0 ${big}` },
          image,
          { type: "text", text: "part1 tail" },
        ],
      };
      await handler({ tool: "bash", sessionID: "s", id: "c3", input: {}, status: "completed", result });
      const content = result.content as Array<{ type: string; text?: string; data?: string }>;
      expect(content).toHaveLength(2);
      expect(content[0].type).toBe("text");
      // Content was READ (engine normalizeContent precedence): head and tail
      // both come from the joined text parts, so no part was dropped unread.
      expect(content[0].text).toContain("deep_expand(");
      expect(content[0].text).toContain("part0 ");
      expect(content[0].text).toContain("part1 tail");
      expect(content[1]).toBe(image);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it("non-string output with a content array still reaches the text part", async () => {
    const project = tmpProject();
    try {
      const handler = await setup(project);
      const big = Array.from({ length: 60 }, (_, i) => `row ${i} ${"x".repeat(30)}`).join("\n");
      const result = {
        output: { structured: true }, // non-string face: ignored by write-back
        content: [{ type: "text", text: big }],
      };
      await handler({ tool: "bash", sessionID: "s", id: "c4", input: {}, status: "completed", result });
      const content = result.content as Array<{ type: string; text?: string }>;
      expect(content[0].text).toContain("deep_expand(");
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it("a degenerate result (missing/non-object) is tolerated", async () => {
    const project = tmpProject();
    try {
      const handler = await setup(project);
      await expect(handler({ tool: "bash", sessionID: "s", id: "c5", input: {}, status: "completed" })).resolves.toBeUndefined();
      await expect(handler({ tool: "bash", sessionID: "s", id: "c6", input: {}, status: "completed", result: "just a string" })).resolves.toBeUndefined();
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });
});

describe("normalizeContextList input variants", () => {
  it("handles wrapped data, bare arrays, v1-shaped entries, and drops non-conversational markers", () => {
    expect(normalizeContextList(undefined).data).toEqual([]);
    expect(normalizeContextList({}).data).toEqual([]);
    expect(normalizeContextList({ data: [{ junk: true }] }).data).toEqual([]);
    // Already v1-shaped: forwarded with defaults.
    const v1 = normalizeContextList({ data: [{ info: { role: "user" }, parts: [{ type: "text", text: "hi" }] }] }).data;
    expect(v1).toHaveLength(1);
    expect(v1[0].info.role).toBe("user");
    // v1-shaped with missing parts field.
    const v1bare = normalizeContextList({ data: [{ info: {} }] }).data;
    expect(v1bare[0].parts).toEqual([]);
    // v2 `type` naming + plain-string text.
    const typed = normalizeContextList([
      { id: "m1", type: "user", text: "plain" },
      { id: "m2", type: "assistant", content: [{ type: "text", text: "rich" }] },
      { id: "m3", type: "idle" },
    ]).data;
    expect(typed).toHaveLength(2);
    expect(typed[0].parts).toEqual([{ type: "text", text: "plain" }]);
    expect(typed[1].parts).toEqual([{ type: "text", text: "rich" }]);
    // Legacy `role` naming.
    const roled = normalizeContextList({ data: [{ id: "m4", role: "user", text: "x" }] }).data;
    expect(roled).toHaveLength(1);
    // Null entries are skipped.
    expect(normalizeContextList({ data: [null, { id: "m5", type: "user", text: "y" }] }).data).toHaveLength(1);
  });
});

describe("fromV1Messages rebuild path (inserted messages have no origin)", () => {
  function tmpProject(): string {
    return mkdtempSync(join(tmpdir(), "dm-rebuild-"));
  }

  it("a context_compress-scheduled turn inserts a summary block and the adapter rebuilds it as a fresh v2 message", async () => {
    const project = tmpProject();
    try {
      const host = mockV2Ctx({ directory: project });
      await v2Setup(host.ctx as never);

      // Ask the registered context_compress tool for an inline-summary pass.
      const compress = host.toolRegistry.get("context_compress") as {
        execute: (input: unknown, ctx: unknown) => Promise<unknown>;
      };
      await compress.execute({ summary: "keep decisions and paths", keep_recent: 4 }, { sessionID: "ses_rb" });

      const context = host.handlerFor("session", "context")!;
      const messages = Array.from({ length: 16 }, (_, i) => ({
        id: `m${i}`,
        role: i % 2 === 0 ? "user" : "assistant",
        content: [{ type: "text", text: `filler ${i}` }],
      }));
      const event = {
        sessionID: "ses_rb",
        agent: "build",
        model: { id: "m1", providerID: "p1" },
        system: [{ type: "text", text: "base" }],
        messages,
      };
      await context(event);

      // The summary block is a NEW message: no v2 origin existed for it.
      const inserted = (event.messages as Array<{ id?: string; content: unknown[] }>).find(
        (m) => !messages.includes(m as never),
      );
      expect(inserted).toBeDefined();
      expect(JSON.stringify(inserted?.content)).toContain("[compressed-block");
      // Original messages stay BY IDENTITY (cache prefix intact).
      expect(event.messages).toContain(messages[0]);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it("buildV2Client still exposes the session read face used by the summary path", async () => {
    const client = buildV2Client({
      session: {
        hook: async () => ({ dispose: () => {} }),
        async context() {
          return [{ id: "m1", type: "assistant", text: "subagent summary text" }];
        },
      },
    }) as { session: { messages(a: { path: { id: string } }): Promise<{ data: unknown[] }> } };
    const r = await client.session.messages({ path: { id: "s1" } });
    expect(r.data).toHaveLength(1);
  });
});
