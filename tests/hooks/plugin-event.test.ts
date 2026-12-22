/**
 * v1 plugin event-handler branches (src/index.ts).
 *
 * The consolidation channel that used to exercise this handler is gone, so
 * these tests pin what remains: the location guard, the compaction branch
 * (pressure calibration + audit log + the 7-day .tool-outputs cleanup that
 * moved here), and the tolerate-everything contract for the other event types.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { deepMemoryPlugin } from "../../src/index.js";
import { buildV2Client } from "../../src/v2/entry.js";
import { withTempProject } from "../helpers/mock-host.js";

interface EventHooks {
  event: (i: { event: { type: string; properties?: Record<string, unknown> } }) => Promise<void>;
  tool: Record<string, unknown>;
}

async function buildHooks(project: string, client?: unknown): Promise<EventHooks> {
  delete (globalThis as Record<string, unknown>)["__deepMemoryCachedHooks"];
  return (await deepMemoryPlugin({
    directory: project,
    serverUrl: new URL("http://localhost:0"),
    client: client ?? buildV2Client({}),
  } as never)) as unknown as EventHooks;
}

describe("v1 event handler (0.17 surface)", () => {
  it("ignores events from a foreign locationDirectory", async () => {
    await withTempProject(async (project) => {
      const hooks = await buildHooks(project);
      await expect(
        hooks.event({ event: { type: "session.compacted", properties: { sessionID: "s-x", locationDirectory: "/elsewhere" } } }),
      ).resolves.toBeUndefined();
      expect(fs.existsSync(path.join(project, ".deep-memory", ".compaction-log.jsonl"))).toBe(false);
    });
  });

  it("session.compacted writes the audit log and prunes old .tool-outputs (G5)", async () => {
    await withTempProject(async (project) => {
      const hooks = await buildHooks(project);
      const dumpDir = path.join(project, ".deep-memory", ".tool-outputs");
      fs.mkdirSync(dumpDir, { recursive: true });
      const stale = path.join(dumpDir, "bash-stale.txt");
      const fresh = path.join(dumpDir, "bash-fresh.txt");
      fs.writeFileSync(stale, "old");
      fs.writeFileSync(fresh, "new");
      const old = Date.now() - 8 * 24 * 60 * 60 * 1000;
      fs.utimesSync(stale, new Date(old), new Date(old));

      await hooks.event({ event: { type: "session.compacted", properties: { sessionID: "s-1" } } });

      const audit = path.join(project, ".deep-memory", ".compaction-log.jsonl");
      expect(fs.existsSync(audit)).toBe(true);
      expect(fs.readFileSync(audit, "utf8")).toContain("s-1");
      expect(fs.existsSync(stale)).toBe(false);
      expect(fs.existsSync(fresh)).toBe(true);
    });
  });

  it("session.created returns early and writes nothing", async () => {
    await withTempProject(async (project) => {
      const hooks = await buildHooks(project);
      await expect(hooks.event({ event: { type: "session.created", properties: { sessionID: "s-new" } } })).resolves.toBeUndefined();
      expect(fs.existsSync(path.join(project, ".deep-memory", ".compaction-log.jsonl"))).toBe(false);
    });
  });

  it("session.error and session.deleted are tolerated (never throw)", async () => {
    await withTempProject(async (project) => {
      const hooks = await buildHooks(project);
      await expect(hooks.event({ event: { type: "session.error", properties: { sessionID: "s-err", error: new Error("boom") } } })).resolves.toBeUndefined();
      await expect(hooks.event({ event: { type: "session.deleted", properties: { info: { id: "s-err" } } } })).resolves.toBeUndefined();
      await expect(hooks.event({ event: { type: "session.deleted", properties: {} } })).resolves.toBeUndefined();
    });
  });

  it("config.get outcomes never break the build (resolved model / rejection / sync throw)", async () => {
    await withTempProject(async (project) => {
      const resolveModel = await buildHooks(project, {
        config: { get: async () => ({ data: { model: "prov/model-x" } }) },
      });
      expect(typeof resolveModel.event).toBe("function");

      const reject = await buildHooks(project, {
        config: { get: async () => { throw new Error("async boom"); } },
      });
      expect(typeof reject.event).toBe("function");

      const syncThrow = await buildHooks(project, {
        config: { get: () => { throw new Error("sync boom"); } },
      });
      expect(typeof syncThrow.event).toBe("function");
    });
  });
});
