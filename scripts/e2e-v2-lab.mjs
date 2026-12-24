#!/usr/bin/env node
/**
 * Real-engine v2 end-to-end gate.
 *
 * Boots an actual opencode v2 engine against a stub LLM in an isolated HOME and
 * asserts the properties the unit suite cannot reach, because a mocked host
 * cannot disagree with the adapter's assumptions:
 *
 *   1. the three compression tools (context_compress / memory_expand /
 *      deep_expand) are visible to the MODEL under their bare v1 names — and
 *      no memory_* tool exists
 *   2. the tools really execute through the v2 registry (a context_compress
 *      result and a deep_expand result reach the conversation)
 *   3. NOTHING is injected into the system prompt (the memory injection face
 *      is gone) — the harness system prompt is the only system content
 *   4. a v2-named event (`session.compaction.started`) reaches the v1 vocabulary,
 *      proven by the compaction audit log appearing
 *   5. compaction writes both checkpoint artifacts (capped + rotated pipeline)
 *   6. steady-state tool definitions are byte-stable across turns (the whole-
 *      prefix reuse ratio is measured and LOGGED as an observation only — it is
 *      bounded by the harness system prompt too, so it is not a gate)
 *
 * 0.17 pipeline faces (H8 方案 B 批次 3 — D3 e2e extension):
 *   7. the capture-time transient cap fires in the REAL pipeline: the stub
 *      drives the engine's own `glob` tool over 200 sentinel files, and the
 *      PERSISTED tool result is the capped form (head+tail window + recovery
 *      pointer + deep_expand marker) — the omitted-middle sentinel never
 *      reaches any provider request, and the FULL original sits in
 *      `.deep-memory/.tool-outputs/` for recovery
 *   8. the compacting hook is checkpoint-only: `output.prompt` stays unset
 *      (debug note `prompt=none`), the retired structured compaction prompt
 *      appears on no request, and the one-line checkpoint index reaches the
 *      compaction call
 *   9. the checkpoint disk cap rotates: after 4 compactions of the project
 *      exactly CHECKPOINT_KEEP=3 dumps survive (current + 2 archives), each
 *      still valid JSON
 *   10. the frozen-infra placeholder generator is byte-idempotent AS SHIPPED —
 *      asserted against the built `dist/index.js` exports, not the sources
 *
 * Checks 1/3/5 encode defects that shipped silently in earlier releases
 * (0.15.x tool registration, the retired system injection, checkpoint capture).
 *
 * Usage: node scripts/e2e-v2-lab.mjs [--keep]
 *   E2E_V2_VERSION  opencode v2 version to install   (default 2.0.32)
 */
import { createServer } from "node:http";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  statSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  copyFileSync,
  chmodSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** Glob sentinel layout: 200 files, middle one excluded by the head/tail window. */
const GLOB_FILES = 200;
const GLOB_MIDDLE_INDEX = 150;
const GLOB_MIDDLE_SENTINEL = `cap-${GLOB_MIDDLE_INDEX}-MIDDLE-SENTINEL-NOT-IN-CAPPED`;
/** Head/tail window width — sentinels beyond this many lines from either edge of the original are omitted from the wire. */
const TRANSIENT_WINDOW_SAFE_FROM = 10;
/** Distinctive string of the RETIRED structured compaction prompt (removed in D2 ④). */
const RETIRED_PROMPT_MARKER = "CONTEXT CHECKPOINT COMPACTION";
/** The one stable index line the checkpoint-only compacting hook appends. */
const CHECKPOINT_INDEX_LINE = "Prior conversation archived to";

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));
const VERSION = process.env["E2E_V2_VERSION"] ?? "2.0.32";
const LAB = join(tmpdir(), `dm-e2e-v2-${VERSION.replace(/\./g, "_")}`);
const ENGINE_PORT = Number(process.env["E2E_V2_ENGINE_PORT"] ?? 4799);
const STUB_PORT = Number(process.env["E2E_V2_STUB_PORT"] ?? 4711);
const PASSWORD = "dm-e2e-v2-password";
const KEEP = process.argv.includes("--keep");

/** opencode CLI package per platform; the gate is linux-only in CI. */
function cliPackage() {
  const { platform, arch } = process;
  if (platform === "linux" && arch === "x64") return "@opencode/cli-linux-x64";
  if (platform === "linux" && arch === "arm64") return "@opencode/cli-linux-arm64";
  if (platform === "darwin" && arch === "arm64") return "@opencode/cli-darwin-arm64";
  if (platform === "darwin" && arch === "x64") return "@opencode/cli-darwin-x64";
  if (platform === "win32" && arch === "x64") return "@opencode/cli-windows-x64";
  if (platform === "win32" && arch === "arm64") return "@opencode/cli-windows-arm64";
  return undefined;
}

let failures = 0;
let checks = 0;

function check(label, ok, detail = "") {
  checks += 1;
  if (ok) {
    console.log(`  \u2713 ${label}`);
  } else {
    failures += 1;
    console.log(`  \u2717 ${label}${detail ? " \u2014 " + detail : ""}`);
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, {
        headers: { authorization: authHeader() },
        signal: AbortSignal.timeout(3000),
      });
      if (response.ok) return true;
    } catch {
      /* not up yet */
    }
    await sleep(400);
  }
  return false;
}

function authHeader() {
  return `Basic ${Buffer.from(`opencode:${PASSWORD}`).toString("base64")}`;
}

const requestLog = [];

function analyze(body) {
  const tools = body.tools ?? [];
  const toolNames = tools.map((t) => t?.function?.name);
  const toolSignature = JSON.stringify(
    tools.map((t) => ({
      name: t?.function?.name,
      description: t?.function?.description,
      parameters: t?.function?.parameters,
    })),
  );
  let systemText = "";
  const rest = [];
  const toolResultTexts = [];
  for (const message of body.messages ?? []) {
    if (message.role === "system") {
      systemText += (typeof message.content === "string" ? message.content : JSON.stringify(message.content)) + "\n";
    } else {
      rest.push(message);
      if (message.role === "tool") {
        toolResultTexts.push(typeof message.content === "string" ? message.content : JSON.stringify(message.content));
      }
    }
  }
  const prefix = `${toolSignature}\n<<SYSTEM>>\n${systemText}\n<<MSGS>>\n${JSON.stringify(rest)}`;
  const previous = requestLog.length ? requestLog[requestLog.length - 1].prefixText : "";
  let lcp = 0;
  const limit = Math.min(previous.length, prefix.length);
  while (lcp < limit && previous[lcp] === prefix[lcp]) lcp += 1;
  const record = {
    toolNames,
    toolResultTexts,
    // Diagnostic shapes of the non-user/assistant messages (role/content kinds),
    // so a failed execution check says what actually arrived on the wire.
    toolMsgShapes: (body.messages ?? [])
      .filter((m) => m.role !== "system" && m.role !== "user" && m.role !== "assistant")
      .map((m) => ({ role: m.role, kind: typeof m.content, sample: String(typeof m.content === "string" ? m.content : JSON.stringify(m.content)).slice(0, 160) })),
    toolSignatureHash: createHash("sha256").update(toolSignature).digest("hex").slice(0, 16),
    prefixText: prefix,
    systemHash: createHash("sha256").update(systemText).digest("hex").slice(0, 16),
    systemChars: systemText.length,
    hasInjectedBlock: systemText.includes("<deep-memory-stable>"),
    // The pre-0.16 adapter injected into the last user message under this
    // marker. Its reappearance would mean a regression to the tail channel.
    legacyTailMarkers: (JSON.stringify(body).match(/<deep-memory-context>/g) ?? []).length,
    reuseRatio: prefix.length ? lcp / prefix.length : 0,
    streamed: Boolean(body.stream),
  };
  requestLog.push(record);
  return record;
}

function startStubLlm() {
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      let body = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      } catch {
        /* ignore */
      }
      let reply = { role: "assistant", content: "stub reply." };
      const messages = body.messages ?? [];
      let lastUser = "";
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].role === "user") {
          const content = messages[i].content;
          lastUser =
            typeof content === "string"
              ? content
              : (content ?? []).map((part) => part?.text ?? "").join(" ");
          break;
        }
      }
      // The tool result for the CURRENT ask must not exist yet, or the model
      // would re-call the tool forever (the previous tool result sits after the
      // same user message until the turn ends).
      let toolAnswered = false;
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].role === "user") break;
        if (messages[i].role === "tool") { toolAnswered = true; break; }
      }
      analyze(body);
      const lower = lastUser.toLowerCase();
      if (!toolAnswered && (lower.includes("compress now") || lower.includes("expand now") || lower.includes("glob now"))) {
        const wanted = lower.includes("compress now") ? "context_compress" : lower.includes("expand now") ? "deep_expand" : "glob";
        const name = (body.tools ?? []).map((t) => t?.function?.name).find((n) => n === wanted);
        // glob: the engine's own search tool over 200 sentinel files with the
        // result cap lifted — a >4KB, >20-line TRANSIENT-class output whose
        // capture-time cap (tool.execute.after) is the face under test.
        const args = lower.includes("compress now")
          ? { summary: "e2e-v2-lab probe: keep the decisions and file paths", keep_recent: 4 }
          : lower.includes("expand now")
            ? { hash: "deadbeef00000000" }
            : { pattern: "capfiles/**", path: projectDir, limit: 500 };
        reply = name
          ? {
              role: "assistant",
              content: null,
              tool_calls: [
                { id: `call_${wanted}`, type: "function", function: { name, arguments: JSON.stringify(args) } },
              ],
            }
          : { role: "assistant", content: `stub: ${wanted} NOT visible to the model.` };
      }
      const payload = JSON.stringify({
        id: "chatcmpl-stub",
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: body.model ?? "stub",
        choices: [
          {
            index: 0,
            finish_reason: reply.tool_calls ? "tool_calls" : "stop",
            message: reply,
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
      });
      // The engine asks for streaming. Answering with a non-stream body leaves
      // the turn uncommitted (no assistant message, no tool result), which
      // silently starves every downstream assertion in this gate.
      if (body.stream) {
        const chunk = (delta, finishReason) =>
          `data: ${JSON.stringify({
            id: "chatcmpl-stub",
            object: "chat.completion.chunk",
            created: Math.floor(Date.now() / 1000),
            model: body.model ?? "stub",
            choices: [{ index: 0, delta, finish_reason: finishReason }],
          })}\n\n`;
        const delta = reply.tool_calls
          ? { role: "assistant", tool_calls: reply.tool_calls.map((call, index) => ({ index, ...call })) }
          : { role: "assistant", content: reply.content ?? "" };
        const streamed = chunk(delta, null) + chunk({}, reply.tool_calls ? "tool_calls" : "stop") + "data: [DONE]\n\n";
        response.writeHead(200, { "content-type": "text/event-stream", connection: "close" });
        response.end(streamed);
        return;
      }
      response.writeHead(200, { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)) });
      response.end(payload);
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(STUB_PORT, "127.0.0.1", () => resolve(server));
  });
}

function ensureEngine() {
  const executable = process.platform === "win32" ? "opencode.exe" : "opencode";
  const binary = join(LAB, "bin", executable);
  if (existsSync(binary)) return binary;
  const pkg = cliPackage();
  if (!pkg) throw new Error(`no opencode CLI package known for ${process.platform}/${process.arch}`);
  console.log(`  installing ${pkg}@${VERSION} (one-time, cached in ${LAB})`);
  mkdirSync(LAB, { recursive: true });
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  execFileSync(npm, ["pack", `${pkg}@${VERSION}`, "--silent"], {
    cwd: LAB,
    stdio: "inherit",
    // Node 24 on Windows refuses to spawn .cmd files without a shell.
    shell: process.platform === "win32",
  });
  const tarball = readdirSync(LAB).find((name) => name.endsWith(".tgz"));
  if (!tarball) throw new Error(`npm pack produced no tarball in ${LAB}`);
  // Git-for-Windows ships GNU tar, which reads "C:" as a remote host. Use the
  // Windows bsdtar explicitly so absolute paths stay local.
  const tar = process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
  execFileSync(tar, ["xzf", join(LAB, tarball), "-C", LAB]);
  mkdirSync(join(LAB, "bin"), { recursive: true });
  copyFileSync(join(LAB, "package", "bin", executable), binary);
  chmodSync(binary, 0o755);
  const reported = execFileSync(binary, ["--version"], { encoding: "utf8" }).trim();
  console.log(`  engine: ${reported}`);
  return binary;
}

function writeLabConfig(directory) {
  const home = join(LAB, "home");
  const configDir = join(home, ".config", "opencode");
  mkdirSync(configDir, { recursive: true });
  // The v2 host resolves a directory plugin to index.js and never reads
  // package.json, so the repo root must be loadable as-is — the same path an
  // air-gapped directory install takes.
  const pluginDir = REPO;
  writeFileSync(
    join(configDir, "opencode.json"),
    JSON.stringify(
      {
        $schema: "https://opencode.ai/config.json",
        plugins: [pluginDir],
        model: "e2estub/stub-model",
        small_model: "e2estub/stub-model",
        provider: {
          e2estub: {
            npm: "@ai-sdk/openai-compatible",
            name: "E2E Stub",
            options: { baseURL: `http://127.0.0.1:${STUB_PORT}/v1` },
            models: { "stub-model": { name: "Stub Model" } },
          },
        },
      },
      null,
      2,
    ),
  );
  return { home, project: directory };
}

async function api(path, init = {}) {
  const response = await fetch(`http://127.0.0.1:${ENGINE_PORT}${path}?directory=${encodeURIComponent(projectDir)}`, {
    ...init,
    headers: { authorization: authHeader(), "content-type": "application/json", ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(60000),
  });
  const text = await response.text();
  try {
    return { status: response.status, body: JSON.parse(text) };
  } catch {
    return { status: response.status, body: text };
  }
}

let projectDir = "";

async function main() {
  const pkg = cliPackage();
  if (!pkg) {
    console.log(`\u26a0 SKIPPED: no opencode v2 CLI package known for ${process.platform}/${process.arch}.`);
    console.log("  This gate runs on linux/darwin/win32 with a known CLI package; unit tests still cover the adapter contract.");
    process.exit(0);
  }

  if (!existsSync(join(REPO, "dist", "index.js"))) {
    console.error("dist/index.js missing \u2014 run `npm run build` first.");
    process.exit(1);
  }

  mkdirSync(LAB, { recursive: true });
  projectDir = join(LAB, "proj");
  rmSync(projectDir, { recursive: true, force: true });
  rmSync(join(LAB, "home"), { recursive: true, force: true });
  // The engine appends to this log, so a stale log from a previous run makes
  // every count-based assertion accumulate across runs.
  rmSync(join(LAB, "dm-debug.log"), { force: true });
  mkdirSync(projectDir, { recursive: true });

  // Glob sentinel files for the capture-time-cap face (check 7): 200 small
  // files whose PATHS are the payload. The middle sentinel's name sits in the
  // omitted window of any head/tail capping; head and tail probes must survive.
  const capDir = join(projectDir, "capfiles");
  mkdirSync(capDir, { recursive: true });
  for (let i = 0; i < GLOB_FILES; i++) {
    const name =
      i === GLOB_MIDDLE_INDEX ? `${GLOB_MIDDLE_SENTINEL}.txt` : `cap-${String(i).padStart(3, "0")}.txt`;
    writeFileSync(join(capDir, name), `sentinel file ${i}\n`, "utf8");
  }

  const binary = ensureEngine();
  const { home } = writeLabConfig(projectDir);

  const stub = await startStubLlm();
  const engine = spawn(binary, ["serve", "--port", String(ENGINE_PORT), "--hostname", "127.0.0.1"], {
    cwd: projectDir,
    env: {
      ...process.env,
      HOME: home,
      // HOME alone is NOT isolation: the engine resolves its config through
      // XDG_CONFIG_HOME, and CI runners set it, so inheriting the runner's
      // environment sent config resolution outside the lab entirely -- the
      // engine then read no opencode.json, loaded no plugins and configured no
      // provider. Pin every XDG root into the lab home so the sandbox is real.
      XDG_CONFIG_HOME: join(home, ".config"),
      XDG_DATA_HOME: join(home, ".local", "share"),
      XDG_CACHE_HOME: join(home, ".cache"),
      XDG_STATE_HOME: join(home, ".local", "state"),
      OPENCODE_DISABLE_AUTOUPDATE: "1",
      OPENCODE_SERVER_PASSWORD: PASSWORD,
      OPENCODE_SERVER_PORT: String(ENGINE_PORT),
      DEEP_MEMORY_DEBUG: "1",
      DEEP_MEMORY_LOG_FILE: join(LAB, "dm-debug.log"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const engineLog = [];
  engine.stdout.on("data", (chunk) => engineLog.push(String(chunk)));
  engine.stderr.on("data", (chunk) => engineLog.push(String(chunk)));

  const dumpDiagnostics = async (adapterLog) => {
    console.log("\n-- diagnostics (engine log tail)");
    console.log(engineLog.join("").slice(-3000) || "(engine produced no output)");
    try {
      // The engine's own plugin registry is the authoritative answer to "was the
      // plugin seen, and did it come up?", which a grep of our own log cannot give.
      const plugins = await api("/api/plugin");
      const entries = (plugins.body?.data ?? []).map((entry) => ({
        id: entry.id,
        source: entry.source?.type,
        status: entry.state?.status,
      }));
      console.log("-- diagnostics (/api/plugin): " + JSON.stringify(entries).slice(0, 2000));
    } catch (error) {
      console.log("-- diagnostics (/api/plugin) failed: " + String(error));
    }
    console.log("-- diagnostics (adapter log tail)");
    console.log((adapterLog || "(no adapter log at all)").slice(-2000));
    console.log(
      `-- diagnostics: ${requestLog.length} LLM requests logged; ` +
        `adapter log ${adapterLog ? "present" : "MISSING"}; ` +
        `dist ${existsSync(join(REPO, "dist", "index.js")) ? "present" : "MISSING"}`,
    );
  };

  const cleanup = () => {
    try { engine.kill("SIGKILL"); } catch { /* already gone */ }
    try { stub.close(); } catch { /* already closed */ }
  };

  try {
    const up = await waitFor(`http://127.0.0.1:${ENGINE_PORT}/api/config`, 45000);
    if (!up) {
      console.error("engine never came up. Log tail:\n" + engineLog.join("").slice(-2000));
      process.exit(1);
    }

    // v2 loads plugins lazily, on first access to a location service.
    await api("/api/config");
    await sleep(2500);

    const debugLog = existsSync(join(LAB, "dm-debug.log")) ? readFileSync(join(LAB, "dm-debug.log"), "utf8") : "";
    console.log("\n-- load contract");
    check("v2 setup ran (adapter emitted its notes)", debugLog.includes("[v2-entry]"), debugLog.slice(0, 200));
    check("context hook registered", debugLog.includes("context hook registered"));
    check("compaction hook registered", debugLog.includes("compaction hook registered"));
    check("execute.after registered (not the invalid \"*\")", debugLog.includes("execute.after hook registered"));
    check("event subscription started", debugLog.includes("event subscription started"));
    check("all 3 tools registered via tool.transform", debugLog.includes("tool.transform: registered 3"), debugLog.slice(-400));

    if (failures > 0) {
      // Nothing downstream can be meaningful if the plugin never came up, and
      // continuing would spend five turns of condition-waits before saying so.
      await dumpDiagnostics(debugLog);
      throw new Error("opencode v2 plugin did not load — see diagnostics above");
    }

    const created = await api("/api/session", { method: "POST", body: JSON.stringify({ directory: projectDir }) });
    const sessionID = created.body?.data?.id;
    if (!sessionID) {
      console.error("could not create a session: " + JSON.stringify(created.body).slice(0, 500));
      process.exit(1);
    }

    const waitUntil = async (predicate, timeoutMs, label) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (predicate()) return true;
        await sleep(500);
      }
      console.log(`      (timed out after ${timeoutMs}ms waiting for ${label})`);
      return false;
    };

    const turn = async (text, expect) => {
      const before = requestLog.length;
      const response = await api(`/api/session/${sessionID}/prompt`, {
        method: "POST",
        body: JSON.stringify({ text }),
      });
      if (response.status !== 200) {
        console.log(`      prompt "${text}" -> HTTP ${response.status}: ${JSON.stringify(response.body).slice(0, 300)}`);
      }
      // Condition-based, not a fixed sleep: on a cold CI runner the engine
      // installs the provider SDK on the first model call, which takes far
      // longer than the warm local lab where fixed sleeps looked sufficient.
      await waitUntil(() => requestLog.length > before, 180_000, `an LLM request for "${text}"`);
      if (expect) await waitUntil(expect, 180_000, "the expected effect of that turn");
    };

    console.log("\n-- turns");
    await turn("please compress now");
    await turn("please expand now");
    await turn("e2e turn three");
    await turn("e2e turn four");
    await turn("e2e turn five");
    // Drives the engine's own glob over the 200 sentinel files — the huge
    // transient output whose capture-time cap is asserted below.
    await turn("please glob now");

    console.log("\n-- tool visibility (the model's own tool list)");
    check("the stub LLM was reached at all", requestLog.length > 0, `${requestLog.length} requests logged`);
    const withTools = requestLog.filter((record) => record.toolNames.length > 0);
    check("at least one request carried a tool list", withTools.length > 0, `${withTools.length} of ${requestLog.length}`);
    const visible = new Set(withTools.flatMap((record) => record.toolNames));
    for (const name of ["context_compress", "memory_expand", "deep_expand"]) {
      check(`${name} visible to the model`, visible.has(name));
    }
    for (const gone of ["memory_search", "memory_store", "memory_forget", "memory_topic"]) {
      check(`${gone} NOT visible (memory layer removed)`, !visible.has(gone));
    }

    console.log("\n-- tool execution");
    // The stub asked for a context_compress call with an inline summary; the
    // tool's OUTPUT text must have reached the conversation as a tool message
    // (the v2 wire carries the output, not the v1 title field).
    const sawCompress = requestLog.some((r) => r.toolResultTexts.some((t) => t.includes("Will compress messages older than the last")));
    check(
      "context_compress executed and its result reached the conversation",
      sawCompress,
      `tool-message shapes seen: ${JSON.stringify(requestLog.flatMap((r) => r.toolMsgShapes)).slice(0, 800)}`,
    );
    const sawExpand = requestLog.some((r) => r.toolResultTexts.some((t) => t.toLowerCase().includes("expired or hash not found")));
    check(
      "deep_expand executed and its result reached the conversation",
      sawExpand,
      `tool texts seen: ${requestLog.flatMap((r) => r.toolResultTexts).map((t) => t.slice(0, 60)).join(" | ").slice(0, 400)}`,
    );

    console.log("\n-- capture-time transient cap (execute.after, real pipeline)");
    // The stub drove the engine's own glob over 200 sentinel files. The A-plan
    // contract: the provider never sees the original bytes — the FIRST wire
    // form of the result is the capture-time cap (head/tail window + recovery
    // pointer + deep_expand marker), and the full original sits in the dump the
    // pointer names. Probes derive from THAT dump, so the assertions hold
    // regardless of the engine's own result ordering.
    const dmDir = join(projectDir, ".deep-memory");
    const toolOutputDir = join(dmDir, ".tool-outputs");
    const globTexts = requestLog.flatMap((r) => r.toolResultTexts);
    const cappedGlob = globTexts.find((t) => t.includes("Full output:") && t.includes("deep_expand("));
    check(
      "the glob result reached the conversation in capped form (pointer + deep_expand marker)",
      Boolean(cappedGlob),
      `tool texts seen: ${globTexts.map((t) => t.slice(0, 60)).join(" | ").slice(0, 400)}`,
    );
    if (globTexts.length > 0 && !cappedGlob) {
      // Diagnostic dump: every tool text ever sent, plus per-request message
      // shapes, so a miss here says what the wire actually carried.
      writeFileSync(join(LAB, "tool-texts-debug.txt"), globTexts.join("\n===MSG===\n") || "(no tool texts at all)", "utf8");
      writeFileSync(
        join(LAB, "request-log-debug.json"),
        JSON.stringify(requestLog.map((r, index) => ({ index, tools: r.toolNames.length, toolMsgShapes: r.toolMsgShapes })), null, 2),
        "utf8",
      );
    }
    if (cappedGlob) {
      check("the capped glob result keeps the head/tail window (lines omitted)", cappedGlob.includes("lines omitted"));
      const pointerMatch = cappedGlob.match(/Full output: (.+?) — use read or grep/);
      check("the recovery pointer names a readable dump path", Boolean(pointerMatch));
      if (pointerMatch) {
        const dumpPath = pointerMatch[1];
        const dumpText = existsSync(dumpPath) ? readFileSync(dumpPath, "utf8") : "";
        const dumpLines = dumpText.split("\n").filter((line) => line.length > 0);
        check("capture-time dump exists for the glob original", dumpLines.length > 0, dumpPath);
        if (dumpLines.length > 0) {
          const headProbe = dumpLines[0];
          const tailProbe = dumpLines[dumpLines.length - 1];
          const middleProbe = dumpLines[Math.floor(dumpLines.length / 2)];
          const sentinelIndex = dumpLines.findIndex((line) => line.includes(GLOB_MIDDLE_SENTINEL));
          check(
            `dump holds the FULL original (${dumpLines.length} entries; sentinel in dump)`,
            dumpLines.length >= GLOB_FILES && sentinelIndex >= 0,
            `${dumpLines.length} lines`,
          );
          check("capped wire form keeps the head of the window", globTexts.some((t) => t.includes(headProbe)));
          check("capped wire form keeps the tail of the window", globTexts.some((t) => t.includes(tailProbe)));
          check(
            "the omitted middle of the original reached NO provider request",
            globTexts.every((t) => !t.includes(middleProbe)),
            middleProbe.slice(-40),
          );
          if (sentinelIndex >= TRANSIENT_WINDOW_SAFE_FROM && sentinelIndex < dumpLines.length - TRANSIENT_WINDOW_SAFE_FROM) {
            check(
              "the middle sentinel reached NO provider request (provider never saw original bytes)",
              globTexts.every((t) => !t.includes(GLOB_MIDDLE_SENTINEL)),
              `${sentinelIndex} tool texts carry it`,
            );
          }
        }
      }
      const globDumps = existsSync(toolOutputDir)
        ? readdirSync(toolOutputDir).filter((n) => n.startsWith("glob-") && n.endsWith(".txt"))
        : [];
      check("capture-time dump written under .deep-memory/.tool-outputs", globDumps.length >= 1, JSON.stringify(globDumps));
    }

    console.log("\n-- injection channel (retired)");
    const injected = withTools.filter((record) => record.hasInjectedBlock);
    check(
      "no <deep-memory-stable> block is injected anywhere (memory injection face is gone)",
      injected.length === 0,
      `${injected.length}/${withTools.length} requests still carry a block`,
    );
    const legacyHits = withTools.reduce((total, record) => total + record.legacyTailMarkers, 0);
    check(
      "the retired last-user-message channel is gone",
      legacyHits === 0,
      `${legacyHits} <deep-memory-context> markers still in flight`,
    );

    console.log("\n-- steady-state cache prefix reuse");
    // Tool definitions precede every system and message block, so a differing
    // tool set makes the prefix diverge at byte 0 and the ratio meaningless.
    const signatures = [...new Set(withTools.map((record) => record.toolSignatureHash))];
    check("tool definitions are byte-stable across the whole conversation", signatures.length === 1, `${signatures.length} distinct tool signatures`);
    const comparable = withTools.filter((record) => record.toolSignatureHash === signatures[0]);

    // Report whole-prefix reuse as an observation. It is bounded by the harness's
    // own system prompt as well as by plugin behavior, so it is NOT asserted tightly.
    const steady = comparable.slice(1);
    const worst = steady.length ? Math.min(...steady.map((record) => record.reuseRatio)) : 0;
    console.log(`      whole-prefix reuse min in steady state: ${worst.toFixed(3)} over ${steady.length} requests (harness system prompt also moves it)`);
    comparable.forEach((record, index) => {
      console.log(`      req${index}: reuse=${record.reuseRatio.toFixed(3)} systemChars=${record.systemChars}`);
    });

    console.log("\n-- v2 event name mapping");
    const compact = await api(`/api/session/${sessionID}/compact`, { method: "POST", body: "{}" });
    check("compaction accepted", compact.status === 200, String(compact.status));
    await sleep(6000);
    const auditLog = join(projectDir, ".deep-memory", ".compaction-log.jsonl");
    check(
      "session.compaction.started reached the v1 vocabulary (audit log written)",
      existsSync(auditLog) && readFileSync(auditLog, "utf8").includes(sessionID),
      existsSync(auditLog) ? "log present but missing sessionID" : "no audit log",
    );

    console.log("\n-- compaction artifacts (capped + rotated pipeline)");
    check("checkpoint.md written", existsSync(join(dmDir, "checkpoint.md")));
    check("checkpoint.raw.json written", existsSync(join(dmDir, "checkpoint.raw.json")));
    if (existsSync(join(dmDir, "checkpoint.raw.json"))) {
      const raw = JSON.parse(readFileSync(join(dmDir, "checkpoint.raw.json"), "utf8"));
      check("raw dump is valid JSON with sessionID", typeof raw.sessionID === "string");
      const rawSize = statSync(join(dmDir, "checkpoint.raw.json")).size;
      check("raw dump under the 20MB disk cap", rawSize <= 20 * 1024 * 1024, `${rawSize} bytes`);
    }
    if (existsSync(join(dmDir, "checkpoint.md"))) {
      const md = readFileSync(join(dmDir, "checkpoint.md"), "utf8");
      check("no truncation record for a small session", !md.includes("已截断"));
    }

    console.log("\n-- compacting is checkpoint-only (native prompt runs unbundled)");
    const debugLogAfterCompact = existsSync(join(LAB, "dm-debug.log"))
      ? readFileSync(join(LAB, "dm-debug.log"), "utf8")
      : "";
    check(
      "compacting hook set output.prompt never (checkpoint-only downgrade)",
      /compaction: (?:messages=\S+ )?context=\d+ prompt=none/.test(debugLogAfterCompact),
      debugLogAfterCompact.match(/compaction: (?:messages=\S+ )?context=\d+ prompt=\S+/g)?.join(" | ") ?? "no compaction note in debug log",
    );
    const retiredOnWire = requestLog.filter((r) => r.prefixText.includes(RETIRED_PROMPT_MARKER));
    check(
      "the retired structured compaction prompt appears on NO request",
      retiredOnWire.length === 0,
      `${retiredOnWire.length} requests still carry "${RETIRED_PROMPT_MARKER}"`,
    );
    const indexOnWire = requestLog.filter((r) => r.prefixText.includes(CHECKPOINT_INDEX_LINE));
    check(
      "the one-line checkpoint index reached the compaction call",
      indexOnWire.length > 0,
      `${indexOnWire.length} requests carry "${CHECKPOINT_INDEX_LINE}"`,
    );

    console.log("\n-- checkpoint disk cap rotation (CHECKPOINT_KEEP = 3 copies)");
    const auditCount = () =>
      existsSync(auditLog)
        ? readFileSync(auditLog, "utf8").split("\n").filter((line) => line.includes(`"${sessionID}"`)).length
        : 0;
    const rotations = 4; // 4 compactions → 4 dumps written → exactly 3 may survive
    for (let round = 2; round <= rotations; round++) {
      await turn(`rotation filler turn ${round}`);
      const more = await api(`/api/session/${sessionID}/compact`, { method: "POST", body: "{}" });
      if (more.status !== 200) {
        check(`compaction ${round} accepted`, false, String(more.status));
        break;
      }
      await waitUntil(() => auditCount() >= round, 120_000, `compaction ${round} audit line`);
      await sleep(2500); // capture finishes writing artifacts just before the event fires; settle anyway
    }
    const archiveDir = join(dmDir, "checkpoints");
    const archives = existsSync(archiveDir)
      ? readdirSync(archiveDir).filter((name) => name.endsWith(".raw.json"))
      : [];
    check(
      "archive dir holds exactly keep-1 = 2 superseded dumps",
      archives.length === 2,
      JSON.stringify(archives.map((n) => n.slice(0, 40))),
    );
    const totalDumps = archives.length + (existsSync(join(dmDir, "checkpoint.raw.json")) ? 1 : 0);
    check(
      "current dump + archives = CHECKPOINT_KEEP (3 copies on disk)",
      totalDumps === 3,
      `${totalDumps} raw dumps on disk`,
    );
    for (const name of [...archives, "checkpoint.raw.json"]) {
      const filePath = join(archiveDir, name);
      const target = existsSync(filePath) ? filePath : join(dmDir, name);
      if (!existsSync(target)) {
        check(`surviving dump valid JSON: ${name.slice(0, 32)}`, false, "missing");
        continue;
      }
      try {
        const parsed = JSON.parse(readFileSync(target, "utf8"));
        check(`surviving dump valid JSON: ${name.slice(0, 32)}`, typeof parsed.sessionID === "string");
      } catch (error) {
        check(`surviving dump valid JSON: ${name.slice(0, 32)}`, false, String(error).slice(0, 120));
      }
    }

    console.log("\n-- placeholder generator byte-idempotence (as shipped in dist)");
    // placeholderFor is BUILT BUT NOT WIRED (destructive-clear trigger frozen),
    // so it has no live-pipeline face — the honest artifact check is against
    // the SHIPPED BUNDLE: the dist exports must carry the byte-idempotence
    // guarantee the frozen infra promises (H9-Q4).
    let placeholder = undefined;
    try {
      placeholder = await import(pathToFileURL(join(REPO, "dist", "index.js")).href);
    } catch (error) {
      check("dist/index.js importable with placeholder exports", false, String(error).slice(0, 200));
    }
    if (placeholder && typeof placeholder.placeholderFor === "function") {
      const sample = {
        tool: "bash",
        callID: "call_e2e",
        hash: placeholder.outputHash("e2e original bytes"),
        originalPath: join(dmDir, ".tool-outputs", "bash-e2e.txt"),
      };
      const first = placeholder.placeholderFor(sample);
      await sleep(50); // a clock read would shift bytes across this gap
      let stable = true;
      for (let i = 0; i < 50; i++) {
        if (placeholder.placeholderFor(sample) !== first) {
          stable = false;
          break;
        }
      }
      check("placeholderFor byte-idempotent over 50 re-renders spanning a clock gap", stable);
      check(
        "placeholderFor embeds no volatile bytes (no ISO timestamp)",
        !/\d{4}-\d{2}-\d{2}T/.test(first),
        first.slice(0, 120),
      );
      check(
        "placeholderFor carries the recovery path and deep_expand hash verbatim",
        first.includes(sample.originalPath) && first.includes(`deep_expand("${sample.hash}")`),
        first.slice(0, 120),
      );
      check(
        "distinct stable input renders distinct bytes (identity carried)",
        placeholder.placeholderFor({ ...sample, callID: "call_other" }) !== first,
      );
      // Two independent calls with value-identical args — the pure-function
      // contract (syntactically distinct so noSelfCompare stays quiet).
      const once = placeholder.originalDumpPath(projectDir, "bash", "x");
      const again = placeholder.originalDumpPath(`${projectDir}`, "bash", "x");
      check(
        "originalDumpPath is a pure function of (project, tool, content)",
        once === again,
      );
    } else if (placeholder) {
      check("dist/index.js importable with placeholder exports", false, "placeholderFor not exported from dist");
    }
  } finally {
    cleanup();
    if (!KEEP) {
      // Keep the downloaded engine (the expensive part) but drop per-run state.
      // Windows may still hold handles right after the engine is killed; a
      // leftover temp dir must not turn a green gate red.
      try {
        rmSync(projectDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      } catch (error) {
        console.warn(`  (cleanup skipped: ${error.code ?? error.message})`);
      }
    }
  }

  if (failures > 0) {
    await dumpDiagnostics(existsSync(join(LAB, "dm-debug.log")) ? readFileSync(join(LAB, "dm-debug.log"), "utf8") : "");
  }

  console.log(`\n=== ${checks - failures}/${checks} checks passed ===`);
  if (failures > 0) {
    console.log("\u2717 E2E V2 GATE FAILED");
    process.exit(1);
  }
  console.log("\u2713 E2E V2 GATE PASSED");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
