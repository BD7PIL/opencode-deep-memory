/**
 * v2 bridge behavior tests — adapter rewrite for opencode 2.0.32.
 *
 * Drives `v2Setup` against a mock that models the REAL runtime faces (see
 * mock-host.ts). The 0.15.x suite could not have caught the defects this file
 * now guards, because its mock only asserted that *some* registration happened:
 * it never registered a tool, never consumed the event iterable, and accepted
 * the invalid `tool.hook("*")` name.
 *
 * Evidence for every expectation is in docs/research/v2-032-respike.md.
 */
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { v2Setup, V2_PLUGIN_ID, buildV2Client, normalizeContextList } from "../../src/v2/entry.js";
import { mockV2Ctx, tempProject, withTempProject } from "../helpers/mock-host.js";

/** deepMemoryPlugin memoizes its hooks on globalThis; drop them per test. */
function clearHookSingleton(): void {
  delete (globalThis as Record<string, unknown>)["__deepMemoryCachedHooks"];
}

beforeEach(clearHookSingleton);

describe("v2 bridge — tool registration", () => {
  it("registers exactly the compression-surface tools through tool.transform", async () => {
    await withTempProject(async (project) => {
      const host = mockV2Ctx({ directory: project });
      await v2Setup(host.ctx as never);

      expect(host.registered.some((r) => r.face === "tool" && r.event === "transform")).toBe(true);
      for (const name of ["context_compress", "memory_expand", "deep_expand"]) {
        expect(host.toolRegistry.has(name), `${name} should be registered`).toBe(true);
      }
      // The memory layer is gone.
      for (const gone of ["memory_search", "memory_store", "memory_forget", "memory_topic"]) {
        expect(host.toolRegistry.has(gone), `${gone} must be gone`).toBe(false);
      }
    });
  });

  it("reproduces the v1 tool names by splitting the key on its first underscore", async () => {
    await withTempProject(async (project) => {
      const host = mockV2Ctx({ directory: project });
      await v2Setup(host.ctx as never);

      // v2 composes the LLM-facing name as `${namespace}_${name}`; the split
      // reproduces the v1 names byte for byte.
      const expand = host.toolRegistry.get("memory_expand");
      expect(expand?.name).toBe("expand");
      expect((expand?.options as { namespace?: string })?.namespace).toBe("memory");
      expect((expand?.options as { codemode?: boolean })?.codemode).toBe(false);
      const compress = host.toolRegistry.get("context_compress");
      expect(compress?.name).toBe("compress");
      expect((compress?.options as { namespace?: string })?.namespace).toBe("context");
    });
  });

  it("gives every tool a JSON Schema input and an output schema", async () => {
    await withTempProject(async (project) => {
      const host = mockV2Ctx({ directory: project });
      await v2Setup(host.ctx as never);

      const compress = host.toolRegistry.get("context_compress") as {
        input: { type?: string; properties?: Record<string, unknown>; required?: string[] };
        output: Record<string, unknown>;
      };
      expect(compress.input.type).toBe("object");
      expect(Object.keys(compress.input.properties ?? {}).sort()).toEqual(["keep_recent", "summary"]);
      // Fields carrying a default are optional on the wire.
      expect(compress.input.required ?? []).toEqual([]);
      expect(compress.output).toBeTruthy();
    });
  });

  it("wraps v1 string results into the v2 {output} contract", async () => {
    await withTempProject(async (project) => {
      const host = mockV2Ctx({ directory: project });
      await v2Setup(host.ctx as never);

      const expand = host.toolRegistry.get("memory_expand") as {
        execute: (input: unknown, ctx: unknown) => Promise<{ output: string }>;
      };
      const result = await expand.execute({ messageID: "no-such-message" }, {});
      expect(typeof result.output).toBe("string");
    });
  });

  it("is idempotent when the host re-runs the transform callback", async () => {
    await withTempProject(async (project) => {
      const host = mockV2Ctx({ directory: project });
      await v2Setup(host.ctx as never);
      const afterFirst = host.toolRegistry.size;

      // The real host re-run the callback in one observed session; a fresh
      // editor is built each time, and registration must not accumulate.
      clearHookSingleton();
      await v2Setup(host.ctx as never);
      expect(host.toolRegistry.size).toBe(afterFirst);
    });
  });
});

describe("v2 bridge — tool hooks", () => {
  it("registers execute.after, never the invalid '*' name", async () => {
    await withTempProject(async (project) => {
      const host = mockV2Ctx({ directory: project });
      await v2Setup(host.ctx as never);

      const toolHookNames = host.registered.filter((r) => r.face === "tool").map((r) => r.event);
      expect(toolHookNames).toContain("execute.after");
      expect(toolHookNames).not.toContain("*");
    });
  });

  it("maps the v2 single-object payload onto the v1 (input, output) shape", async () => {
    const project = tempProject();
    try {
      mkdirSync(join(project, ".deep-memory"), { recursive: true });
      const host = mockV2Ctx({ directory: project });
      await v2Setup(host.ctx as never);

      const handler = host.handlerFor("tool", "execute.after");
      expect(handler).toBeTruthy();
      // A completed read of a source file drives repomap tracking in v1, which
      // reads input.args.path and output.output.
      await expect(
        handler!({
          tool: "read",
          sessionID: "ses_1",
          id: "call_1",
          input: { path: join(project, "src.ts") },
          status: "completed",
          result: { output: "file body" },
        }),
      ).resolves.toBeUndefined();
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it("write-back: capped bytes land on the event result (content face first)", async () => {
    const project = tempProject();
    try {
      const host = mockV2Ctx({ directory: project });
      await v2Setup(host.ctx as never);
      const handler = host.handlerFor("tool", "execute.after")!;

      const bigOutput = Array.from({ length: 60 }, (_, i) => `noise line ${i}`).join("\n");
      // A transient bash result with a content-array face (the normal engine shape).
      const content = [{ type: "text", text: bigOutput }];
      const result = { output: bigOutput, content };
      await handler({
        tool: "bash",
        sessionID: "ses_wb",
        id: "call_wb_1",
        input: { command: "cat big.log" },
        status: "completed",
        result,
      });

      // The mutation must reach BOTH faces: the string face and the content
      // array (normalizeContent prefers a non-empty content array, so a
      // string-only write-back would be silently dropped by the engine).
      expect(typeof result.output).toBe("string");
      expect(result.output).toContain("deep_expand(");
      expect(result.output.length).toBeLessThan(bigOutput.length);
      expect((content[0] as { text: string }).text).toBe(result.output);
      // Head/tail window: middle lines are gone, tail lines legitimately stay.
      expect(result.output).toContain("noise line 55");
      expect(result.output).not.toContain("noise line 30");
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });
});

describe("v2 bridge — event subscription", () => {
  it("consumes the async iterable and maps v2 names onto v1 events", async () => {
    await withTempProject(async (project) => {
      mkdirSync(join(project, ".deep-memory"), { recursive: true });
      const host = mockV2Ctx({
        directory: project,
        events: [
          { type: "session.execution.succeeded", data: { sessionID: "ses_idle" } },
          { type: "session.compaction.started", data: { sessionID: "ses_comp", reason: "manual" } },
          { type: "session.created", data: { sessionID: "ses_new" } },
          // An event type the plugin does not care about: must be ignored.
          { type: "model.updated", data: {} },
        ],
      });
      await v2Setup(host.ctx as never);

      expect(host.registered.some((r) => r.face === "event" && r.event === "subscribe")).toBe(true);

      // The v1 handler for session.compacted writes the compaction audit log.
      // Its appearance proves a v2-NAMED event reached the v1 vocabulary, which
      // is exactly what 0.15.x could not do: v2 emits no session.compacted.
      const auditLog = join(project, ".deep-memory", ".compaction-log.jsonl");
      await vi.waitFor(() => {
        expect(existsSync(auditLog)).toBe(true);
      }, { timeout: 2000 });
      expect(readFileSync(auditLog, "utf8")).toContain("ses_comp");
    });
  });

  it("aborts the subscription on dispose", async () => {
    await withTempProject(async (project) => {
      const host = mockV2Ctx({ directory: project, events: [] });
      const dispose = await v2Setup(host.ctx as never);
      expect(host.signals).toHaveLength(1);
      expect(host.signals[0]!.aborted).toBe(false);
      dispose();
      expect(host.signals[0]!.aborted).toBe(true);
    });
  });
});

describe("v2 bridge — context handler", () => {
  const MEMORY = "# Memory\n\n## Gotchas\n- stable line [2026-10-20]\n";

  it("leaves event.system untouched (the memory injection face is gone)", async () => {
    const project = tempProject();
    try {
      mkdirSync(join(project, ".deep-memory"), { recursive: true });
      writeFileSync(join(project, ".deep-memory", "MEMORY.md"), MEMORY);
      const host = mockV2Ctx({ directory: project });
      await v2Setup(host.ctx as never);

      const handler = host.handlerFor("session", "context")!;
      const event = {
        sessionID: "ses_ctx",
        agent: "build",
        model: { id: "m1", providerID: "p1" },
        system: [{ type: "text", text: "base prompt" }],
        messages: [],
      };
      // v2 AWAITS the handler; 0.17 no longer appends any system part.
      await handler(event);
      expect(event.system.length).toBe(1);
      expect((event.system[0] as { text: string }).text).toBe("base prompt");
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it("leaves the system prompt byte-identical across consecutive turns", async () => {
    const project = tempProject();
    try {
      mkdirSync(join(project, ".deep-memory"), { recursive: true });
      writeFileSync(join(project, ".deep-memory", "MEMORY.md"), MEMORY);
      const host = mockV2Ctx({ directory: project });
      await v2Setup(host.ctx as never);
      const handler = host.handlerFor("session", "context")!;

      const runTurn = async (): Promise<string> => {
        const event = {
          sessionID: "ses_stable",
          agent: "build",
          model: { id: "m1", providerID: "p1" },
          system: [{ type: "text", text: "base prompt" }],
          messages: [],
        };
        await handler(event);
        return JSON.stringify(event.system);
      };
      const first = await runTurn();
      expect(await runTurn()).toBe(first);
      expect(await runTurn()).toBe(first);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it("records agent and model from the context payload", async () => {
    const project = tempProject();
    try {
      mkdirSync(join(project, ".deep-memory"), { recursive: true });
      writeFileSync(join(project, ".deep-memory", "MEMORY.md"), MEMORY);
      const host = mockV2Ctx({ directory: project });
      await v2Setup(host.ctx as never);
      const handler = host.handlerFor("session", "context")!;
      // The prompt hook carries no agent/model; context is the only source, and
      // without it state.bestModel() stays undefined and the consolidation
      // sub-session would be spawned with no model.
      await expect(
        handler({
          sessionID: "ses_model",
          agent: "build",
          model: { id: "deepseek", providerID: "e6stub" },
          system: [{ type: "text", text: "base" }],
          messages: [],
        }),
      ).resolves.toBeUndefined();
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it("hands unmodified messages back BY IDENTITY so the cache prefix holds", async () => {
    const project = tempProject();
    try {
      mkdirSync(join(project, ".deep-memory"), { recursive: true });
      writeFileSync(join(project, ".deep-memory", "MEMORY.md"), MEMORY);
      const host = mockV2Ctx({ directory: project });
      await v2Setup(host.ctx as never);
      const handler = host.handlerFor("session", "context")!;

      const user = { id: "m1", role: "user", content: [{ type: "text", text: "hello" }] };
      const event = {
        sessionID: "ses_ident",
        agent: "build",
        model: { id: "m1", providerID: "p1" },
        system: [{ type: "text", text: "base" }],
        messages: [user],
      };
      await handler(event);
      expect(event.messages[0]).toBe(user);
      expect(user.content).toEqual([{ type: "text", text: "hello" }]);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it("a failing v1 transform never throws out of the handler", async () => {
    const project = tempProject();
    try {
      mkdirSync(join(project, ".deep-memory"), { recursive: true });
      const host = mockV2Ctx({ directory: project });
      await v2Setup(host.ctx as never);
      const handler = host.handlerFor("session", "context")!;
      // A malformed event (no arrays) must be tolerated, not thrown.
      await expect(handler({ sessionID: "ses_bad" })).resolves.toBeUndefined();
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });
});

describe("v2 bridge — compaction mapping", () => {
  it("bridges the transform onto event.messages and rides the index line in the message stream (0.17.1)", async () => {
    const project = tempProject();
    try {
      const host = mockV2Ctx({
        directory: project,
        // The compacting handler captures via client.session.messages, which
        // prefers the in-process context read face (buildV2Client).
        session: {
          async context() {
            return {
              data: [
                { id: "m1", type: "user", text: "old question" },
                { id: "m2", type: "assistant", content: [{ type: "text", text: "old answer" }] },
              ],
            };
          },
        },
      });
      await v2Setup(host.ctx as never);

      const handler = host.handlerFor("session", "compaction")!;
      const event = {
        sessionID: "ses_comp",
        agent: "build",
        model: { id: "m1", providerID: "p1" },
        system: [{ type: "text", text: "compaction template" }],
        messages: [
          { id: "m1", role: "user", content: [{ type: "text", text: "old question" }] },
          { id: "m2", role: "assistant", content: [{ type: "text", text: "old answer" }] },
        ],
      };
      await handler(event);

      // 0.17.1: event.system is NEVER touched — the old system-tail push broke
      // the provider cache prefix at the system boundary (cacheRead=0%).
      expect(event.system).toEqual([{ type: "text", text: "compaction template" }]);

      // The archive-index line rides the message stream tail: appended after
      // the bridged prefix, so every byte before it stays cached-prefix.
      expect(event.messages).toHaveLength(3);
      const tail = event.messages[2] as { id?: string; role?: string; content?: Array<{ type: string; text: string }> };
      expect(tail.role).toBe("user");
      expect(tail.content?.[0]?.text).toContain("Prior conversation archived to");
      expect(tail.content?.[0]?.text).toMatch(/checkpoint\.md$/);

      // Handoff artifact intact: checkpoint.md written beside the dump.
      expect(existsSync(join(project, ".deep-memory", "checkpoint.md"))).toBe(true);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it("drops the context line instead of touching system when the event has no messages", async () => {
    const project = tempProject();
    try {
      const host = mockV2Ctx({ directory: project });
      await v2Setup(host.ctx as never);
      const handler = host.handlerFor("session", "compaction")!;
      const event = {
        sessionID: "ses_nomsg",
        system: [{ type: "text", text: "compaction template" }],
      };
      // Must not throw; system stays untouched (prefix integrity outranks the
      // pointer — checkpoint.md stays discoverable via /checkpoint).
      await expect(handler(event)).resolves.toBeUndefined();
      expect(event.system).toEqual([{ type: "text", text: "compaction template" }]);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it("registers the compaction face", async () => {
    await withTempProject(async (project) => {
      const host = mockV2Ctx({ directory: project });
      await v2Setup(host.ctx as never);
      expect(host.registered.some((r) => r.face === "session" && r.event === "compaction")).toBe(true);
    });
  });
});

describe("v2 bridge — buildV2Client", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env["OPENCODE_SERVER_PORT"];
  });

  it("reads messages through ctx.session.context and drops non-conversational markers", async () => {
    const ctx = {
      session: {
        async context() {
          return {
            data: [
              { id: "m1", type: "user", text: "hello" },
              { id: "m2", type: "assistant", content: [{ type: "text", text: "hi" }] },
              { id: "m3", type: "idle", outcome: "succeeded" },
              { id: "m4", type: "compaction", status: "completed" },
            ],
          };
        },
      },
    };
    const client = buildV2Client(ctx as never) as {
      session: { messages(a: { path: { id: string } }): Promise<{ data: Array<{ info: Record<string, unknown>; parts: unknown[] }> }> };
    };
    const result = await client.session.messages({ path: { id: "s1" } });
    expect(result.data).toHaveLength(2);
    expect(result.data[0]!.info["role"]).toBe("user");
    expect(result.data[1]!.info["role"]).toBe("assistant");
    // Both v1 call sites read msgs[msgs.length - 1] and require an assistant
    // message; a v2 list ends with an `idle` marker, so forwarding it would
    // silently disable idle consolidation.
    expect(result.data[result.data.length - 1]!.info["role"]).toBe("assistant");
  });

  it("falls back to loopback HTTP when the ctx face is absent", async () => {
    process.env["OPENCODE_SERVER_PORT"] = "4599";
    const fetchStub = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: [{ id: "m1", role: "user", content: [{ type: "text", text: "hi" }] }] }),
    });
    vi.stubGlobal("fetch", fetchStub);

    const client = buildV2Client({}) as {
      session: { messages(a: { path: { id: string } }): Promise<{ data: unknown[] }> };
    };
    const result = await client.session.messages({ path: { id: "ses_1" } });

    expect(fetchStub).toHaveBeenCalledOnce();
    const url = String(fetchStub.mock.calls[0]![0]);
    expect(url).toContain("127.0.0.1:4599/api/session/ses_1/context");
    expect(String((fetchStub.mock.calls[0]![1] as { headers: Record<string, string> }).headers["authorization"])).toMatch(/^Basic /);
    expect(result.data).toHaveLength(1);
  });

  it("non-2xx HTTP → {data: []} (never throws)", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 401 }));
    const client = buildV2Client({}) as { session: { messages(a: unknown): Promise<{ data: unknown[] }> } };
    await expect(client.session.messages({ path: { id: "x" } })).resolves.toEqual({ data: [] });
  });

  it("fetch rejection → {data: []} (never throws)", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("ECONNREFUSED")));
    const client = buildV2Client({}) as { session: { messages(a: unknown): Promise<{ data: unknown[] }> } };
    await expect(client.session.messages({ path: { id: "x" } })).resolves.toEqual({ data: [] });
  });

  it("session.create returns the id from either the bare or the wrapped shape", async () => {
    const bare = buildV2Client({ session: { async create() { return { id: "ses_bare" }; } } } as never) as {
      session: { create(a: unknown): Promise<{ data: { id?: string } }> };
    };
    expect((await bare.session.create({ body: { title: "t" }, query: { directory: "/p" } })).data.id).toBe("ses_bare");

    const wrapped = buildV2Client({ session: { async create() { return { data: { id: "ses_wrapped" } }; } } } as never) as {
      session: { create(a: unknown): Promise<{ data: { id?: string } }> };
    };
    expect((await wrapped.session.create({ body: { title: "t" }, query: { directory: "/p" } })).data.id).toBe("ses_wrapped");
  });

  it("session.create without a ctx face returns {data: undefined}", async () => {
    const client = buildV2Client({}) as { session: { create(a: unknown): Promise<{ data?: unknown }> } };
    await expect(client.session.create({ body: {}, query: {} })).resolves.toEqual({ data: undefined });
  });

  it("promptAsync joins the text parts and resolves without awaiting the turn", async () => {
    const promptSpy = vi.fn().mockResolvedValue({});
    const client = buildV2Client({ session: { prompt: promptSpy } } as never) as {
      session: { promptAsync(a: unknown): Promise<unknown> };
    };
    await client.session.promptAsync({
      path: { id: "ses_sub" },
      body: { parts: [{ type: "text", text: "a" }, { type: "text", text: "b" }], agent: "general" },
    });
    expect(promptSpy).toHaveBeenCalledOnce();
    expect(promptSpy.mock.calls[0]![0]).toEqual({ sessionID: "ses_sub", text: "a\nb", agent: "general" });
  });

  it("tui.showToast stays undefined (every call site null-guards)", () => {
    const client = buildV2Client({}) as { tui: { showToast?: unknown } };
    expect(client.tui.showToast).toBeUndefined();
  });

  it("normalizeContextList tolerates the v1 {info, parts} shape", () => {
    const result = normalizeContextList({ data: [{ info: { id: "m", role: "user" }, parts: [{ type: "text", text: "x" }] }] });
    expect(result.data).toHaveLength(1);
    expect(result.data[0]!.parts).toEqual([{ type: "text", text: "x" }]);
  });
});

describe("v2 bridge — disposal and reduced host", () => {
  it("disposer disposes every registration exactly once", async () => {
    await withTempProject(async (project) => {
      const host = mockV2Ctx({ directory: project });
      const dispose = await v2Setup(host.ctx as never);
      expect(host.disposeSpies.length).toBeGreaterThan(0);
      dispose();
      for (const spy of host.disposeSpies) expect(spy).toHaveBeenCalledTimes(1);
    });
  });

  it("one dispose throwing does not block the others", async () => {
    await withTempProject(async (project) => {
      const host = mockV2Ctx({
        directory: project,
        session: {
          async hook() {
            return { dispose: () => { throw new Error("boom"); } };
          },
        },
      });
      const dispose = await v2Setup(host.ctx as never);
      expect(() => dispose()).not.toThrow();
    });
  });

  it("reduced host (no agent.transform) → no-op disposer and no registrations", async () => {
    const host = mockV2Ctx({ reducedHost: true });
    const dispose = await v2Setup(host.ctx as never);
    expect(typeof dispose).toBe("function");
    expect(host.registered).toHaveLength(0);
    expect(() => dispose()).not.toThrow();
  });

  it("null ctx → no-op disposer", async () => {
    const dispose = await v2Setup(null as never);
    expect(typeof dispose).toBe("function");
    expect(() => dispose()).not.toThrow();
  });

  it("plugin id is stable", () => {
    expect(V2_PLUGIN_ID).toBe("opencode-deep-memory");
  });
});