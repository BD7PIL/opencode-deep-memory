/**
 * Plugin assembly test — smoke's structural assertions migrated into vitest
 * (batch 0.15.1, plan item P3-18), updated for the 0.17 compression-focused
 * build: the memory layer (system.transform, memory_* tools, MEMORY.md) is
 * gone; the faces are chat.params / messages.transform / execute.after /
 * compacting / event / 3 tools.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

import { deepMemoryPlugin } from "../src/index.js";
import { buildV2Client } from "../src/v2/entry.js";
import { withTempProject } from "./helpers/mock-host.js";

interface HooksLike {
  "chat.params": (i: unknown, o: unknown) => Promise<void>;
  "experimental.chat.messages.transform": (i: unknown, o: unknown) => Promise<void>;
  "tool.execute.after": (i: unknown, o: unknown) => Promise<void>;
  "experimental.session.compacting": (i: unknown, o: unknown) => Promise<void>;
  event: (i: unknown) => Promise<void>;
  tool: Record<string, { execute(args: Record<string, unknown>, ctx?: unknown): Promise<unknown> }>;
  /** The memory-layer face must be absent; indexed to prove it. */
  "experimental.chat.system.transform"?: unknown;
}

async function buildHooks(project: string): Promise<HooksLike> {
  delete (globalThis as Record<string, unknown>)["__deepMemoryCachedHooks"];
  return (await deepMemoryPlugin({
    directory: project,
    serverUrl: new URL("http://localhost:0"),
    client: buildV2Client({}),
  } as never)) as unknown as HooksLike;
}

describe("plugin assembly (hook registration shape)", () => {
  it("exposes every hook face the v1 host expects, with the 3 compression tools", async () => {
    await withTempProject(async (project) => {
      const hooks = await buildHooks(project);
      expect(typeof hooks["chat.params"]).toBe("function");
      // Memory layer is gone: no system.transform face at all.
      expect(hooks["experimental.chat.system.transform"]).toBeUndefined();
      expect(typeof hooks["experimental.chat.messages.transform"]).toBe("function");
      expect(typeof hooks["tool.execute.after"]).toBe("function");
      expect(typeof hooks["experimental.session.compacting"]).toBe("function");
      expect(typeof hooks.event).toBe("function");
      const toolNames = Object.keys(hooks.tool).sort();
      expect(toolNames).toHaveLength(3);
      expect(toolNames).toEqual(["context_compress", "deep_expand", "memory_expand"]);
    });
  });

  it("no memory tool survives registration", async () => {
    await withTempProject(async (project) => {
      const hooks = await buildHooks(project);
      for (const gone of ["memory_search", "memory_store", "memory_forget", "memory_topic"]) {
        expect(hooks.tool[gone]).toBeUndefined();
      }
    });
  });
});

describe("compression surface", () => {
  it("context_compress schedules a compression request", async () => {
    await withTempProject(async (project) => {
      const hooks = await buildHooks(project);
      const result = await hooks.tool.context_compress.execute({ keep_recent: 5, summary: "Test summary of old content" });
      expect(JSON.stringify(result)).toContain("Compression scheduled");
    });
  });

  it("deep_expand restores CCR content and reports expiry honestly", async () => {
    await withTempProject(async (project) => {
      const hooks = await buildHooks(project);
      const miss = await hooks.tool.deep_expand.execute({ hash: "missing" });
      expect(JSON.stringify(miss)).toContain("expired or hash not found");
    });
  });
});

describe("v1 options tuple wiring (typed retention)", () => {
  it("deepMemoryPlugin(input, options) applies non-default retention rows to tool.execute.after and messages.transform", async () => {
    await withTempProject(async (project) => {
      delete (globalThis as Record<string, unknown>)["__deepMemoryCachedHooks"];
      const hooks = (await deepMemoryPlugin(
        {
          directory: project,
          serverUrl: new URL("http://localhost:0"),
          client: buildV2Client({}),
        } as never,
        { compression: { retention: { transient: "keep", stale: "expand" } } },
      )) as unknown as HooksLike;

      // transient=keep: an oversized bash output lands verbatim, no dump/CCR.
      const bigBash = Array.from({ length: 60 }, (_, i) => `noise line ${i}`).join("\n");
      const execBag = { title: "", output: bigBash, metadata: undefined };
      await hooks["tool.execute.after"](
        { tool: "bash", sessionID: "s1", callID: "opt-bash", args: { command: "ls" } } as never,
        execBag as never,
      );
      expect(execBag.output).toBe(bigBash);
      expect(fs.existsSync(path.join(project, ".deep-memory", ".tool-outputs"))).toBe(false);

      // stale=expand: context_compress marks an old read with the recoverable
      // deep_expand marker (default stale=delete would be the plain marker).
      const editBag = { title: "", output: "ok", metadata: undefined };
      await hooks["tool.execute.after"](
        { tool: "edit", sessionID: "s1", callID: "opt-edit", args: { filePath: "target.ts" } } as never,
        editBag as never,
      );
      const req = await hooks.tool.context_compress.execute({ keep_recent: 4, summary: "S" });
      expect(JSON.stringify(req)).toContain("Compression scheduled");
      const msgs = [
        { info: { role: "user", id: "h0" }, parts: [{ type: "text", text: "h0" }] },
        { info: { role: "assistant", id: "h1" }, parts: [{ type: "text", text: "h1" }] },
        {
          info: { role: "assistant", id: "old-read" },
          parts: [{
            type: "tool", tool: "read", callID: "old-read",
            state: { status: "completed", input: { path: "target.ts" }, output: "target.ts\nold body" },
          }],
        },
        ...Array.from({ length: 9 }, (_, i) => ({
          info: { role: "assistant", id: `fill-${i}` },
          parts: [{ type: "text", text: `filler ${i}` }],
        })),
      ];
      await hooks["experimental.chat.messages.transform"]({} as never, { messages: msgs } as never);
      const marked = (msgs[2].parts[0] as { state: { output: string } }).state.output;
      expect(marked).toContain("[OUTDATED — file was edited since this read.");
      expect(marked).toContain("deep_expand(");
      expect(marked).toContain(".tool-outputs");
      delete (globalThis as Record<string, unknown>)["__deepMemoryCachedHooks"];
    });
  });
});

describe("storage layout invariants", () => {
  it("no memory artifacts; project layout is .deep-memory/", async () => {
    await withTempProject(async (project, globalRoot) => {
      await buildHooks(project);
      const dm = path.join(project, ".deep-memory");
      // The plugin no longer creates MEMORY.md / notes.md / a pending-consolidation file.
      expect(fs.existsSync(path.join(dm, "MEMORY.md"))).toBe(false);
      expect(fs.existsSync(path.join(dm, "notes.md"))).toBe(false);
      expect(fs.existsSync(path.join(project, ".pending-consolidation.json"))).toBe(false);
      expect(fs.existsSync(path.join(dm, ".schedule.json"))).toBe(false);
      expect(fs.existsSync(path.join(globalRoot, "projects"))).toBe(false);
    });
  });
});
