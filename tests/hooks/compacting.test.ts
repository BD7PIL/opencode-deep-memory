/**
 * Tests for the compacting hook handler — checkpoint-only (0.17 D2 ④).
 *
 * The hook captures checkpoint.md + checkpoint.raw.json and pushes ONE index
 * line as context. It never sets output.prompt (the 1,397B structured prompt
 * replacement is gone) and never re-injects recently-read files (the G3 chain
 * is gone).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createCompactingHandler } from "../../src/hooks/compacting.js";
import { RepoMapTracker } from "../../src/repomap/tracker.js";
import { mockHostClient, makeMessages } from "../helpers/mock-host.js";

function tmpProject(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "dm-compacting-test-"));
}

const mockClient = (messages: Array<{ info: unknown; parts: unknown[] }>) =>
  mockHostClient({ messages: messages as never });

describe("createCompactingHandler (checkpoint-only)", () => {
  let projectPath: string;

  beforeEach(() => {
    projectPath = tmpProject();
  });

  afterEach(() => {
    // Cleanup: the over-cap test writes a ~21MB checkpoint.raw.json; leak-free
    // temp dirs matter (previous runs accumulated hundreds of MB).
    fs.rmSync(projectPath, { recursive: true, force: true });
  });

  it("creates checkpoint.md when messages are available", async () => {
    const messages = [
      {
        info: { id: "m1", role: "user", sessionID: "s1" },
        parts: [{ type: "text", text: "Build a REST API" }],
      },
      {
        info: { id: "m2", role: "assistant", sessionID: "s1" },
        parts: [{ type: "text", text: "I recommend using Express.js." }],
      },
    ];
    const client = mockClient(messages);
    const handler = createCompactingHandler({ client, projectPath });

    const output = { context: [] as string[], prompt: undefined as string | undefined };
    await handler({ sessionID: "s1" }, output);

    // checkpoint.md should exist
    const checkpointPath = path.join(projectPath, ".deep-memory", "checkpoint.md");
    expect(fs.existsSync(checkpointPath)).toBe(true);

    const content = fs.readFileSync(checkpointPath, "utf-8");
    expect(content).toContain("# Checkpoint — s1");
    expect(content).toContain("Build a REST API");
    expect(content).toContain("I recommend");

    // exactly ONE index line is pushed (原文索引)
    expect(output.context.length).toBe(1);
    expect(output.context[0]).toContain("Prior conversation archived");
  });

  it("never sets output.prompt and never re-injects files, even for long sessions", async () => {
    const messages = makeMessages(30);
    const client = mockClient(messages);
    const handler = createCompactingHandler({ client, projectPath });

    const output = { context: [] as string[], prompt: undefined as string | undefined };
    await handler({ sessionID: "s-long" }, output);

    // Checkpoint-only downgrade: the structured compaction prompt replacement
    // and the G3 5-file re-injection chain are gone.
    expect(output.prompt).toBeUndefined();
    expect(output.context.length).toBe(1);
    expect(output.context.some((c) => c.includes("post-compact context"))).toBe(false);
    expect(JSON.stringify(output.context)).not.toContain("CONTEXT CHECKPOINT COMPACTION");
  });

  it("writes raw checkpoint JSON alongside checkpoint.md", async () => {
    const messages = [
      {
        info: { id: "m1", role: "user", sessionID: "s1" },
        parts: [{ type: "text", text: "hello" }],
      },
    ];
    const client = mockClient(messages);
    const handler = createCompactingHandler({ client, projectPath });

    const output = { context: [] as string[] };
    await handler({ sessionID: "s1" }, output);

    const rawPath = path.join(projectPath, ".deep-memory", "checkpoint.raw.json");
    expect(fs.existsSync(rawPath)).toBe(true);

    const raw = JSON.parse(fs.readFileSync(rawPath, "utf-8"));
    expect(raw.sessionID).toBe("s1");
    expect(raw.messages).toHaveLength(1);
  });

  it("handles empty messages gracefully (no crash, no context line)", async () => {
    const client = mockClient([]);
    const handler = createCompactingHandler({ client, projectPath });

    const output = { context: [] as string[] };
    // Should not throw
    await handler({ sessionID: "s-empty" }, output);

    // No checkpoint.md should be written
    const checkpointPath = path.join(projectPath, ".deep-memory", "checkpoint.md");
    expect(fs.existsSync(checkpointPath)).toBe(false);
    expect(output.context.length).toBe(0);
  });

  it("handles SDK error gracefully (never throws)", async () => {
    const client = {
      session: {
        messages: vi.fn().mockRejectedValue(new Error("SDK failure")),
        create: vi.fn(),
        promptAsync: vi.fn(),
      },
    };
    const handler = createCompactingHandler({ client, projectPath });

    const output = { context: [] as string[] };
    // Must not throw
    await expect(handler({ sessionID: "s-err" }, output)).resolves.toBeUndefined();
  });

  it("swallows a checkpoint write failure (writeCheckpoint error is logged, never throws)", async () => {
    // Current failure surface: the hook no longer reads the raw dump back; it
    // can still fail on writeCheckpoint. Make checkpoint.md a DIRECTORY so the
    // write fails and the catch-all must swallow it without pushing context.
    const messages = [
      {
        info: { id: "m1", role: "user", sessionID: "s1" },
        parts: [{ type: "text", text: "test message" }],
      },
    ];
    const client = mockClient(messages);
    fs.mkdirSync(path.join(projectPath, ".deep-memory", "checkpoint.md"), { recursive: true });
    const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
    const handler = createCompactingHandler({ client, projectPath, logger: logger as never });

    const output = { context: [] as string[] };
    await expect(handler({ sessionID: "s-write-fail" }, output)).resolves.toBeUndefined();
    expect(output.context).toHaveLength(0);
    expect(logger.error).toHaveBeenCalledWith(
      "compacting hook failed (swallowed)",
      expect.objectContaining({ sessionID: "s-write-fail" }),
    );
  });

  it("extracts file changes from tool calls", async () => {
    const messages = [
      {
        info: { id: "m1", role: "user", sessionID: "s1" },
        parts: [{ type: "text", text: "Fix the bug" }],
      },
      {
        info: { id: "m2", role: "assistant", sessionID: "s1" },
        parts: [
          {
            type: "tool",
            tool: "write",
            args: { filePath: "/src/app.ts" },
            state: { status: "completed", output: "ok" },
          },
        ],
      },
    ];
    const client = mockClient(messages);
    const handler = createCompactingHandler({ client, projectPath });

    const output = { context: [] as string[] };
    await handler({ sessionID: "s1" }, output);

    const checkpointPath = path.join(projectPath, ".deep-memory", "checkpoint.md");
    const content = fs.readFileSync(checkpointPath, "utf-8");
    expect(content).toContain("/src/app.ts");
    expect(content).toContain("## File Changes");
  });

  it("over-cap raw dump: checkpoint.md records the 已截断 line through the compacting handler", async () => {
    // 30 messages x ~780KB > 20MB on disk: exercises compacting.ts's
    // capture.truncation → renderTruncationLine → checkpoint.md production
    // wiring (not just the manual renderCheckpoint helper).
    const filler = "x".repeat(780 * 1024);
    const messages = Array.from({ length: 30 }, (_, i) => ({
      info: { id: `m${i}`, role: i % 2 === 0 ? "user" : "assistant", sessionID: "s-big" },
      parts: [{ type: "text", text: `msg ${i} ${filler}` }],
    }));
    const client = mockHostClient({ messages: messages as never });
    const handler = createCompactingHandler({ client, projectPath });

    const output = { context: [] as string[] };
    await handler({ sessionID: "s-big" }, output);

    expect(output.context).toHaveLength(1);
    expect(output.context[0]).toContain("Prior conversation archived");
    const content = fs.readFileSync(path.join(projectPath, ".deep-memory", "checkpoint.md"), "utf-8");
    expect(content).toContain("已截断");
    expect(content).toContain("checkpoint.raw.json");
    expect(content).toMatch(/kept \d+\/30 messages/);
  });

  it("folds tracker recently-read symbols into checkpoint.md (## Folded File Context)", async () => {
    const tracker = new RepoMapTracker();
    tracker.recordRead("src/sample.ts", "export function greetUser() {\n  return 1;\n}\nexport const LIMIT = 5;\n");
    const messages = [
      { info: { id: "m1", role: "user", sessionID: "s1" }, parts: [{ type: "text", text: "Review src/sample.ts" }] },
    ];
    const client = mockClient(messages);
    const handler = createCompactingHandler({ client, projectPath, tracker });

    const output = { context: [] as string[] };
    await handler({ sessionID: "s1" }, output);

    const content = fs.readFileSync(path.join(projectPath, ".deep-memory", "checkpoint.md"), "utf-8");
    expect(content).toContain("## Folded File Context");
    expect(content).toContain("src/sample.ts:");
    expect(content).toContain("greetUser");
  });
});
