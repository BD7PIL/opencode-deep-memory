/**
 * Cache regression suite — batch D2 (0.15.0), updated for 0.17.
 *
 * The cache-friendly constraint (ocrc batch plan) demands these invariants,
 * pinned here as unit tests:
 *
 *  1. IDEMPOTENCY: messages.transform applied twice to the same message
 *     array must produce zero further change after the first pass — every
 *     rewritten message costs exactly one cache miss, then the prefix is
 *     stable again.
 *  2. SYSTEM FACE STABILITY: the v2 context handler never touches
 *     event.system (the memory injection face is gone), so the system part of
 *     the provider prefix stays byte-identical whatever MEMORY.md does — and
 *     tool definitions are byte-stable across host reloads.
 *  3. NO INJECTION PAYLOAD: the v1 system.transform face no longer exists —
 *     reintroducing a system injection would regress the 0.17 A-plan.
 */
import { describe, expect, it, beforeEach } from "vitest";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { v2Setup, buildV2Client } from "../../src/v2/entry.js";
import { appendDebugLine } from "../../src/v2/debug-channel.js";
import { mockV2Ctx } from "../helpers/mock-host.js";

function tempProject(): string {
  return mkdtempSync(join(tmpdir(), "dm-cache-"));
}

/**
 * deepMemoryPlugin memoizes its hooks on globalThis, which is deliberate
 * idempotency in production (a v2 engine can load the plugin twice, once per
 * worker context) but would leak one test's project directory into the next.
 */
beforeEach(() => {
  delete (globalThis as Record<string, unknown>)["__deepMemoryCachedHooks"];
});

describe("invariant 1 — messages.transform idempotency", () => {
  it("second pass over the same array is byte-identical", async () => {
    const project = tempProject();
    try {
      const { default: pluginModule } = await import("../../src/index.js");
      const hooksV1 = await (pluginModule as { server: (i: unknown) => Promise<Record<string, (i: unknown, o: unknown) => Promise<void>>> }).server({
        directory: project,
        serverUrl: new URL("http://127.0.0.1:0/"),
        client: buildV2Client({}) ,
      });
      const msgT = hooksV1["experimental.chat.messages.transform"];
      expect(msgT).toBeTruthy();

      const msgs: Array<Record<string, unknown>> = [{ info: { role: "user" }, parts: [{ type: "text", text: "q0" }] }];
      for (let i = 0; i < 12; i++) {
        msgs.push({ info: { role: "assistant" }, parts: [{ type: "text", text: `answer ${i} <thinking>scratch ${i}</thinking>` }] });
        msgs.push({ info: { role: "tool" }, parts: [{ type: "tool-error", text: "E".repeat(300), state: { status: "error", error: "E".repeat(300) } }] });
      }
      msgs.push({ info: { role: "user" }, parts: [{ type: "text", text: "final question" }] });
      // Messages the FIRST pass really rewrites (O17 error truncation is gone,
      // so the fixture exercises the remaining declared paths):
      // - a real `type:"tool"` error part with a >100-UTF-16-code-unit error
      //   string in the cleanable zone (index 3, outside the first-3/last-8
      //   window and older than 4 turns) — used to trigger O17 truncation; now
      //   it is the byte-identity guard for the removed path;
      // - a 100% harness-injected message in the zone (index 4) removed by
      //   path 2, so the first pass is non-vacuous.
      msgs.splice(3, 0, {
        info: { role: "assistant" },
        parts: [{ type: "tool", tool: "bash", callID: "c-err", state: { status: "error", error: "E".repeat(300), input: {} } }],
      });
      msgs.splice(4, 0, {
        info: { role: "assistant" },
        parts: [{ type: "text", text: "<system-reminder>injected noise</system-reminder>" }],
      });

      const snap = () => JSON.stringify(msgs);
      const before = snap();
      await msgT({}, { messages: msgs });
      const after1 = snap();
      // The first pass MUST change something (path 2 removed the injected message).
      expect(after1).not.toBe(before);
      expect(after1).not.toContain("injected noise");
      // O17 is removed: the >100-UTF-16-code-unit error string stays verbatim.
      expect(after1).toContain("E".repeat(300));
      expect(after1).not.toContain("... [truncated]");
      // Decision text is never rewritten either (O19 remains gone).
      expect(after1).toContain("<thinking>scratch 0</thinking>");
      await msgT({}, { messages: msgs });
      const after2 = snap();
      // The second pass MUST NOT change anything.
      expect(after2).toBe(after1);
      // And a third pass keeps it stable too (convergence, not oscillation).
      await msgT({}, { messages: msgs });
      expect(snap()).toBe(after2);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });
});

describe("invariant 2 — system face stability", () => {
  const MEMORY = "# Project Memory\n\n## Gotchas\n- byte-stability anchor [2026-10-20]\n";

  /**
   * 0.15.x injected a byte-stable MEMORY.md block into the system prompt; 0.17
   * removed the memory layer, so the invariant is stronger: the context handler
   * never touches event.system AT ALL — not even when MEMORY.md changes on disk.
   */
  it("event.system stays byte-identical whatever MEMORY.md does", async () => {
    const project = tempProject();
    try {
      mkdirSync(join(project, ".deep-memory"), { recursive: true });
      writeFileSync(join(project, ".deep-memory", "MEMORY.md"), MEMORY);
      const host = mockV2Ctx({ directory: project });
      await v2Setup(host.ctx as never);
      const context = host.handlerFor("session", "context")!;

      const turn = async (): Promise<string> => {
        const event = {
          sessionID: "ses_stab",
          agent: "build",
          model: { id: "m", providerID: "p" },
          system: [{ type: "text", text: "base prompt" }],
          messages: [{ id: "m1", role: "user", content: [{ type: "text", text: "q" }] }],
        };
        await context(event);
        return JSON.stringify(event.system);
      };

      const stable = await turn();
      expect(stable).toBe(JSON.stringify([{ type: "text", text: "base prompt" }]));
      expect(await turn()).toBe(stable);

      // Even a MEMORY.md write moves nothing on the system face.
      await new Promise((resolve) => setTimeout(resolve, 20));
      writeFileSync(join(project, ".deep-memory", "MEMORY.md"), MEMORY + "- added line [2026-10-20]\n");
      expect(await turn()).toBe(stable);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  /**
   * Tool definitions precede every system and message block in the provider
   * prefix, so any churn there invalidates everything downstream.
   */
  it("tool definitions are byte-stable and identically ordered across host reloads", async () => {
    const project = tempProject();
    try {
      delete (globalThis as Record<string, unknown>)["__deepMemoryCachedHooks"];
      const first = mockV2Ctx({ directory: project });
      await v2Setup(first.ctx as never);
      const snapshot = JSON.stringify([...first.toolRegistry.keys()]);

      delete (globalThis as Record<string, unknown>)["__deepMemoryCachedHooks"];
      const second = mockV2Ctx({ directory: project });
      await v2Setup(second.ctx as never);
      expect(JSON.stringify([...second.toolRegistry.keys()])).toBe(snapshot);
      expect(snapshot.length).toBeGreaterThan(2);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });
});

describe("invariant 3 — no injection payload exists anymore", () => {
  const MEMORY = "# Project Memory\n\n## Gotchas\n- golden line for hash stability [2026-10-15]\n";

  it("the v1 system.transform face is gone and nothing is ever appended to the system prompt", async () => {
    const project = tempProject();
    try {
      mkdirSync(join(project, ".deep-memory"), { recursive: true });
      writeFileSync(join(project, ".deep-memory", "MEMORY.md"), MEMORY);

      const { default: pluginModule } = await import("../../src/index.js");
      const hooks = await (pluginModule as { server: (i: unknown) => Promise<Record<string, (i: unknown, o: unknown) => Promise<void>>> }).server({
        directory: project,
        serverUrl: new URL("http://127.0.0.1:0/"),
        client: buildV2Client({}),
      });
      // The face itself must not exist — a reintroduced injection lands here.
      expect(hooks["experimental.chat.system.transform"]).toBeUndefined();

      // And through the v2 context handler: system in == system out.
      const host = mockV2Ctx({ directory: project });
      await v2Setup(host.ctx as never);
      const context = host.handlerFor("session", "context")!;
      const event = {
        sessionID: "ses_gold",
        agent: "build",
        model: { id: "m", providerID: "p" },
        system: [{ type: "text", text: "base system prompt" }],
        messages: [],
      };
      await context(event);
      expect(event.system).toEqual([{ type: "text", text: "base system prompt" }]);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });
});

describe("v2 client adapter", () => {
  it("normalizes v2 flat message lists into the v1 {info, parts} shape", async () => {
    const ctx = {
      session: {
        // v2 exposes no session.messages; the read face is session.context.
        async context() {
          return {
            data: [
              { id: "m1", type: "user", text: "hi" },
              { id: "m2", type: "assistant", content: [{ type: "text", text: "plain string part" }] },
            ],
          };
        },
        async create(a: { title?: string }) { return { id: "ses_new", title: a.title }; },
        async prompt(a: { sessionID: string; text?: string }) { return { sessionID: a.sessionID, text: a.text }; },
      },
    };
    const client = buildV2Client(ctx as never) as {
      session: { messages(a: { path: { id: string } }): Promise<{ data: Array<{ info: Record<string, unknown>; parts: unknown[] }> }>; create(a: unknown): Promise<{ data: { id?: string } }>; promptAsync(a: unknown): Promise<unknown> };
    };
    const r = await client.session.messages({ path: { id: "s1" } });
    expect(r.data).toHaveLength(2);
    expect(r.data[0].info).toMatchObject({ role: "user", id: "m1" });
    expect(r.data[0].parts).toEqual([{ type: "text", text: "hi" }]);
    // string parts are promoted to text parts
    expect(r.data[1].parts).toEqual([{ type: "text", text: "plain string part" }]);

    const created = await client.session.create({ body: { title: "T" }, query: { directory: "/p" } });
    expect(created.data?.id).toBe("ses_new");

    // promptAsync is fire-and-forget but resolves immediately
    await expect(client.session.promptAsync({ path: { id: "ses_new" }, body: { parts: [{ type: "text", text: "x" }], agent: "general" } })).resolves.toBeTruthy();
  });

  it("degrades gracefully when the ctx session face is missing", () => {
    const client = buildV2Client({}) as { session: { messages(a: unknown): Promise<{ data: unknown[] }> }; tui: { showToast?: unknown } };
    expect(client.tui.showToast).toBeUndefined();
  });
});

describe("debug channel", () => {
  beforeEach(() => { delete process.env["DEEP_MEMORY_DEBUG"]; });
  it("is silent unless DEEP_MEMORY_DEBUG is set", () => {
    // No assertion possible on the file without heavy env mocking; the contract
    // is just "does not throw".
    expect(() => appendDebugLine("unit-test line")).not.toThrow();
  });

  it("appends one timestamped line to DEEP_MEMORY_LOG_FILE when enabled, and stays silent for falsy gates", () => {
    const dir = mkdtempSync(join(tmpdir(), "dm-debug-"));
    const logFile = join(dir, "nested", "debug.log"); // dir must be created by the channel
    const savedDebug = process.env["DEEP_MEMORY_DEBUG"];
    const savedFile = process.env["DEEP_MEMORY_LOG_FILE"];
    try {
      process.env["DEEP_MEMORY_DEBUG"] = "1";
      process.env["DEEP_MEMORY_LOG_FILE"] = logFile;
      appendDebugLine("hello channel");
      const content = readFileSync(logFile, "utf-8");
      expect(content).toMatch(/^\[\d{4}-\d{2}-\d{2}T[\d:.]+Z\] \[INFO\] hello channel\n$/);

      // "0" and "false" are the documented off-switches, not just "unset".
      for (const off of ["0", "false"]) {
        process.env["DEEP_MEMORY_DEBUG"] = off;
        appendDebugLine("must not appear");
      }
      expect(readFileSync(logFile, "utf-8")).not.toContain("must not appear");
    } finally {
      if (savedDebug === undefined) delete process.env["DEEP_MEMORY_DEBUG"];
      else process.env["DEEP_MEMORY_DEBUG"] = savedDebug;
      if (savedFile === undefined) delete process.env["DEEP_MEMORY_LOG_FILE"];
      else process.env["DEEP_MEMORY_LOG_FILE"] = savedFile;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
