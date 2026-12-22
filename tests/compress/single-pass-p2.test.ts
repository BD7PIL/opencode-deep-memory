/**
 * Per-turn pruning boundary tests (0.17 D2 ② + typed retention D2 ①).
 *
 * Boundary: singlePassCompress may only clean OLD TOOL RESULTS and OLD ERROR
 * DETAILS. Assistant text is decision text and is never rewritten (the former
 * compressAssistantText line filter is gone). The protected tail is
 * byte-inviolate — error purge no longer reaches into it. Duplicate marking is
 * gated by the typed retention table. Output CAPPING is not here at all
 * (类盲帽收编): every cap fires once at capture time (tool.execute.after), and
 * the 10-turn simulation below pins that mid-history bytes never change.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { singlePassCompress } from "../../src/compress/single-pass.js";
import { computeProtectedTail } from "../../src/compress/index.js";
import { createToolExecuteAfterHandler } from "../../src/hooks/tool-execute-after.js";
import { COMPRESSION_DEFAULTS, type RetentionConfig } from "../../src/shared/compression-config.js";
import { createPluginState } from "../../src/hooks/shared-state.js";

interface Message {
  info: { role: string };
  parts: unknown[];
}

const HEADING = "## Important Heading";
const BULLET_LINES = Array.from({ length: 30 }, (_, i) => `- bullet point ${i} that is long enough to be meaningful`).join("\n");
const PROSE_LINES = Array.from({ length: 30 }, (_, i) => `This is prose paragraph ${i} that fills space.`).join("\n");

function makeAssistantText(text: string): Message {
  return {
    info: { role: "assistant" },
    parts: [{ type: "text", text }],
  };
}

function toolMsg(tool: string, output: string, opts?: { status?: string; error?: string; input?: Record<string, unknown> }): Message {
  const state: Record<string, unknown> = opts?.status === "error"
    ? { status: "error", error: opts.error, input: opts.input ?? {} }
    : { status: "completed", input: opts?.input ?? {}, output };
  return {
    info: { role: "assistant" },
    parts: [{ type: "tool", tool, callID: `c-${Math.random().toString(36).slice(2, 8)}`, state }],
  };
}

/** head(2) + target zone; protectedTail=100 keeps everything in the cleanable zone. */
function frame(...targets: Message[]): Message[] {
  return [
    { info: { role: "user" }, parts: [{ type: "text", text: "q0" }] },
    { info: { role: "user" }, parts: [{ type: "text", text: "q1" }] },
    ...targets,
  ];
}

describe("boundary: decision text is never rewritten", () => {
  it("assistant prose, bullets and headings survive byte-identical (compressAssistantText is gone)", () => {
    const state = createPluginState();
    const text = `${HEADING}\n${BULLET_LINES}\n${PROSE_LINES}`;
    const messages = frame(makeAssistantText(text));

    singlePassCompress(messages as never, state, 100);

    const out = (messages[2].parts[0] as Record<string, unknown>)["text"] as string;
    expect(out).toBe(text);
  });
});

describe("boundary: old error details", () => {
  it("purges verbose input fields of OLD errors but keeps the error string and identifying inputs", () => {
    const state = createPluginState();
    const long = frame(
      toolMsg("shell", "", { status: "error", error: "ENOENT: no such file", input: { command: "ls /x", verboseDump: "y".repeat(500) } }),
    );
    // Pad AFTER the error so its age (totalMessages - index) clears the 4-turn threshold.
    for (let i = 0; i < 6; i++) long.push(makeAssistantText(`pad ${i}`));

    singlePassCompress(long as never, state, 100);

    const errPart = (long[2].parts[0] as Record<string, unknown>)["state"] as Record<string, unknown>;
    expect(errPart["error"]).toBe("ENOENT: no such file");
    expect((errPart["input"] as Record<string, unknown>)["command"]).toBe("ls /x");
    expect((errPart["input"] as Record<string, unknown>)["verboseDump"]).toBeUndefined();
  });

  it("keeps every identifying input of the engine's BUILT-IN tools — ENGINE-REAL key shapes (opencode 1.18.31)", () => {
    // Keys verified against the installed engine binary's tool schemas:
    // read={filePath,offset?,limit?} (byte 101036180),
    // task={description,prompt,subagent_type,task_id?,command?,background?}
    //   (Ms = Struct({...ai, background?: Boolean}) @byte 101048290;
    //    background is a run parameter → dropped like bash timeout),
    // bash={command,timeout?,workdir?}, grep={pattern,path?,include?},
    // lsp={operation,filePath,line,character,query?} (byte 101065998),
    // apply_patch={patchText} (byte 101076860; protected — see the
    // PROTECTED_TOOLS test below, so purge never runs for it).
    // The engine sends snake_case subagent_type — camelCase never arrives.
    // Tools outside this face keep only their error string (next test).
    const state = createPluginState();
    const messages = frame(
      toolMsg("webfetch", "", { status: "error", error: "HTTP 404", input: { url: "https://example.com/api", timeout: 30000, verboseDump: "y".repeat(500) } }),
      toolMsg("grep", "", { status: "error", error: "regex backtrace limit", input: { pattern: "foo.*bar", path: "src/", include: "*.ts", verboseDump: "y".repeat(500) } }),
      toolMsg("task", "", { status: "error", error: "subagent crashed", input: { description: "auth recon", prompt: "explore auth flow", subagent_type: "explore", task_id: "task-9", command: "launch auth recon", background: true, verboseDump: "y".repeat(500) } }),
      toolMsg("bash", "", { status: "error", error: "exit 1", input: { command: "rg foo .", workdir: "D:/w", timeout: 30000, verboseDump: "y".repeat(500) } }),
      toolMsg("read", "", { status: "error", error: "file not found", input: { filePath: "src/auth.ts", offset: 4000, limit: 100, verboseDump: "y".repeat(500) } }),
      toolMsg("search", "", { status: "error", error: "index offline", input: { query: "auth flow", verboseDump: "y".repeat(500) } }),
      toolMsg("lsp", "", { status: "error", error: "no LSP server", input: { operation: "goToDefinition", filePath: "src/a.ts", line: 12, character: 7, query: "foo", verboseDump: "y".repeat(500) } }),
    );
    // Pad AFTER the errors so their age clears the 4-turn threshold.
    for (let i = 0; i < 6; i++) messages.push(makeAssistantText(`pad ${i}`));

    singlePassCompress(messages as never, state, 100);

    const inputs = [2, 3, 4, 5, 6, 7, 8].map((idx) =>
      ((messages[idx].parts[0] as Record<string, unknown>)["state"] as Record<string, unknown>)["input"] as Record<string, unknown>,
    );
    // webfetch: the url is the identifying input and survives.
    expect(inputs[0]["url"]).toBe("https://example.com/api");
    expect(inputs[0]["timeout"]).toBeUndefined();
    expect(inputs[0]["verboseDump"]).toBeUndefined();
    // grep: pattern + path + include survive; dumps do not.
    expect(inputs[1]["pattern"]).toBe("foo.*bar");
    expect(inputs[1]["path"]).toBe("src/");
    expect(inputs[1]["include"]).toBe("*.ts");
    expect(inputs[1]["verboseDump"]).toBeUndefined();
    // task: prompt / description / subagent_type / task_id / command survive;
    // background (run parameter, not identifying) and dumps are dropped.
    expect(inputs[2]["prompt"]).toBe("explore auth flow");
    expect(inputs[2]["description"]).toBe("auth recon");
    expect(inputs[2]["subagent_type"]).toBe("explore");
    expect(inputs[2]["task_id"]).toBe("task-9");
    expect(inputs[2]["command"]).toBe("launch auth recon");
    expect(inputs[2]["background"]).toBeUndefined();
    expect(inputs[2]["verboseDump"]).toBeUndefined();
    // bash: command + workdir survive; timeout and dumps do not.
    expect(inputs[3]["command"]).toBe("rg foo .");
    expect(inputs[3]["workdir"]).toBe("D:/w");
    expect(inputs[3]["timeout"]).toBeUndefined();
    expect(inputs[3]["verboseDump"]).toBeUndefined();
    // read: filePath + offset + limit (engine schema: {filePath, offset?,
    // limit?} @byte 101036180) survive; dumps do not.
    expect(inputs[4]["filePath"]).toBe("src/auth.ts");
    expect(inputs[4]["offset"]).toBe(4000);
    expect(inputs[4]["limit"]).toBe(100);
    expect(inputs[4]["verboseDump"]).toBeUndefined();
    // search: query survives.
    expect(inputs[5]["query"]).toBe("auth flow");
    expect(inputs[5]["verboseDump"]).toBeUndefined();
    // lsp: operation + filePath + line + character + query survive.
    expect(inputs[6]["operation"]).toBe("goToDefinition");
    expect(inputs[6]["filePath"]).toBe("src/a.ts");
    expect(inputs[6]["line"]).toBe(12);
    expect(inputs[6]["character"]).toBe(7);
    expect(inputs[6]["query"]).toBe("foo");
    expect(inputs[6]["verboseDump"]).toBeUndefined();
    // The error strings themselves are never touched.
    expect(((messages[2].parts[0] as Record<string, unknown>)["state"] as Record<string, unknown>)["error"]).toBe("HTTP 404");
  });

  it("MCP resource tools keep server/uri identifying inputs (read_mcp_resource / list_mcp_resources)", () => {
    // Engine built-ins registered by opencode 1.18.31:
    //   read_mcp_resource {server, uri} @byte ~100943570
    //   list_mcp_resources / list_mcp_resource_templates {server?} @byte ~100939946
    const state = createPluginState();
    const messages = frame(
      toolMsg("read_mcp_resource", "", { status: "error", error: "resource not found", input: { server: "files", uri: "file:///tmp/a", verboseDump: "y".repeat(500) } }),
      toolMsg("list_mcp_resources", "", { status: "error", error: "server down", input: { server: "files", verboseDump: "y".repeat(500) } }),
    );
    for (let i = 0; i < 6; i++) messages.push(makeAssistantText(`pad ${i}`));
    singlePassCompress(messages as never, state, 100);
    const readInput = (((messages[2].parts[0] as Record<string, unknown>)["state"] as Record<string, unknown>)["input"] as Record<string, unknown>);
    expect(readInput["server"]).toBe("files");
    expect(readInput["uri"]).toBe("file:///tmp/a");
    expect(readInput["verboseDump"]).toBeUndefined();
    const listInput = (((messages[3].parts[0] as Record<string, unknown>)["state"] as Record<string, unknown>)["input"] as Record<string, unknown>);
    expect(listInput["server"]).toBe("files");
    expect(listInput["verboseDump"]).toBeUndefined();
  });

  it("invalid built-in error keeps {tool, error} identifying inputs (always-registered validation-error tool)", () => {
    // opencode 1.18.31 builtin `invalid` schema @byte 101062827: {tool: String, error: String}.
    // Its tool part can carry status:"error" on engine interruption; purging
    // both keys erased the rejected tool name and the validation error.
    const state = createPluginState();
    const messages = frame(
      toolMsg("invalid", "", {
        status: "error",
        error: "invalid tool call",
        input: {
          tool: "websearch",
          error: "query: expected string received number",
          verboseDump: "y".repeat(500),
        },
      }),
    );
    for (let i = 0; i < 6; i++) messages.push(makeAssistantText(`pad ${i}`));
    singlePassCompress(messages as never, state, 100);
    const st = (messages[2].parts[0] as Record<string, unknown>)["state"] as Record<string, unknown>;
    expect(st["input"]).toEqual({
      tool: "websearch",
      error: "query: expected string received number",
    });
  });

  it("websearch error purge keeps query and drops its non-identifying schema fields (numResults/livecrawl/type/contextMaxCharacters)", () => {
    // opencode 1.18.31 websearch schema @byte ~101101211:
    //   { query, numResults?, livecrawl?, type?, contextMaxCharacters? }
    // Only `query` is identifying; the other schema fields are run/output
    // knobs and must be dropped from an OLD error part like bash `timeout`.
    const state = createPluginState();
    const messages = frame(
      toolMsg("websearch", "", {
        status: "error",
        error: "search backend timed out",
        input: {
          query: "opencode deep memory cache",
          numResults: 10,
          livecrawl: "fallback",
          type: "fast",
          contextMaxCharacters: 20000,
          verboseDump: "y".repeat(500),
        },
      }),
    );
    for (let i = 0; i < 6; i++) messages.push(makeAssistantText(`pad ${i}`));
    singlePassCompress(messages as never, state, 100);
    const st = (messages[2].parts[0] as Record<string, unknown>)["state"] as Record<string, unknown>;
    expect(st["error"]).toBe("search backend timed out");
    expect(st["input"]).toEqual({ query: "opencode deep memory cache" });
  });

  it("allow-list is KEY-based, not per-tool: unknown/MCP tools keep colliding keys only (documented scope)", () => {
    // The purge checks key names against the global allow-list, NOT the tool
    // name: non-colliding keys (payload/headers/blob) are dropped, but a key
    // that happens to be in the allow-list (query/path) SURVIVES even on an
    // unknown MCP tool. Docs say "identifying inputs of built-in tools"; this
    // locks the real key-based boundary.
    const state = createPluginState();
    const messages = frame(
      toolMsg("mcp__vendor__search", "", {
        status: "error",
        error: "MCP timeout",
        input: { query: "find auth flow", path: "src", payload: "x", headers: { a: 1 }, blob: "y".repeat(500) },
      }),
    );
    for (let i = 0; i < 6; i++) messages.push(makeAssistantText(`pad ${i}`));
    singlePassCompress(messages as never, state, 100);
    const st = (messages[2].parts[0] as Record<string, unknown>)["state"] as Record<string, unknown>;
    expect(st["error"]).toBe("MCP timeout");
    expect(st["input"]).toEqual({ query: "find auth flow", path: "src" });
  });

  it("young errors (age below the 4-turn threshold) are never purged", () => {
    // Age = totalMessages - messageIndex. 2 head + error at index 2 + 1 pad =
    // 4 messages → age 2 < ERROR_PURGE_TURN_THRESHOLD(4): verbose input stays.
    const state = createPluginState();
    const messages = frame(
      toolMsg("shell", "", { status: "error", error: "fresh failure", input: { command: "make test", dump: "y".repeat(500) } }),
    );
    messages.push(makeAssistantText("pad 0"));
    expect(messages.length).toBe(4); // pins the arithmetic: age = 4 - 2 = 2

    singlePassCompress(messages as never, state, 100);

    const errPart = (messages[2].parts[0] as Record<string, unknown>)["state"] as Record<string, unknown>;
    expect((errPart["input"] as Record<string, unknown>)["dump"]).toBeDefined();
    expect(errPart["error"]).toBe("fresh failure");
  });

  it("purge threshold is age >= 4 EXACTLY: age 4 purges, age 3 does not (boundary pin)", () => {
    // Error sits at index 2, so age == totalMessages - 2. Without this pair a
    // `>=` → `>` drift in single-pass.ts survives the whole suite (all other
    // error tests drive age 7 only).
    const build = (pads: number) => {
      const state = createPluginState();
      const messages = frame(
        toolMsg("shell", "", { status: "error", error: "boom", input: { command: "ls", dump: "y".repeat(500) } }),
      );
      for (let i = 0; i < pads; i++) messages.push(makeAssistantText(`pad ${i}`));
      singlePassCompress(messages as never, state, 100);
      return (messages[2].parts[0] as Record<string, unknown>)["state"] as Record<string, unknown>;
    };
    // frame() = 3 messages + N pads; error at index 2 → age = (3+N) - 2.
    // N=3 → 6 messages → age 4 == threshold: purged.
    const atThreshold = build(3);
    expect((atThreshold["input"] as Record<string, unknown>)["dump"]).toBeUndefined();
    // N=2 → 5 messages → age 3 < threshold: verbose input stays.
    const below = build(2);
    expect((below["input"] as Record<string, unknown>)["dump"]).toBeDefined();
  });

  it("PROTECTED_TOOLS errors keep their verbose input (edit/write/apply_patch/question/todowrite/skill/expand/context_compress tools exempt)", () => {
    const state = createPluginState();
    const messages = frame(
      toolMsg("edit", "", { status: "error", error: "patch failed", input: { filePath: "src/a.ts", oldString: "x".repeat(300), dump: "y".repeat(500) } }),
      toolMsg("write", "", { status: "error", error: "write failed", input: { filePath: "src/b.ts", content: "x".repeat(300), dump: "y".repeat(500) } }),
      toolMsg("apply_patch", "", { status: "error", error: "parse failed", input: { patchText: "*** Begin Patch\n*** End Patch", dump: "y".repeat(500) } }),
      toolMsg("question", "", { status: "error", error: "no answer", input: { questions: "y".repeat(300), dump: "y".repeat(500) } }),
      toolMsg("todowrite", "", { status: "error", error: "write rejected", input: { todos: "y".repeat(300), dump: "y".repeat(500) } }),
      toolMsg("skill", "", { status: "error", error: "skill missing", input: { name: "deploy", dump: "y".repeat(500) } }),
      toolMsg("deep_expand", "", { status: "error", error: "hash unknown", input: { hash: "h1", dump: "y".repeat(500) } }),
      toolMsg("memory_expand", "", { status: "error", error: "missing", input: { id: "m1", dump: "y".repeat(500) } }),
      toolMsg("context_compress", "", { status: "error", error: "compress failed", input: { summary: "agent-written decision text", keep_recent: 6, dump: "y".repeat(500) } }),
    );
    for (let i = 0; i < 6; i++) messages.push(makeAssistantText(`pad ${i}`));

    singlePassCompress(messages as never, state, 100);

    for (const idx of [2, 3, 4, 5, 6, 7, 8, 9, 10]) {
      const errPart = (messages[idx].parts[0] as Record<string, unknown>)["state"] as Record<string, unknown>;
      expect((errPart["input"] as Record<string, unknown>)["dump"]).toBeDefined();
    }
    // apply_patch (edit/write substitute): the entire patch payload survives
    // verbatim — it is the failed edit record (protected → purge never runs).
    expect((((messages[4].parts[0] as Record<string, unknown>)["state"] as Record<string, unknown>)["input"] as Record<string, unknown>)["patchText"]).toBe("*** Begin Patch\n*** End Patch");
    // context_compress (classifier preserve): the agent-written summary is
    // decision text — its failed call's input is untouched by the purge.
    const ccInput = (((messages[10].parts[0] as Record<string, unknown>)["state"] as Record<string, unknown>)["input"] as Record<string, unknown>);
    expect(ccInput["summary"]).toBe("agent-written decision text");
    expect(ccInput["keep_recent"]).toBe(6);
  });

  it("re-running on already-purged history reports ZERO stats and changes zero bytes (errorPurge counts real deletions only)", () => {
    const state = createPluginState();
    const messages = frame(
      toolMsg("task", "identical output body ".repeat(20), { input: { prompt: "same" } }),
      toolMsg("shell", "", { status: "error", error: "ENOENT", input: { command: "ls /x", verboseDump: "y".repeat(500) } }),
      toolMsg("task", "identical output body ".repeat(20), { input: { prompt: "same" } }),
    );
    for (let i = 0; i < 6; i++) messages.push(makeAssistantText(`pad ${i}`));

    const before = JSON.stringify(messages);
    const pass1 = singlePassCompress(messages as never, state, 100);
    expect(pass1.toolDedup).toBe(1);
    expect(pass1.errorPurge).toBe(1);
    const afterPass1 = JSON.stringify(messages);
    expect(afterPass1).not.toBe(before);

    const snapshot = JSON.stringify(messages);
    const pass2 = singlePassCompress(messages as never, state, 100);
    expect(pass2).toEqual({ toolDedup: 0, errorPurge: 0 });
    expect(JSON.stringify(messages)).toBe(snapshot);
  });

  it("never touches errors inside the protected tail (zones are byte-inviolate)", () => {
    const state = createPluginState();
    const messages = frame(
      toolMsg("shell", "", { status: "error", error: "boom", input: { command: "ls", dump: "y".repeat(500) } }),
    );
    // Pad AFTER the error so age (totalMessages - index = 9 - 2 = 7) CLEARS the
    // 4-turn threshold: without the tail guard the purge WOULD fire here.
    for (let i = 0; i < 6; i++) messages.push(makeAssistantText(`pad ${i}`));
    // protectedTail = 2 → the error at index 2 sits inside the protected tail.
    const stats = singlePassCompress(messages as never, state, 2);

    const errPart = (messages[2].parts[0] as Record<string, unknown>)["state"] as Record<string, unknown>;
    expect((errPart["input"] as Record<string, unknown>)["dump"]).toBeDefined();
    expect(stats.errorPurge).toBe(0);
  });

  it("never touches tool errors in the protected head (index 0-1): PROTECTED_HEAD_SINGLE = 2", () => {
    // Error at index 1 (inside the head; age = 10 - 1 = 9 clears the 4-turn
    // threshold) — the loop starts at index 2. Putting it at index 1 (not 0)
    // makes a PROTECTED_HEAD_SINGLE 2→1 drift fail this test.
    const state = createPluginState();
    const messages: Message[] = [
      makeAssistantText("head 0"),
      toolMsg("shell", "", { status: "error", error: "head failure", input: { command: "ls", dump: "y".repeat(500) } }),
      ...Array.from({ length: 8 }, (_, i) => makeAssistantText(`pad ${i}`)),
    ];
    expect(messages.length).toBe(10);
    const stats = singlePassCompress(messages as never, state, 100);
    const st = (messages[1].parts[0] as Record<string, unknown>)["state"] as Record<string, unknown>;
    expect((st["input"] as Record<string, unknown>)["dump"]).toBeDefined();
    expect(stats.errorPurge).toBe(0);
  });
});

describe("mid-history byte constancy (类盲帽收编 — every cap decided at capture)", () => {
  // webfetch's DEFAULT_CAPS entry is 20,000 chars — stay above it so the old
  // per-turn cap (capToolOutput, which HEAD ran inside single-pass) WOULD
  // rewrite these bytes if it still existed.
  const bigOutput = (turn: number) => `turn ${turn} page body\n` + "x".repeat(25_000);

  it("10-turn session: the per-turn pipeline never caps or truncates bytes an earlier turn already sent", async () => {
    // FIXTURE: summarize=keep at capture leaves the >20k outputs MARKER-FREE
    // (no `deep_expand(`). That marker-freedom is what makes the test
    // discriminate: HEAD's per-turn cap skipped marker-bearing outputs
    // (`if (output.includes("deep_expand(")) continue;`), so a
    // capture-expanded fixture passed on the OLD implementation too. With raw
    // oversized outputs, HEAD would cap each aged-out output per turn
    // (capToolOutput webfetch 20k + CCR marker) and rewrite already-sent
    // bytes; the current pipeline leaves every byte as captured.
    // Scope note: the fixture's outputs are unique and there are no error
    // parts, so the OTHER intentional per-turn cleaners (path 5 duplicate
    // marking in this file, old-error input purge) are not exercised here —
    // this test pins cap-like rewrites only (the class 类盲帽收编 moved out).
    // The protectedTail assertion below makes the test non-vacuous: if
    // computeProtectedTail ever returned messages.length, every message would
    // be skipped and the byte-constancy assertion would hold trivially.
    const state = createPluginState();
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "dm-mid-history-"));
    try {
      const capture = createToolExecuteAfterHandler({
        state,
        projectPath: project,
        compression: { agent: "general", retention: { ...COMPRESSION_DEFAULTS.retention, summarize: "keep" } },
      });
      const messages: Message[] = [
        { info: { role: "user" }, parts: [{ type: "text", text: "q0" }] },
        { info: { role: "user" }, parts: [{ type: "text", text: "q1" }] },
      ];
      let snapshot = JSON.stringify(messages);

      for (let turn = 1; turn <= 10; turn++) {
        // Capture time (tool.execute.after): summarize=keep leaves the output
        // verbatim — a marker-free >20k payload the old per-turn cap would gnaw.
        const original = bigOutput(turn);
        const bag = { title: "", output: original, metadata: undefined };
        await capture({ tool: "webfetch", sessionID: "s1", callID: `c-${turn}`, args: {} } as never, bag as never);
        expect(bag.output).toBe(original); // keep row: verbatim
        expect(bag.output).not.toContain("deep_expand("); // marker-free — not skipped by the old marker guard
        expect(bag.output.length).toBeGreaterThan(20_000); // over DEFAULT_CAPS.webfetch

        messages.push(
          {
            info: { role: "assistant" },
            parts: [{
              type: "tool", tool: "webfetch", callID: `c-${turn}`,
              state: { status: "completed", input: {}, output: bag.output },
            }],
          },
          { info: { role: "user" }, parts: [{ type: "text", text: `q${turn}` }] },
        );

        // Per-turn pipeline with the PRODUCTION protected tail
        // (computeProtectedTail — the trailing ~4000-estimated-token window,
        // same-source as runCompressionPipeline): outputs age out of the tail
        // into the cleanable zone as turns accumulate — exactly the dynamic
        // under which the old per-turn cap rewrote already-sent bytes.
        const protectedTail = computeProtectedTail(messages as never);
        // Non-vacuity pre-assertions: the tail must not swallow the array,
        // and from turn 2 on the oldest tool output (index 2) sits in the
        // cleanable zone.
        expect(protectedTail).toBeLessThan(messages.length);
        if (turn >= 2) expect(protectedTail).toBeGreaterThan(2);
        singlePassCompress(messages as never, state, protectedTail, COMPRESSION_DEFAULTS.retention);

        const after = JSON.stringify(messages);
        // (a) Every byte captured on a PREVIOUS turn is untouched: the new
        // serialization extends the previous one, never edits it.
        expect(after.startsWith(snapshot.slice(0, -1))).toBe(true);
        // (b) This turn's only mutation happened at capture time: what the
        // pipeline left stored is byte-for-byte what the capture hook produced.
        const stored = ((messages[messages.length - 2].parts[0] as Record<string, unknown>)["state"] as Record<string, unknown>)["output"];
        expect(stored).toBe(bag.output);

        snapshot = after;
      }
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
    }
  });

  it("retention rows no longer steer any per-turn cap: summarize=keep and summarize=delete behave identically here", () => {
    // The rows still exist, but their cap effect lives at capture time; the
    // per-turn pass must not truncate in either configuration.
    const big = bigOutput(0);
    for (const summarize of ["keep", "delete", "expand"] as const) {
      const state = createPluginState();
      const messages = frame(toolMsg("webfetch", big));
      const retention: RetentionConfig = { ...COMPRESSION_DEFAULTS.retention, summarize };
      singlePassCompress(messages as never, state, 100, retention);
      const out = ((messages[2].parts[0] as Record<string, unknown>)["state"] as Record<string, unknown>)["output"] as string;
      expect(out).toBe(big);
      expect(state.ccrEntries().length).toBe(0);
    }
  });
});

describe("typed retention: duplicate marking (stale row)", () => {
  const output = "identical output body that is long enough ".repeat(10);

  function duplicates(): Message[] {
    return frame(
      toolMsg("task", output, { input: { prompt: "same" } }),
      toolMsg("task", output, { input: { prompt: "same" } }),
    );
  }

  it("default (stale=delete) marks the superseded duplicate", () => {
    const state = createPluginState();
    const messages = duplicates();
    singlePassCompress(messages as never, state, 100, COMPRESSION_DEFAULTS.retention);
    const old = ((messages[2].parts[0] as Record<string, unknown>)["state"] as Record<string, unknown>)["output"] as string;
    expect(old).toBe("[OUTDATED — superseded by newer identical call]");
  });

  it("stale=keep leaves duplicates verbatim", () => {
    const state = createPluginState();
    const messages = duplicates();
    const retention: RetentionConfig = { ...COMPRESSION_DEFAULTS.retention, stale: "keep" };
    singlePassCompress(messages as never, state, 100, retention);
    for (const idx of [2, 3]) {
      const out = ((messages[idx].parts[0] as Record<string, unknown>)["state"] as Record<string, unknown>)["output"] as string;
      expect(out).toBe(output);
    }
  });

  it("stale=expand still marks the old copy (the identical content survives in the newer call)", () => {
    const state = createPluginState();
    const messages = duplicates();
    const retention: RetentionConfig = { ...COMPRESSION_DEFAULTS.retention, stale: "expand" };
    singlePassCompress(messages as never, state, 100, retention);
    const old = ((messages[2].parts[0] as Record<string, unknown>)["state"] as Record<string, unknown>)["output"] as string;
    const newer = ((messages[3].parts[0] as Record<string, unknown>)["state"] as Record<string, unknown>)["output"] as string;
    expect(old).toBe("[OUTDATED — superseded by newer identical call]");
    expect(newer).toBe(output);
  });

  it("outputs carrying a real deep_expand pointer are skipped by duplicate marking (positive hasCcrMarker branch)", () => {
    // Two identical CAPTURED-CAP outputs (each already carries the real
    // deep_expand("<24-hex>") pointer) must not be marked [OUTDATED] by the
    // per-turn dedup — the pointer guard returns early.
    const state = createPluginState();
    const marker = `[compressed — call deep_expand("${"a".repeat(24)}") to restore original]`;
    const markedOutput = "capped body " + marker;
    const messages = frame(
      toolMsg("task", markedOutput, { input: { prompt: "same" } }),
      toolMsg("task", markedOutput, { input: { prompt: "same" } }),
      makeAssistantText("pad 0"),
    );
    const stats = singlePassCompress(messages as never, state, 100, COMPRESSION_DEFAULTS.retention);
    const out = (idx: number) => (((messages[idx].parts[0] as Record<string, unknown>)["state"] as Record<string, unknown>)["output"] as string);
    expect(out(2)).toBe(markedOutput);
    expect(out(3)).toBe(markedOutput);
    expect(stats.toolDedup).toBe(0);
  });

  it("output merely MENTIONING deep_expand( is still deduped — only the full 24-hex pointer skips", () => {
    // The marker guard tightened from includes("deep_expand(") to the full
    // deep_expand("<24-hex>") pointer; an output that only mentions the
    // function name must now go through duplicate marking like any other.
    const state = createPluginState();
    const mention = 'docs mention deep_expand( "abc") and deep_expand(hash) ' + output;
    const messages = frame(
      toolMsg("task", mention, { input: { prompt: "same" } }),
      toolMsg("task", mention, { input: { prompt: "same" } }),
    );
    singlePassCompress(messages as never, state, 100, COMPRESSION_DEFAULTS.retention);
    const old = ((messages[2].parts[0] as Record<string, unknown>)["state"] as Record<string, unknown>)["output"] as string;
    expect(old).toBe("[OUTDATED — superseded by newer identical call]");
  });

  it("same-message duplicate calls: only the OLDER copy is marked; the newer copy stays verbatim", () => {
    // Two identical tool calls inside ONE assistant message (parallel calls;
    // the reverse parts walk sees the newer/higher-index copy first). The old
    // code marked BOTH parts — the newer twin included — so the content was
    // lost with no backup, contradicting "the identical content lives on in
    // the newer call".
    const state = createPluginState();
    const part = (id: string) => ({
      type: "tool", tool: "task", callID: id,
      state: { status: "completed", input: { prompt: "same" }, output },
    });
    const messages: Message[] = [
      ...frame(),
      { info: { role: "assistant" }, parts: [part("c-old"), part("c-new")] },
      makeAssistantText("pad 0"),
    ];

    const stats = singlePassCompress(messages as never, state, 100, COMPRESSION_DEFAULTS.retention);

    const parts = messages[2].parts as Array<{ state: { output: string } }>;
    expect(parts[0].state.output).toBe("[OUTDATED — superseded by newer identical call]");
    expect(parts[1].state.output).toBe(output); // newer copy survives verbatim
    expect(stats.toolDedup).toBe(1);
  });
});
