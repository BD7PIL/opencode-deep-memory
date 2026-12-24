# 0.17.1 — 2026-12-24 — compaction byte symmetry

One fix: the compaction request now carries the SAME transformed bytes the
primary requests carry, and the archive-index line stopped breaking the
provider prompt-cache prefix at the system tail.

### Fixed

- **Compaction↔context byte symmetry (0.17.1 bridge)**: the compacting hook ran
  checkpoint-only — the compaction request went out with the RAW database
  bytes plus one `Prior conversation archived to …` line pushed onto the
  compaction request's `event.system` (v2 bridge). The zhipuai implicit cache
  caches the TRANSFORMED bytes of the primary requests
  (`experimental.chat.messages.transform`), so the prefix broke at the system
  tail — measured on a real auto-compaction (2026-12-24,
  `ses_d59de81edffeQ2hgA4s6SGhFIq`, 24 messages): first divergence at system
  byte 11, re-prefill ≈ **130,884 tokens (cacheRead=0%)**; the unbridged
  messages alone diverged from message 8 onward (≈ 69,497 tokens). Now:
  - the hook runs the **identical** `messages.transform` pipeline over the
    compaction request's message list (`output.messages`; the v2 adapter
    bridges `event.messages` onto it — same shared PluginState, same
    compression config, byte-identical by construction), and
  - the index line is appended as a **tail MESSAGE of that stream** instead of
    a system line: tail bytes are new bytes, so the cached prefix survives,
    and the summarizer still sees the pointer (post-compaction context keeps
    knowing checkpoint.md exists and `deep_expand` restores originals).
    Post-fix probe: prefix zero-diff, first divergence = the 147 B tail line
    (≈ 37 token of NEW bytes, no re-prefill).
  - Hosts without a message surface (v1 SDK `{context, prompt}` only) keep the
    old `output.context` fallback.
  - Known trade-off (H9 Q7): after the bridge the compaction summarizer sees
    the capped/marked content — exactly what the primary requests showed the
    provider; summary-quality impact accepted and unmeasured (H8-D3
    spot-check remains the follow-up).
- Repeatable measurement: `npx tsx scripts/diagnose-compaction-symmetry.mjs`
  (offline probe over the last `checkpoint.raw.json`; prints
  offsets/counters/hashes only, never message content). Core primitives in
  `scripts/compaction-symmetry-lib.ts`, pinned by tests on a synthetic fixture.
- Test-gate sync: the `e2e:v2` assertion for the checkpoint-only downgrade
  now accepts the new compaction note shape
  (`compaction: messages=N context=0 prompt=none`) that the bridge introduced
  — the old regex (`compaction: context=…`) matched nothing post-bridge and
  failed the gate against the fixed build.

### Not covered here (follow-up)

- reeve-side tool-description symmetry: if reeve rewrites the `subagent` tool
  description only in the context domain, the compaction request's tools bytes
  diverge from the cached prefix (tool definitions are prefix material per
  zhipuai). That check belongs to the reeve repo.

## Cache-metric notes（缓存口径说明）

Two clarifications on how the host panel's cache-hit-rate reads after this
release, both owner-ratified and already documented in the README
(Cache discipline):

- **Post-compaction dip is expected.** After a compaction the first request's
  cache hit legitimately drops to double digits — the summarized prefix
  replaces the original bytes, a real miss — then rebuilds to 99%+ within
  minutes as implicit caching re-covers the new prefix. Expected behavior,
  not a regression.
- **Panel hit rates are rounded for display.** On providers that report no
  cache-write field (e.g. zhipuai), a step at 99.5%+ true hit rate displays
  as 100%; per-request incremental tokens (new tool/user messages) always
  count as uncached. The metric measures reuse of the byte-stable prefix.

# 0.17.0 — D1 + D2 batches (memory layer out; cap at capture time; compression-layer alignment)

One release, two batches plus one documentation note (the host-panel
cache-hit-rate semantics, at the bottom). They are subsections below so
version-header extractors see a single 0.17.0 entry.

## D1 batch — strip the memory layer, move the cap to capture time

### Removed

- **The memory layer is gone.** `memory_search` / `memory_store` / `memory_forget` /
  `memory_topic` tools, the BM25 `SearchService`, MEMORY.md consolidation sub-sessions
  (idle + compaction paths), the first-turn auto-search whisper, the threshold /
  emergency / post-compact nudges, and the `experimental.chat.system.transform`
  injection (MEMORY.md + TOOL_HINT) — with their state (memory cache, pending
  consolidation persistence, nudge counters) and their tests. `chat.message` and the
  v2 `prompt` bridge went with the whisper; the `.pending-consolidation.json` file is
  no longer written. Kept: `context_compress`, `deep_expand`, `memory_expand`
  (checkpoint dump reader), checkpoint 落盘, repo-map/edit tracking.
- **Config cleanup**: the `consolidation` option key and the
  `DEEP_MEMORY_CONSOLIDATION{,_MAX_FAILURES,_PENDING_TIMEOUT_MS}` env vars are gone.
  The compression subagent's agent id is now `{ compression: { agent } }` /
  `DEEP_MEMORY_COMPRESSION_AGENT` (legacy `DEEP_MEMORY_CONSOLIDATION_AGENT` still
  honored).
- **Timing benchmark suite removed**: `tests/benchmark/benchmark.test.ts`
  (`BENCH=1`-gated BM25 scale/p99 timings) benchmarked only the deleted
  `BM25Index` search layer, so it went with it — and the weekly CI cron that
  gated it (`schedule:` + `bench` job in ci.yml) is gone with the suite; `BENCH`
  is no longer read anywhere.

### Changed

- **A-plan repositioning (cache-preserving)**: the P1 transient output cap moved from
  `experimental.chat.messages.transform` (rewrote already-sent history = prefix break
  every time) to `tool.execute.after` (mutates bytes the provider has never seen —
  structurally cannot break the cache). The four-class classifier, CCR store and
  `.tool-outputs/` original dump are reused; `deep_expand` pointer text unchanged.
  Truncation is deterministic, applied at most once per output within the
  bounded recent-callID window (`PROCESSED_CALL_ID_LIMIT` = 500; the marker
  guard still skips already-pointer-marked output), and clips by code points
  (`clip()`-style) so astral characters and CJK extension ideographs are never
  split into lone surrogates. The v2 adapter now
  writes the capped bytes back onto the event result (content face first —
  `normalizeContent` ignores the string `output` when a content array exists).
- **Checkpoint disk cap + rotation**: `checkpoint.raw.json` is capped at 20MB per
  file (over-cap dumps keep the newest messages, stay valid JSON, and record a
  `truncation` block; a single oversized message is clipped surrogate-safely);
  previous dumps rotate into `.deep-memory/checkpoints/` and only the newest 3
  dumps survive on disk. Heuristics extraction still runs on the full in-memory
  list — the cap bounds only the disk backup, never compression behavior. When a
  dump was truncated, `checkpoint.md` records one `已截断` line with the dump pointer.
  (20MB / 3 dumps are the defaults the owner ratified on 2026-12-22.)
- **`/checkpoint` command** downgraded to read-only inspection of the checkpoint
  artifacts.
- **e2e/verification scripts** reworked for the stripped surface (`e2e-real-bugs`
  retired — its regressions were all memory-layer); `verify:release` = verify + e2e:v2.

### Added

- `src/hooks/tool-execute-after.ts` (capture-time cap), `src/extract/checkpoint-store.ts`
  (dump cap + rotation), `src/shared/compression-config.ts`; tests for the cap
  (determinism / once-per-output / CJK surrogate boundary) and the disk cap
  (truncation, rotation retention, checkpoint.md record).
- README section **与 reeve 共存**: hook registration order convention (deep-memory
  after reeve) and byte-passing semantics for `tool.execute.after` / `context`.
  A counterpart section exists in `reeve/README.md`「与 deep-memory 0.17 共存」,
  but it is separately maintained and currently lags (see the README scope note:
  it still mentions removed O17 aging-out error truncation, a nonexistent
  path 6 duplicate call, and omits attachment-only trailing user messages).

## D2 batch — compression-layer alignment (H8 方案 B 批次 2 / H9)

### Changed

- **Typed retention table (D2 ①)**: the classifier's four classes
  (transient / stale / summarize / preserve) are now an explicit config table —
  each row takes `keep` / `expand` / `delete`. Defaults reproduce the shipped
  safe behavior on the three paths the table governs (transient=expand,
  stale=delete, summarize=expand, preserve=keep; `preserve` is keep-only).
  Configured via the plugin options tuple
  (`compression.retention.*`, v1) or `DEEP_MEMORY_RETENTION_{TRANSIENT,STALE,SUMMARIZE,PRESERVE}`
  env vars (v2 hosts). `preserve=delete` and `preserve=expand` are coerced to
  `keep` — decision-bearing outputs are never destroyed or rewritten.
  Documented in README ("Typed retention table").
- **Per-turn pruning boundary redrawn (D2 ②)**: only old tool results and old
  error details may be cleaned. The LLMLingua-style assistant-text line filter
  (`compressAssistantText`) is gone — assistant prose is decision text and is
  never rewritten by the automatic per-turn paths (the agent-requested
  `context_compress` application may replace it with a reversible marker).
  Error-detail purge keeps the error string and the engine-real identifying
  inputs of the built-in tools (command / workdir / filePath / offset / limit /
  path / include / pattern / query / url / prompt / description / subagent_type /
  task_id / operation / line / character / server / uri / tool / error — lsp,
  read, the `invalid` validation tool and the MCP
  resource tools included; `apply_patch` joins the protected tools, so its
  input incl. patchText never reaches the purge). The allow-list is KEY-based,
  not per-tool: tools outside the known parameter face keep only colliding
  keys plus their error string. Purge no longer reaches into the protected
  tail (zones are byte-inviolate). Inline `<thinking>`-tag stripping (O19)
  removed with it.
- **Per-turn output capping removed entirely (类盲帽收编, D2 ② follow-up)**:
  oversized summarize outputs are now capped once at capture time
  (`tool.execute.after`, same DEFAULT_CAPS sizes, CCR + `.tool-outputs/` dump),
  alongside the transient line-window cap — the per-turn pipeline
  (`single-pass`) never CAPS/truncates mid-history output bytes. The other
  declared history-rewriting paths remain, each firing on its own event: the
  boundary-② cleaners (old-error input purge, superseded-duplicate marking),
  the owner-accepted injected-noise removal (path 2), the
  wire-correctness pairing pin, and the G9 proactive annotation. No claim is
  made that a session with no error/duplicate events stays byte-identical —
  only the cap class has stopped rewriting old output bytes.
  `preserve` outputs are keep-only (never capped at capture, never rewritten).
- **O17 removed — old tool-error truncation is gone (cache-first, quant-verified
  2026-12-22)**: the per-turn path that rewrote an old `tool` part whose
  `state.error.length` exceeded 100 UTF-16 code units to its first 100 code
  units + `... [truncated]` (and its `tool_errors_truncated` stats counter) is removed.
  Synthetic quant over a 36-turn session measured its cost as two one-time
  rewrites (turns 10/18, 141/123 bytes, 264 B total). It was NOT the last path
  rewriting already-sent history — the declared boundary-② cleaners
  (old-error input purge, superseded-duplicate marking), the owner-accepted
  injected-noise removal (path 2), pairing pin and G9 annotation still rewrite
  sent bytes on their own events (see the entry above). O17 was removed because it
  fired on aging alone, with no agent request and no new noise/duplicate event.
  Error strings now stay byte-identical in every zone (head, tail, cleanable
  zone); nothing in `messages.transform` rewrites `state.error`.
- **stale=expand keeps the pre-edit original on both channels**: the
  context_compress application now persists the original to `.tool-outputs/`
  (`stageOriginalOutput`, 原文预落盘) before marking `[OUTDATED …]`, and
  mirrors it into CCR — deep_expand is the pointer, the dump the durable copy.
- **CCR lazy-sweep threshold aligned with the retrieval TTL (③)**: the
  in-memory sweep now evicts at 30min, matching `ccr.ts`'s `CCR_TTL_MS` —
  `deep_expand`'s documented window (previously the sweep destroyed entries at
  5min while the TTL still promised 30).
- **O15 deprecated (D2 ③, cache-first)**: the per-turn strip of
  reasoning/thinking parts from assistant messages aging out of the protected
  tail — plus the openrouter `reasoning_details` metadata strip — is gone. A
  strip keyed on tail-aging rewrote fresh bytes every turn (GLM effort=max ⇒
  reasoning on every assistant turn): a standing per-turn cache break. Moving
  the strip to the compaction boundary is not expressible on the v1 compacting
  face (`{sessionID}` → `{context, prompt}`; the host builds the compaction
  request from its own store), so the whole path was removed per the owner's
  directive; reasoning now survives until the host's own compaction destroys it
  with the rest of the pre-summary history. The pairing pin no longer treats
  reasoning as non-substantive (0.16.14's special case existed only for the
  stripper).
- **Compacting hook downgraded to checkpoint-only (D2 ④)**: the 1,397B
  structured compaction prompt replacement and the G3 5-file post-compact
  re-injection chain are removed. The hook now captures `checkpoint.md` +
  `checkpoint.raw.json` (capped + rotated) and pushes exactly one stable index
  line (`Prior conversation archived to …`). The native summary runs unbundled
  — the wrapper maintenance surface is gone (H9-D4).

### Added

- `src/compress/placeholder.ts` — frozen destructive-clear infrastructure,
  **built but not wired** (D2 ⑤): `placeholderFor` renders byte-idempotent
  placeholders (no timestamps / turn numbers / length drift / classification
  verdicts in the input shape — H9-Q4), `stageOriginalOutput` persists the full
  original to `.tool-outputs/` before any inline replacement. The
  clear_tool_uses-style trigger scheduler remains frozen (GLM invalidation
  recompute pricing unobtainable — H8 B.2 owner ruling), so no production
  call site invokes `placeholderFor`; `stageOriginalOutput` has two production
  callers today — the `stale: "expand"` retention action (messages.transform)
  and the capture-time summarize cap (tool.execute.after).
- README section **中文安全声明**: pure heuristic byte rules only; no
  English supervised/learned compressor (arXiv 2608.26175).
- Tests: placeholder byte-idempotence lock, typed-retention resolver matrix,
  per-turn boundary (decision text / error evidence / tail-zone inviolate),
  post-O15 wire pairing, checkpoint-only compacting, 10-turn mid-history byte
  constancy, structure-heavy dump-cap precision.
- D3 batch: `placeholderFor` / `outputHash` / `originalDumpPath` /
  `stageOriginalOutput` re-exported from the plugin entry so the SHIPPED bundle
  carries the frozen-infra primitives verifiably; `e2e:v2` extended 38 → 50
  checks — capture-time cap on a real engine `glob` (provider never sees the
  original bytes, pointer → dump linkage), 4-compaction rotation to exactly
  `CHECKPOINT_KEEP` = 3 dumps, compacting checkpoint-only (`prompt=none`,
  retired structured prompt on no request, index line on the compaction call),
  and placeholder byte-idempotence asserted against `dist/index.js`.

### Removed

- `src/extract/summarize.ts` (`STRUCTURED_COMPACTION_PROMPT` + `HANDOFF_PREFIX`)
  — unused after the checkpoint-only downgrade; `tests/hooks/post-compact-reinject.test.ts`
  — the G3 chain it covered is gone.
- Dead stats fields: `DeepCompressionStats.nudgeInjected` / `jsonCrushed`
  (always-zero since the memory-layer strip) and
  `toolOutputCompressed` / `ccrStored` (their only producer was the removed
  per-turn cap).

## Doc note — host-panel cache-hit-rate semantics

Once the compression / checkpoint paths are in effect, the cache-hit-rate
shown in the host panel measures the reuse of the parts this plugin did NOT
rewrite — not the session's overall prefix reuse. In long sessions the
owner-accepted rewriting paths (the injected-noise removal, the G9
proactive-expansion annotation, `context_compress` applications — each the
declared exceptions in the CACHE DISCIPLINE list above) fire on their own
events and invalidate the cached prefix from the first changed message
onward, so the panel's hit rate can drop in exactly the sessions the plugin
is doing its job. That is expected behavior, not a regression.

# 0.16.14 — the pin no longer trusts reasoning parts to survive

## Fixed

- **The pairing pin now accounts for reasoning stripping.** The 0.16.13 pin
  runs before the reasoning-stripper and counted reasoning parts as
  substantive content — so a [reasoning + whitespace text + tool] assistant
  was skipped by the pin, then reduced by the stripper to exactly the doomed
  [whitespace text + tool] shape (live-observed again on EL7 after 0.16.13:
  the same two orphaned tool results at the compaction boundary). The pin now
  treats reasoning/thinking parts as non-substantive and fires before the
  stripper removes them.

# 0.16.13 — tool-bearing assistants are pinned to the wire

## Fixed

- **Assistants carrying tool parts can no longer fall off the wire.** The
  0.16.11 reasoning guard covered one trigger (reasoning stripping); this
  release makes the invariant unconditional: any assistant message with tool
  parts but only whitespace text gets a minimal non-whitespace text part
  ("(tool call)") appended — first thing in the transform, over ALL messages
  including the protected head and short conversations, so the engine's wire
  conversion can never drop the message while its tool results still emit.
  The live orphan sat exactly there: inside the protected head, created by
  the engine's own compaction boundary (14:18), which is why 0.16.11's
  mid-zone-only pin did not clear it. Verified live on EL7 after both fixes:
  a DeepSeek turn on the previously-poisoned session still failed with the
  orphan error, the pin deployed, and the next turn is the deciding capture.

# 0.16.11 — reasoning stripping can no longer orphan tool results

## Fixed

- **Stripping reasoning no longer orphans tool results on the wire.** The
  transform removed reasoning parts from old assistant messages; when such a
  message's only remaining text was whitespace (the model answered with
  reasoning + a tool call and no prose), the message arrived at the provider
  as [whitespace text + tool part] — and the engine's wire conversion drops
  assistant messages with empty text while still emitting their tool results.
  Result: a `tool` message with no preceding `tool_calls`, which strict
  providers (DeepSeek) reject for the whole request —
  `Messages with role 'tool' must be a response to a preceding message with
  'tool_calls'` — while lenient providers accept it, which is why the failure
  looked model-specific. The transform now keeps the reasoning part when
  stripping would leave a tool-bearing message without substantive content
  (messages without tool parts strip as before).

# 0.16.10 — one spawn per idle, even when the host delivers it twice

## Fixed

- **Duplicate delivery of one idle can no longer spawn two consolidations.**
  The cooldown check ran before the `await`-ed agent probe and the attempt was
  recorded after it, so two invocations of the same idle both passed the check
  and each spawned a sub-session (observed live: two children in the same
  second). The attempt is now recorded immediately after the check, and a
  project-level guard also refuses to start a consolidation while another one
  is still awaiting its result.

# 0.16.9 — one instance per project, even when the host races itself

## Fixed

- **Concurrent setups for the same directory no longer create two live
  instances.** Building the hooks is async, so the directory memo (0.16.7)
  only helped once the first build had finished; two setups racing for the
  same location each built their own instance, each subscribed to events, and
  every idle then spawned TWO consolidation sub-sessions (observed live: two
  "Memory Consolidation" children in the same second). The memo now stores the
  in-flight promise, so the second caller waits for the first build instead of
  starting another.

# 0.16.8 — session events stay inside their own project

## Fixed

- **Idle/compaction events from other projects are ignored.** v2 broadcasts
  every session event to every plugin instance together with the owning
  location; the plugin acted on `session.idle` regardless. With N projects that
  have a `MEMORY.md`, ONE idle could spawn up to N consolidations — each one
  processing a project nobody was working in (observed live: a session in
  `/tmp/dm-verify` spawned a consolidation of an unrelated 22 KB project
  memory). Events now carry `locationDirectory` and are skipped unless it
  matches this instance's project. Events without a location (v1 hosts) keep
  the previous behaviour.

# 0.16.7 — consolidation targets the right project

## Fixed

- **The plugin is memoized per project directory, not once per process.** v2
  hosts instantiate plugins per location, but the hooks were cached under a
  single global key: every location after the first reused the first
  location's `projectPath`, `PluginState` and client. The visible damage was
  consolidation operating on the **first project's** `MEMORY.md` (a session in
  one project could consolidate, or fail to consolidate, another project's
  memory — observed on a host where 9 consolidation runs processed a different
  project's memory while every related session lived elsewhere), and per-project
  counters being shared. The memo now holds one entry per directory; v1 hosts
  (single location) are unaffected.

# 0.16.6 — consolidation can no longer loop forever

## Fixed

- **Idle/compaction consolidation can no longer loop forever.** Every failure
  exit (LLM error, validation reject, spawn throw, missing session id, pending
  timeout) now records a failure; after `maxFailures` consecutive failures
  (default 3) consolidation is disabled until process restart, with one log +
  toast on the first give-up. Success resets the budget. The compaction path
  also resets the trigger counters on success — it previously never did, which
  kept `shouldConsolidate()` permanently true after an applied consolidation.
  (Incident: 9 doomed consolidation sub-sessions in 40 minutes on a v2 host.)
- **Sub-sessions run the intended agent and model on v2 engines.** v2 prompt
  payloads have no `agent`/`model` fields — the old prompt-body fields were
  silently dropped and the host's default-agent chain picked the persona
  instead (observed as consolidation running as an orchestrator agent). The
  agent and model now ride `session.create`, which every engine accepts; the
  v2 client adapter forwards both, with the model mapped to the v2
  `{providerID, id}` shape.
- **Pending results are no longer lost on the first idle tick.** A spawned
  sub-session is re-polled until it produces a terminal assistant message;
  pending entries older than `pendingTimeoutMs` (default 15 min) are consumed
  and counted as a failure instead of being silently dropped.

## Added

- **Agent precheck before every spawn**: if the configured agent does not exist
  on the host, consolidation is skipped with a single warning instead of
  running the wrong persona. The probe never blocks on uncertainty (no list
  face, unrecognized payload, probe error → spawn proceeds as before).
- **The plugin's first config surface** — v1 hosts via the plugin options
  tuple: `plugin: ["@bd7pil/opencode-deep-memory", { consolidation: { enabled,
  agent, maxFailures, pendingTimeoutMs } }]`; everywhere (including v2 hosts)
  via `DEEP_MEMORY_CONSOLIDATION`, `DEEP_MEMORY_CONSOLIDATION_AGENT`,
  `DEEP_MEMORY_CONSOLIDATION_MAX_FAILURES`,
  `DEEP_MEMORY_CONSOLIDATION_PENDING_TIMEOUT_MS`. Numbers are clamped to sane
  ranges; defaults: enabled, `"general"`, 3, 15 min.
- Regression suite `tests/hooks/consolidation-guard.test.ts` (15 tests) that
  replays the incident end to end through the plugin entry: missing agent →
  no spawn, three LLM errors → give-up until restart, unfinished sub-session →
  pending kept and re-polled then timed out, `session.create` carries
  agent+model, success applies with a `.bak` backup.
- Documentation link gate (`npm run check:links`): relative links must
  resolve, and same-repo GitHub blob/tree links must point at an existing path.
  It runs in CI and as the first step of `npm run verify`.

# 0.16.5 — coverage gate, CI mainline, and release hygiene

## Changed

- Coverage hard floor in `vitest.config.ts` with 521 tests; CI mainline is
  Node 24 (Node 20 remains an engines-floor compatibility leg), and a weekly
  benchmark cron keeps the timing suite honest.
- Removed a dead `src/extract` barrel; no runtime behavior change.
- README gains an explicit Install section (v1 `plugin` and v2 `plugins`), the
  current version, project links, and the correct requirement set.
- `package.json` adds `author` and `publishConfig`; issue templates gain titles
  and an issue-template config; the GitHub repository description is plain text.
- Publish workflow: duplicate-version guard, concurrency/timeout, npm ci,
  pinned npm 11.5.1, and a GitHub Release generated from this changelog.

# 0.16.4 — open-source hygiene, bundled-dependency notice, Windows tests

## Added

- **`THIRD-PARTY.md`** with the MIT license text of **zod 4.1.8**, which is
  compiled into `dist/` (`tsup` `noExternal`). The file is listed in
  `package.json#files` and asserted by the publish workflow — a bundled
  dependency is redistributed, so its notice must ship.
- `SECURITY.md` (data handling: memory files contain conversation excerpts),
  `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, issue/PR templates and Dependabot.
- `package.json` now declares `homepage` and `bugs`.

## Fixed

- The five Windows-only failures in `tests/shared/paths.test.ts`: assertions
  compared `path.join` output against POSIX literals (`/proj`). They now use
  `resolve(...)` / `join(...)` so the suite is green on Windows and POSIX.

## Tooling

- Biome lint-only gate (`npm run lint`), formatting deliberately not enforced;
  it is part of `verify` and runs in CI.
- CI reports coverage (`npm run test:coverage`); no threshold yet.
- `e2e:v2` stub/engine ports are overridable (`E2E_V2_STUB_PORT`,
  `E2E_V2_ENGINE_PORT`) so the gate can run on a machine where 4711 is already
  held by an unrelated local service.

No runtime behaviour change.

# 0.16.3 — loadable as a directory, and a declaration a provisioner can read

## Added

- **Root `index.js`** (`export { default } from "./dist/index.js"`). opencode v2
  resolves a **directory** plugin target to `<dir>/index.js` / `<dir>/server.*`
  and never reads `package.json`; without this file a directory install needed a
  hand-written wrapper. The v2 gate now points at the repository root itself and
  passes 38/38, so both install shapes load the same code:
  package name → `main`, directory → `index.js`.
- **`provision.json`** — the install contract read by provisioning tools: package
  or directory form, and the post-install checks. It contains no host-specific
  paths beyond the conventional `~/.ocrc/components` fallback.
- **No runtime peer dependency.** The only thing this package used from
  `@opencode-ai/plugin` was the two-line `tool()` helper (`input => input`, with
  `schema = zod`). It is now bundled locally (`src/shared/tool.ts` + zod), so a
  directory install in an air-gapped host no longer fails with `Cannot find
  package '@opencode-ai/plugin'`. The peer is no longer declared.

## Fixed (release hygiene)

- **Publish gate now runs the full suite** (`verify:release`: typecheck, build,
  test, smoke, e2e, `e2e:real-bugs`, `e2e:v2`) instead of the subset that let the
  0.14.1 trio ship green. The workflow also rejects a tag that does not match
  `package.json`, and asserts the tarball contains `dist/index.js`, `index.js`
  and `provision.json`.
- **`e2e:v2` runs on Windows** (platform package mapping, `npm.cmd` spawn,
  Windows `tar.exe`, best-effort cleanup), so the gate is reproducible on the
  development machine and not only on CI.
- **`docs/` is no longer gitignored** while being tracked; `.zcode/` is ignored.
- **Scrubbed host/employer-specific fixtures** (private-network IPs, instrument
  model names) from the v2 lab seeds, test fixtures and comments.

---

# 0.16.2 — the v2 gate now asserts the session.idle path

The real-engine gate claimed to cover the idle path but did not: v2 emits no
`session.idle`, and the v1 handler `return`s **silently** below the consolidation
threshold, so "no error" proved nothing. It is now asserted end to end.

## Added (test gate)

- **The idle path is directly asserted**, 11 checks: the simulated session starts
  from an accumulated MEMORY.md so the handler runs past its threshold, and the
  gate then asserts the spawn, the anti-cascade guard, cooldown-bounded
  re-spawns, the apply branch, the pending file, and that the child session the
  plugin created really exists on the engine under the recorded parent.
- **The apply branch proves the v2 read face works.** It reads the sub-session's
  last assistant message through the v2 client adapter (`ctx.session.context`),
  which is the replacement for the `session.messages` that v2 does not have.
- **A channel regression assertion**: the retired 0.15.x last-user-message
  channel (`<deep-memory-context>`) must not reappear anywhere in flight.
- **The injected block is measured as itself.** Earlier versions of the gate
  hashed the *whole* system prompt, which the harness legitimately moves as files
  appear during a session (the plugin writes MEMORY.md, checkpoints and the
  pending file). That made a passing property look like a failure and vice versa;
  the gate now extracts and hashes the `<deep-memory-stable>` block, and reports
  whole-prefix reuse as an observation instead of asserting on it.
- **Per-run log isolation.** The engine appends its debug log, so counts
  accumulated across runs — a two-run history once read as "two consolidation
  spawns", i.e. a cascade that never happened.

## Fixed (release pipeline — this blocked the 0.16.2 publish)

- **`npm test` could not pass on a clean checkout, so neither could
  `npm run verify`.** `tests/tools/memory-store.realshape.test.ts` loads the
  BUILT `dist/` on purpose (it validates the artifact a host actually loads),
  but `verify` and `ci.yml` both ran `test` BEFORE `build` — and `dist/` is
  gitignored, so on a clean checkout the import failed with
  `Failed to load url .../dist/index.js`. It passed locally only because a
  previous build had left `dist/` lying around.
  This is why CI has been **red on `main` since 0.15.1** and why the `v0.15.1`
  publish run failed: `publish.yml` runs `npm run verify`, i.e. the same broken
  order. Fixed from both directions: the test now declares its own dependency
  (it builds `dist` if missing, so `npm test` alone works on a clean clone), and
  `verify` / `ci.yml` build before testing, which is the convention the other
  artifact tests (`smoke`, `e2e`) already relied on.

## Fixed (documentation)

- The README storage tree placed `.pending-consolidation.json` inside
  `<project>/.deep-memory/`. It is written to the **project root**, which the
  gate now verifies.

# 0.16.1 — measured summary-block placement

Stage 4 asked for the mid-array summary splice to be replaced with
"append-then-cut". Measuring it first (`npm run measure:summary-placement`, added
here) showed the instruction's premise does not hold on this code path, so the
change shipped is conditional instead. Numbers and the full deviation record:
`docs/research/stage4-cache-work.md`.

## Changed

- **Summary-block placement is now chosen from the pass's own result.**
  When the compression pass rewrote history, splicing at `cutoff` was measured to
  cost **exactly nothing** — the cached prefix ends at the first rewrite, not at
  the insert — so the ordered placement is kept (all four candidate placements
  tie: 17 messages / 7202 chars re-prefilled). When the pass rewrote **nothing**,
  the insert is the only mutation and the splice re-prefilled the entire retained
  tail (**8 messages / 656 chars**); there the summary is appended instead
  (**0 / 0**). Marking the compressed zone's old assistant messages now runs
  before the insert so that decision can be made on the real result.
- A "no index shift" placement that anchors the summary to the compressed zone's
  last message was measured as well and is **worse** than the splice
  (9 messages / 738 chars), so it was not shipped.
- The summary is never dropped: in the no-compression case it is appended rather
  than discarded, so the agent's `context_compress(summary=...)` content survives.

## Added

- `scripts/measure-summary-placement.mts` — a reproducible, engine-free
  measurement of the four candidate placements plus the shipped policy, scored by
  cached-prefix length. Exposed as `npm run measure:summary-placement`.
- `tests/hooks/summary-placement.test.ts` — asserts the summary precedes the
  retained tail when the pass compressed something, that the retained tail keeps
  its bytes when it did not, and that exactly one summary block is inserted.
- `docs/research/stage4-cache-work.md` — the decision record for all three Stage 4
  items, including the deviation from the literal append-then-cut instruction.

# 0.16.0 — opencode v2 re-adaptation on 2.0.32 + prompt-cache work

Re-verified the whole v2 adapter against a real **opencode 2.0.32** engine and
rebuilt it around what the engine actually does. The 0.15.0 adapter was written
against a 2.0.27 spike whose central premise does not reproduce on 2.0.32.
Evidence for every change: `docs/research/v2-032-respike.md`.

## Fixed (v2 — each of these was silently broken on a real v2 host)

- **Memory tools never reached the model.** The adapter called the v1 `tool`
  map as if it were a function; the v2 registry takes `ctx.tool.transform(editor
  => editor.add(...))` with a **required** `options.namespace`, without which a
  tool lands in the registry but not the agent's tool list. All seven tools now
  register. The v1 key is split on its first underscore (`memory_search` →
  namespace `memory` + name `search`) so the model still sees the bare names the
  frozen TOOL_HINT refers to.
- **`tool.execute.after` never fired.** `ctx.tool.hook("*")` is not a valid v2
  hook name; the only names are `execute.before` / `execute.after`. Repomap
  read-tracking and stale-read edit-tracking work again.
- **Every event was dropped.** `ctx.event.subscribe` returns an AsyncIterable,
  not a callback registration — the returned iterable was never consumed. On top
  of that, v2 emits **no `session.idle` and no `session.compacted`**; those are
  now mapped from `session.execution.succeeded` and `session.compaction.started`.
  This restores idle-triggered memory consolidation (the primary consolidation
  path), compaction pressure calibration, the compaction audit log and
  `session.deleted` cleanup.
- **`bestModel()` was always undefined**, so the consolidation sub-session was
  spawned with no model: `chat.params` is bridged onto the `context` payload,
  which is the only place v2 exposes agent/model.
- **Compaction capture needed no fetch** — v2 hands the full message list to the
  `compaction` hook. The `client.session.messages` path is gone (that method does
  not exist on v2) and the read face is now `ctx.session.context`.
- **The read face is parsed correctly**: v2 tags entries `user` / `assistant` /
  `idle` / `compaction`. Non-conversational markers are dropped, because both v1
  call sites require the LAST entry to be an assistant message and a v2 list ends
  with an `idle` marker.

## Changed (v2 — cache profile)

- **The byte-stable memory block moved from the last user message back into a
  system part.** On 2.0.32 the host awaits `context` handlers and appended system
  parts do settle into the request, so the block joins the cached prefix instead
  of paying a boundary miss per turn. Appending also lands the auto cache
  breakpoint right after it, so no explicit `CacheHint` is set — manual hints
  count against the same four-breakpoint budget.
- **The disk warm-cache handoff is deleted** (`.deep-memory/.v2-warm-cache.json`,
  `warmBySession`, `applyMessages`). It existed only to work around mutations
  being lost across an `await`, which does not happen on 2.0.32; it also
  overwrote message content wholesale from the previous turn's snapshot.
- **Messages the bridge does not modify are returned by identity**, so an
  unchanged history stays byte-identical for the cache prefix.

## Fixed (v1 — pre-existing)

- **The once-per-session auto-search whisper was unreachable.**
  `state.consumeLastUserText()` was called by the system transform but nothing in
  `src/` ever called `recordLastUserText`. A new `chat.message` handler records
  the user's text; v2 feeds it from its `prompt` hook.
- **The proactive-expansion annotation was a cache bomb.** It appended up to
  3 KB of restored content to the compressed tool output it referred to — a part
  sitting mid-history, so the mutation invalidated every message after it. It now
  rides the last user message, bounding the cost to the bytes actually added, and
  is idempotent across the requests of one tool loop.
- **Nudge injection was not idempotent.** Without a stable marker the emergency
  nudge re-appended itself to the same tool output on every request, growing that
  output without bound and rewriting the tail each turn. Guarded by a per-kind
  marker prefix (the rendered text embeds a changing token count, so it cannot
  mark itself).

## Added

- `scripts/e2e-v2-lab.mjs` (`npm run e2e:v2`) — a real-engine gate that installs
  opencode v2, boots it in an isolated HOME against a stub LLM, and asserts tool
  visibility, tool execution, system-part settling, event-name mapping,
  compaction artifacts and prefix reuse. Wired into CI.
- `src/v2/v2-types.ts`, `src/v2/event-map.ts`, `src/v2/tool-bridge.ts` — the
  adapter split into the contract, the event vocabulary mapping and the tool
  conversion, with the v2 types vendored from `@opencode/plugin@2.0.32` (the
  published `PluginContext` omits 17 of the 26 faces the runtime hands over).
- `docs/research/v2-032-respike.md` — per-field evidence for every claim above.
- `docs/research/community-memory-plugins-2026-10.md` — survey of 20+ opencode
  memory/context plugins and the prompt-cache techniques they document.

## Removed

- `.deep-memory/.v2-warm-cache.json` from the documented storage layout.

## Tests

478 → 493 unit tests. New coverage: tool registration and naming, the JSON
Schema conversion, `execute.after` payload mapping, event-name normalization,
system-part byte stability across turns and across host reloads, tool-definition
ordering stability, the compaction mapping, `buildV2Client` over the real read
face, and nudge idempotency.

# 0.15.1 — tech-debt cleanup + test hardening

No API or behavior changes (except one real bug fix). Every gate re-verified:
typecheck + ~480 tests green twice in a row, smoke/e2e/e2e:real-bugs green,
dist shrank 602KB → 154KB.

## Fixed
- **Real ESM cache-invalidation bug** (`src/search/service.ts`): the
  `getSearchCacheMtime()` require chain threw under a pure-Node ESM host (the
  esbuild require shim is unavailable there), was silently swallowed by the
  surrounding try/catch, and left the search cache mtime at 0 — so
  `memory_store` followed by `memory_search` could serve a stale cache
  forever. It only ever worked because opencode happens to run on Bun.
  The three `require()` calls are now static imports; `src/` is require-free.
- **Search index never re-synced on mtime change** (`src/search/service.ts`):
  `search()` only built the index once (`ensureIndex`); the results-cache
  mtime check invalidated the *cache* but nothing re-diffed the *index*, so a
  content change whose post-write stat raced the kernel attribute cache (addEntry's
  own re-index skipped) left `memory_search` blind to the new entry until an
  unrelated file change. On a results-cache miss the reconciler now re-syncs
  (mtime-gated — unchanged files cost one stat each). Found by the new
  stability gate (the migrated cache test flaked ~1/15 runs before the fix).

## Removed
- **zod**: the repo's only zod use was one `z.string()` in memory-expand.
  Replaced with the `tool.schema` shape the other five tools already use —
  the "zero runtime dependencies" claim is now literally true and dist
  dropped from 602KB (74% zod, 47 locales) to 154KB.
- **Dead code**: `src/hooks/notify.ts` (0-call no-op), `src/repomap/index.ts`
  barrel, `hashProject`/`scheduleFilePath`/`sessionCheckpointDir`/
  `tryAcquireLock`/`dumpTrace` (all 0 src callers, supporting tests removed),
  `.npmignore` (files whitelist covers it, and its 7 DESIGN entries were all
  dangling).

## Changed
- `estimateTokens` unified on `src/shared/tokens.ts` (the pressure module's
  private CJK-aware variant is gone; the shared heuristic is the single
  implementation).
- Shared barrel (`src/shared/index.ts`) narrowed to the three symbols src/
  actually imports through it.
- Dangling `DESIGN*.md` references removed from 9 file headers; `PLAN_V5/V6`
  archived to `docs/plans/`; `CHANGELOG-V2.md` renamed `CHANGELOG.md`;
  README gained an opencode-v2 section (injection channel, warm-cache,
  storage tree) and the storage tree now lists `.v2-warm-cache.json` and
  `.tool-outputs/`.

## Tests (453 → 478, benchmark suite demoted to BENCH=1)
- **v2 bridge behaviors** (`tests/v2/entry.bridge.test.ts`, 19): disk warm-cache
  round-trip across setups, last-user-message injection, corrupt-cache
  rebuild, async refresh write-back, compaction mapping, HTTP fallback
  (non-2xx / reject / 2xx-normalize / auth-header shape), disposal (exactly
  once, single-fault tolerant), register-failure isolation, reduced-host
  no-op.
- **Compression-injection branch** (`tests/hooks/compression-inject.test.ts`,
  11): the `[compressed-block]` summary splice, deep_expand marker rewrite,
  keepRecent boundary, transient tool-output CCR path, plus direct
  maybeProactiveExpand tests (overlap threshold, throttle, size floor,
  ≤2 restores per turn).
- **Real-shape tool calls** (`tests/tools/memory-store.realshape.test.ts`,
  3): v0.14.1's Bug 1/2a/2b migrated from the dist script into vitest (loaded
  from `dist/` exactly like a real host); Bug 2c/3 stay in
  `scripts/e2e-real-bugs.mjs` (idle two-beat timing).
- **Assembly** (`tests/assembly.test.ts`, 5): smoke's hook-shape assertions
  + store → search → system-injection positive loop now run on every
  `npm test`; `src/index.ts` removed from coverage excludes.
- **Compacting spawn branches** (`tests/hooks/compacting-spawn.test.ts`, 4):
  cooldown suppression, session.create rejection swallowed, bestModel
  forwarded in promptAsync + pending persisted, spawned sub-session guard.
- **Stability**: the two mtime-granularity flaky tests now bump mtimes via
  `fs.utimes`; the benchmark suite (timing assertions) only runs with
  `BENCH=1`.
- **Shared fixtures**: `tests/helpers/mock-host.ts` consolidates the four
  verbatim mockClient copies + message factories + the v2 ctx bag.

## CI
- `npm run e2e:real-bugs` is now a required step in the push/PR workflow —
  the v0.14.1 gatekeeper no longer runs only before publish.

# 0.15.0 — opencode v2 support (batch D2)

First release that runs natively on **opencode 2.x** while keeping the 1.x
plugin entry working (dual-form export: v1 hosts call `default(input)`, v2
hosts read `default.setup`).

## Added
- **v2-native adapter** (`src/v2/entry.ts`): `{id, setup}` contract returning a
  disposer; `location.directory` mapping; re-registers all seven v1 hooks onto
  the v2 faces (`session.hook("context"/"prompt"/"compaction")`,
  `event.subscribe`, `tool.hook`).
- **v2 client adapter**: v1-shaped `client.session.messages/create/promptAsync`
  over the v2 ctx session face with a loopback HTTP fallback (Basic auth via
  `OPENCODE_SERVER_PASSWORD`/`OPENCODE_SERVER_PORT`), message-shape
  normalization (v2 flat `{role, content}` → v1 `{info, parts}`), and a
  no-op TUI face (v1 call sites already null-guard).
- **Cache regression suite** (`tests/v2/entry.test.ts`): pins the three
  cache-friendly invariants — messages.transform idempotency (second pass is
  byte-identical), context-hook sync safety (no awaits before mutation), and
  the golden hash of the injection payload (byte-stable across invocations
  with unchanged MEMORY.md).

## Changed
- **Injection channel on v2**: the memory payload rides on the last user
  message as a `<deep-memory-context>` block instead of the system array —
  on opencode v2 the session "context" hook does not await handler promises
  and system[] mutations were not reliably serialized into the LLM request,
  while user-message content mutations demonstrably land. The payload itself
  is byte-stable (mtime-cached), so this costs one cache miss per turn boundary
  and nothing otherwise.
- Warm-cache handoff lives in the project `.deep-memory/.v2-warm-cache.json`
  (cross-turn, disk-backed): the prompt hook (awaited by the host) seeds it,
  the context hook applies it synchronously.

## Removed
- Dead V4 repomap injector (`formatRepoMap`) — no production callers since
  the V4→V5 volatile-injection removal; `extractor` and `tracker` stay
  (checkpoint re-injection and tool-read tracking still use them).

## Verification (e5-lab isolated stack, opencode v2.0.27)
- Plugin loads natively (no wrapper), all faces register.
- Injection lands in the real LLM request (stub-captured bodies show the
  `<deep-memory-context>` block on every content turn).
- Forced compaction writes `checkpoint.md` + `checkpoint.raw.json` and
  returns 2-item post-compact context.
- 456 → 453 tests green (6 new cache invariants, 3 removed with the dead
  injector).

## 0.15.0 addendum — real-E2E bug regression script (batch D2 item 3)

`scripts/e2e-real-bugs.mjs` (also `npm run e2e:real-bugs`): the three v0.14.1
real-production bugs as scripted scenarios against the built dist —
1. memory_store with the exact real-call arg shape (no scope/type) stores
   successfully (zod .default() does not run outside the TUI);
2. write-time dedup catches exact duplicates of real '- content' entries and
   does NOT false-positive on short token-similar lines (the removed SimHash
   path);
3. the idle-apply path persists pending-consolidation consumption to disk
   (stale entries no longer resurrect across restarts) — asserted through the
   real spawn → consume → persist flow with the project-root pending file.
Driven through plugin hooks with mocked host clients (no opencode process
needed); complements the unit regressions already in tests/extract and
tests/hooks. 12 assertions, exit 1 on any failure.
