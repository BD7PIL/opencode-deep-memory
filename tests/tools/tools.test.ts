import { describe, it, expect, vi } from "vitest";
import { createCompressionTools, createDeepExpandTool } from "../../src/tools/index.js";
import { createPluginState } from "../../src/hooks/shared-state.js";

function mockContext() {
  return {
    sessionID: "test-session",
    messageID: "test-msg",
    agent: "test",
    directory: "/tmp",
    worktree: "/tmp",
    abort: new AbortController().signal,
    metadata: vi.fn(),
    ask: vi.fn(),
  };
}

describe("createCompressionTools (memory layer stripped)", () => {
  it("returns exactly the three compression-surface tools", () => {
    const state = createPluginState();
    const tools = createCompressionTools(state);
    expect(Object.keys(tools).sort()).toEqual(["context_compress", "memory_expand"]);
    const all = { ...tools, deep_expand: createDeepExpandTool(state) };
    expect(all.context_compress).toBeDefined();
    expect(all.memory_expand).toBeDefined();
    expect(all.deep_expand).toBeDefined();
  });

  it("context_compress tool requests content-aware compression in state", async () => {
    const state = createPluginState();
    const tools = createCompressionTools(state, { projectPath: "/test" });
    const result = await tools.context_compress.execute(
      { keep_recent: 5, summary: "Important decisions about build tooling" },
      mockContext(),
    );
    expect(JSON.stringify(result)).toContain("Compression scheduled");
    const req = state.consumeContentAwareCompression();
    expect(req).toBeDefined();
    expect(req!.keepRecent).toBe(5);
    expect(req!.summary).toContain("build tooling");
  });

  it("context_compress uses the configured compression agent for the subagent", async () => {
    const state = createPluginState();
    const manyMessages = Array.from({ length: 20 }, (_, i) => ({
      info: { id: `m${i}`, role: i % 2 === 0 ? "user" : "assistant" },
      parts: [{ type: "text", text: `message ${i}` }],
    }));
    const client = {
      session: {
        messages: vi.fn().mockResolvedValue({ data: manyMessages }),
        create: vi.fn().mockResolvedValue({ data: { id: "sub-1" } }),
        promptAsync: vi.fn().mockResolvedValue(undefined),
      },
      agent: { list: vi.fn().mockResolvedValue({ data: [{ id: "fixer" }] }) },
      tui: { showToast: vi.fn().mockResolvedValue(undefined) },
    };
    const tools = createCompressionTools(state, {
      projectPath: "/test",
      client,
      compression: { agent: "fixer" },
    });
    const result = await tools.context_compress.execute({ keep_recent: 5 }, mockContext());
    expect(JSON.stringify(result)).toContain("Compression scheduled");
    // Sub-session created with the configured agent, spawned sub marked.
    expect(client.session.create).toHaveBeenCalledWith(
      expect.objectContaining({ body: expect.objectContaining({ agent: "fixer" }) }),
    );
    expect(state.isSpawnedSubSession("sub-1")).toBe(true);
  });

  it("context_compress forwards state.bestModel() to session.create AND promptAsync (P0.5 model override)", async () => {
    const state = createPluginState();
    state.recordFallbackModel({ providerID: "anthropic", modelID: "claude-sonnet-4-5" });
    const manyMessages = Array.from({ length: 20 }, (_, i) => ({
      info: { id: `m${i}`, role: i % 2 === 0 ? "user" : "assistant" },
      parts: [{ type: "text", text: `message ${i}` }],
    }));
    const client = {
      session: {
        messages: vi.fn().mockResolvedValue({ data: manyMessages }),
        create: vi.fn().mockResolvedValue({ data: { id: "sub-model" } }),
        promptAsync: vi.fn().mockResolvedValue(undefined),
      },
      agent: { list: vi.fn().mockResolvedValue({ data: [{ id: "general" }] }) },
      tui: { showToast: vi.fn().mockResolvedValue(undefined) },
    };
    const tools = createCompressionTools(state, { projectPath: "/test", client, compression: { agent: "general" } });
    const result = await tools.context_compress.execute({ keep_recent: 5 }, mockContext());
    expect(JSON.stringify(result)).toContain("Compression scheduled");

    const expectedModel = { providerID: "anthropic", modelID: "claude-sonnet-4-5" };
    expect(client.session.create).toHaveBeenCalledWith(
      expect.objectContaining({ body: expect.objectContaining({ agent: "general", model: expectedModel }) }),
    );
    expect(client.session.promptAsync).toHaveBeenCalledWith(
      expect.objectContaining({ body: expect.objectContaining({ agent: "general", model: expectedModel }) }),
    );
  });

  it("context_compress prefers projectModel over fallbackModel and omits model when none is known", async () => {
    const manyMessages = Array.from({ length: 20 }, (_, i) => ({
      info: { id: `m${i}`, role: i % 2 === 0 ? "user" : "assistant" },
      parts: [{ type: "text", text: `message ${i}` }],
    }));
    const makeClient = () => ({
      session: {
        messages: vi.fn().mockResolvedValue({ data: manyMessages }),
        create: vi.fn().mockResolvedValue({ data: { id: "sub-2" } }),
        promptAsync: vi.fn().mockResolvedValue(undefined),
      },
      agent: { list: vi.fn().mockResolvedValue({ data: [{ id: "general" }] }) },
      tui: { showToast: vi.fn().mockResolvedValue(undefined) },
    });

    // projectModel wins over fallbackModel.
    const state = createPluginState();
    state.recordFallbackModel({ providerID: "fallback-p", modelID: "fallback-m" });
    state.recordModel("test-session", { providerID: "project-p", modelID: "project-m" });
    const clientA = makeClient();
    const toolsA = createCompressionTools(state, { projectPath: "/test", client: clientA, compression: { agent: "general" } });
    await toolsA.context_compress.execute({ keep_recent: 5 }, mockContext());
    const expected = { providerID: "project-p", modelID: "project-m" };
    expect(clientA.session.create.mock.calls[0][0].body.model).toEqual(expected);
    expect(clientA.session.promptAsync.mock.calls[0][0].body.model).toEqual(expected);

    // No model known → the conditional spread omits `model` (agent's model routing applies).
    const bare = createPluginState();
    expect(bare.bestModel()).toBeUndefined();
    const clientB = makeClient();
    const toolsB = createCompressionTools(bare, { projectPath: "/test", client: clientB, compression: { agent: "general" } });
    await toolsB.context_compress.execute({ keep_recent: 5 }, mockContext());
    expect(clientB.session.create.mock.calls[0][0].body.model).toBeUndefined();
    expect(clientB.session.promptAsync.mock.calls[0][0].body.model).toBeUndefined();
  });

  it("context_compress falls back to empty-summary compression when the configured agent is unavailable", async () => {
    const state = createPluginState();
    const manyMessages = Array.from({ length: 20 }, (_, i) => ({
      info: { id: `m${i}`, role: i % 2 === 0 ? "user" : "assistant" },
      parts: [{ type: "text", text: `message ${i}` }],
    }));
    const client = {
      session: {
        messages: vi.fn().mockResolvedValue({ data: manyMessages }),
        create: vi.fn(),
        promptAsync: vi.fn(),
      },
      agent: { list: vi.fn().mockResolvedValue({ data: [{ id: "other-agent" }] }) }, // "general" absent
      tui: { showToast: vi.fn().mockResolvedValue(undefined) },
    };
    const tools = createCompressionTools(state, { projectPath: "/test", client, compression: { agent: "general" } });
    const result = await tools.context_compress.execute({ keep_recent: 5 }, mockContext());
    expect(JSON.stringify(result)).toContain("not available on this host");
    // No sub-session is spawned when the configured agent does not exist.
    expect(client.session.create).not.toHaveBeenCalled();
    expect(client.session.promptAsync).not.toHaveBeenCalled();
    // Empty-summary compression is scheduled instead.
    expect(state.consumeContentAwareCompression()).toEqual({ keepRecent: 5, summary: "" });
  });

  it("consumeContentAwareCompression returns undefined after consumption", () => {
    const state = createPluginState();
    state.requestContentAwareCompression({ keepRecent: 8, summary: "test" });
    state.consumeContentAwareCompression();
    expect(state.consumeContentAwareCompression()).toBeUndefined();
  });

  it("deep_expand restores CCR original content", async () => {
    const state = createPluginState();
    state.ccStore("h123", { hash: "h123", original: "THE ORIGINAL", compressed: "cap", createdAt: Date.now() });
    const tool = createDeepExpandTool(state);
    const hit = await tool.execute({ hash: "h123" }, mockContext());
    expect(JSON.stringify(hit)).toContain("THE ORIGINAL");
    const miss = await tool.execute({ hash: "nope" }, mockContext());
    expect(JSON.stringify(miss)).toContain("expired or hash not found");
  });
});
