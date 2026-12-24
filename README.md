# opencode-deep-memory

> Rule-based context cleanup + recoverable compression for [OpenCode](https://github.com/anomalyco/opencode) — zero runtime dependencies.

**0.17.0 (compression-focused build):** the memory layer is removed. What stays is exactly the part the 2026 evidence supports (context-manager survey + cache-preserving compression deep-dive, archived in the project's evidence notes): deterministic noise reduction, a capture-time output cap that structurally preserves the provider prompt-cache prefix, agent-initiated compression, and a size-capped, rotated checkpoint dump that keeps originals recoverable.

Removed in 0.17.0: `memory_search` / `memory_store` / `memory_forget` / `memory_topic` tools, the BM25 index (`MEMORY.md`), idle/compaction memory-consolidation sub-sessions, the first-turn auto-search whisper, threshold/emergency/post-compact nudges, and the `system.transform` injection of MEMORY.md + TOOL_HINT. If you relied on those, stay on 0.16.x — cross-session memory now belongs to the host's own memory features.

## opencode v2 support

opencode v2 is a **separate release line under a different npm scope** (`@opencode/*`;
the v1 line is `@opencode-ai/*`). The plugin ships a **dual-form entry**, so a host
on either contract loads it from the same package.

| Host | Entry | Behavior |
|---|---|---|
| opencode 1.18.x+ (v1 `plugin` key) | default export | tool.execute.after, messages.transform, compacting, event, chat.params, tools |
| opencode 2.x (`plugins` key) | `{ id, setup }` | `setup` registers the same hooks on the v2 faces and returns a disposer |

The adapter is verified against a real **opencode 2.0.32** engine by `npm run e2e:v2`,
which CI runs on every push. Per-field evidence: [docs/research/v2-032-respike.md](docs/research/v2-032-respike.md).

v2 differences worth knowing:

- **No system-prompt injection.** The adapter registers no system-transform
  hook (the v1 `experimental.chat.system.transform` face no longer exists), so
  on the normal request path `event.system` is untouched and the system part
  of the provider prefix is byte-identical — compaction included (0.17.1): the
  compaction bridge no longer appends anything to `event.system`; the stable
  checkpoint index line rides the compaction request's MESSAGE STREAM tail
  instead (see the compaction hook section).
- **Event names differ.** v2 emits no `session.compacted`; the adapter maps
  `session.compaction.started` → `session.compacted`, so pressure calibration and
  the compaction audit log keep working. (`session.execution.succeeded` is still
  mapped to the v1 `session.idle` vocabulary; nothing currently consumes it.)
- **Tools** reach the agent only through `ctx.tool.transform(...)` with a required
  `options.namespace`. The adapter splits each v1 tool key on its first underscore
  (`context_compress` → namespace `context` + name `compress`), reproducing the v1
  names byte for byte.
- **`tool.execute.after` is the capture point.** The v1 handler caps the output in
  place and the adapter writes the capped bytes back onto `event.result` — content
  face first, because the engine's `normalizeContent` ignores the `output` string
  when a content array is present (opencode `packages/core/src/tool/runtime.ts:388-394`).
- **Compaction** is bridged via `ctx.session.hook("compaction")`. v2 hands over the
  full message list, so checkpoint capture needs no client fetch. Since 0.17.1
  the v1 handler also receives that list on its `messages` surface and runs the
  SAME `messages.transform` pipeline over it (byte symmetry with the primary
  requests — the compaction request's prefix is the cached transformed bytes,
  not raw DB bytes), and the archive-index line is appended as a TAIL MESSAGE
  of the stream; `event.system` stays untouched.
- **Registration**: add it to the v2 `plugins` array pointing at a **directory** (the
  host resolves `<dir>/index.js` and ignores `package.json` main). A v2 engine also
  still reads the v1 `plugin` key, but `plugins` is the supported one.
- **Diagnostics**: `DEEP_MEMORY_DEBUG=1` logs every registration and event mapping.

## Install

```bash
npm i @bd7pil/opencode-deep-memory
```

Requirements: Node.js >= 20; OpenCode 1.18.x (v1 `plugin` key) or OpenCode 2.x
(v2 `plugins` key).

```jsonc
// opencode.json (v2)
{
  "plugins": [
    "@bd7pil/opencode-deep-memory", // package → main → dist/index.js
    "/opt/deep-memory"              // directory → index.js → dist/index.js
  ]
}
```

`provision.json` at the package root states both forms and the post-install
checks. The package has no peer plugin dependency (`requiresPeer: []`), so a
provisioner can install it without knowing anything about it.

Project links: [CHANGELOG.md](CHANGELOG.md) · [CONTRIBUTING.md](CONTRIBUTING.md) ·
[SECURITY.md](SECURITY.md) · [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) ·
[LICENSE](LICENSE) · [THIRD-PARTY.md](THIRD-PARTY.md).

## What it does

| Capability | How |
|---|---|
| **Cap** oversized tool output at capture time | `tool.execute.after` — transient-class outputs (bash/grep/glob/find/search) are line-windowed and char-clipped ONCE, before the bytes ever reach the provider |
| **Keep the prompt cache intact** | the cap mutates bytes the provider has never seen; sent history is never rewritten by the cap |
| **Recover** capped output | full original dumped to `.tool-outputs/` + CCR — `deep_expand("<hash>")` or `read <dump path>` |
| **Recover** compressed messages | `memory_expand(messageID)` reads the raw checkpoint dump |
| **Compress** on demand (summary) | `context_compress(summary)` — main agent writes summary, applied next turn |
| **Compress** on demand (subagent) | `context_compress()` — background subagent generates the summary |
| **Checkpoint before compaction** | compacting hook → `checkpoint.md` + `checkpoint.raw.json` (20MB/file cap, newest-3 rotation) |
| **Handoff context** | one stable index line (`Prior conversation archived to …`) as a compaction message-stream tail message (0.17.1) — the native compaction prompt runs unbundled |

## Cache discipline (why the cap lives in `tool.execute.after`)

Provider prompt caches match the request **prefix**; the first differing token
breaks the cache for everything after it (Gemini's rule, verbatim; Anthropic
requires 100% identical prefix segments). GLM implicit caching behaves the same
way, and opencode sends no cache breakpoints on the GLM chat-completions route —
so on this stack, keeping the cache = keeping the prefix byte-stable.

Two consequences drive the 0.17 design:

1. **Everything `tool.execute.after` does is cache-free by construction.** The
   hook runs before the result is normalized and persisted, and the next request
   is the first one that ever contains those bytes (opencode
   `packages/core/src/tool.ts:278-305`). Capping there is not "breaking the
   cache" — it is "sending fewer new bytes".
2. **Almost everything `messages.transform` does rewrites already-sent history**
   and breaks the prefix from the first changed message onward — with two
   declared exceptions where no previously-sent byte changes: (a) when the
   agent-requested `context_compress` pass rewrote nothing, its summary block
   is appended as a new final message (appending costs zero); (b) the G9
   annotation on its TARGET user message (the last user message carrying text)
   adds only new bytes when that target message is the array end (the normal
   turn shape; when ANY message trails it — including an attachment-only user
   message — the append rewrites bytes from that position onward — see below).

The closed CACHE DISCIPLINE list (source-of-truth copy with line-level details
in `src/hooks/messages-transform.ts`, `CACHE DISCIPLINE` header):
1. Wire-correctness pairing pin — appends `(tool call)` to tool-bearing
   assistant messages whose text is whitespace-only (scans ALL messages,
   protected head included).
2. Removal of 100% harness-injected noise messages (`<system-reminder>` etc.) —
   first-3/last-8 window, assistant messages only; owner-accepted 2026-12-22.
3. G9 proactive-expansion annotation — appends the auto-restored preview to the
   target user message (the last user message carrying text); owner-accepted
   2026-12-22.
4. Agent-requested `context_compress` application — stale marking / CCR
   compression of old tool outputs, assistant-text CCR compression, and the
   summary-block insert (zone: index 2 to the agent-specified `keepRecent`
   cutoff; appended at the end when nothing else was rewritten).
5. Deep-compression pipeline (`single-pass`) — old-error input-field purge and
   superseded-duplicate marking (zone: index 2 to the ~4000-token protected
   tail; each object is rewritten at most once).

The automatic per-turn paths may only clean **old tool results**, **old error
   details**, and the owner-accepted automatic **removal of 100%
   harness-injected noise messages** (path 2). Failure evidence stays on the
   record: the error string is kept **verbatim** — O17's old
   `state.error.length > 100` (UTF-16 code units) truncation was removed on
   2026-12-22 (its aging-only rewrite cost 264 B
   across two turns in the 36-turn synthetic quant; it was NOT the last
   history-rewriting path — paths 1–5 above still rewrite sent bytes on their
   own events; no marker, no backup to lose); the
   identifying inputs of a failed call are never purged by
   the deep pipeline for the engine's built-in tools (the purge is keyed on a
   global input-key allow-list: keys outside it are dropped; tools outside the
   known parameter face keep only colliding keys — typically none — plus their
   error string). The built-in `invalid` tool's `{tool, error}` input keys are
   part of that keep-list. Decision text (assistant prose, reasoning) is never
   rewritten by the automatic passes — the agent-requested
   `context_compress` summary is the declared exception: it may replace
   assistant text with an in-process CCR-backed `deep_expand` marker (no
   `.tool-outputs/` dump for assistant text — the original is recoverable only
   while the CCR entry survives: 30-minute TTL in the plugin process). User messages are
   never rewritten — the single exception is the G9 annotation on the TARGET
   user message (the last user message carrying text — the query source;
   owner-accepted 2026-12-22); injected-noise removal touches
   assistant messages only. The clean-free zones are **per-path — there is no
   one shared head/tail window**: injected-noise removal stops at the first 3
   and last 8 messages (old-error truncation shared that loop until O17 was
   removed); the
   agent-requested `context_compress` application runs from index 2 to its own
   agent-specified `keepRecent` cutoff (which may reach past the last 8; the
   append-at-end branch above adds a message at the end instead); the deep
   pipeline (superseded-duplicate marking + old-error input-field purge) runs
   from index 2 to its own ~4000-token tail. A GLOBAL GATE covers paths
   2/4/5: the body returns early when `messages.length <= 11` (KEEP_RECENT 8
   + PROTECTED_HEAD 3), so nothing below that size is cleaned and a pending
   `context_compress` request is deferred (left pending) until the array grows
   past 11; path 5's old-error input purge additionally requires the error to
   be ≥4 turns old. The wire-correctness pairing pin
   (scans all messages, head included) and the G9 proactive-expansion
   annotation on the target user message are declared exceptions; the
   injected-noise removal (path 2) and the G9 annotation (path 3) carry the
   owner-accepted 2026-12-22 mark. G9's idempotency marker is per (message,
   hash): one pass may append up to 2 different-hash annotations to that
   target message (already-annotated hashes are filtered before the top-2
   pick, so new matches are not starved). While MORE than 2 matching hashes
   exist the per-pass quota DRAINS across passes: later passes (after the 3s
   throttle) keep appending the remaining ALREADY-MATCHED hashes to the same
   fixed message array even with no new CCR entry/message (pass 1: 2, pass 2:
   the next remaining, …; a fixed state is a no-op only once every matching
   hash is annotated). Query extraction excludes G9's own appended annotation
   parts, so restored preview entities never change the matching set. Each
   append rewrites bytes from that position onward only when any message
   trails the target user message (including an attachment-only user message). The
   per-turn aging strip of old reasoning
   parts (O15) is **deprecated** — it rewrote fresh bytes on every turn (one
   message ages out of the protected tail per turn; GLM effort=max puts
   reasoning on every assistant turn), a standing per-turn cache break. O17's
   per-turn old-error truncation is gone too (removed 2026-12-22, cache-first:
   an error string is never rewritten). The remaining history-rewriting paths
   are the wire-correctness
   pairing pin, harness-injected-noise message removal, the deep pipeline
   (which RUNS every turn but rewrites each object at most once: an old error
   part only when its age reaches ≥4 turns and non-identifying input keys are
   actually dropped; a superseded duplicate only when a newer identical copy
   appears — no agent request needed for those events), and agent-requested
   compression (`context_compress`) plus the G9 proactive restore annotation —
   each rewrite fires per matching event (G9 per (message, hash) annotation),
   not as a per-turn rewrite of already-clean history or a one-time cost for
   the whole session.

The truncation is deterministic for a fixed (tool, output, projectPath)
(same inputs → same bytes; the transient non-growth check embeds the
`.tool-outputs` pointer path) and applied at most
once per output within the bounded recent-callID window
(`PROCESSED_CALL_ID_LIMIT` = 500) plus a byte-level marker guard — replaying an
ancient evicted callID can be processed again, deterministically producing the
same bytes. A transient cap is applied only when the replacement (pointer +
`deep_expand` marker included) is strictly shorter in UTF-8 **bytes** than the
original. Head/tail
slicing (both the transient `clipUtf8Safe` and the summarize
`truncateMiddle`) uses code-point iteration in the `clip()` style of the
engine's own compaction
(`packages/core/src/session/compaction.ts:1290-1298`), so astral
characters — emoji, rare CJK extension ideographs — are never split into lone
surrogates (中文不劈半).

One semantics note for the host panel: once compression / checkpoint paths
are in effect, the panel's cache-hit-rate measures reuse of the parts this
plugin did NOT rewrite. In long sessions the owner-accepted rewriting paths
(e.g. the G9 proactive-expansion annotation) can lower that hit rate —
expected behavior, not a regression.

Two measured observations on how that metric behaves in practice: after a
compaction, the first request's cache hit rate legitimately drops to double
digits — the summarized prefix replaces the original bytes, a real miss —
then rebuilds to 99%+ within minutes as implicit caching re-covers the new
prefix. That dip is expected behavior, not a bug. And host panels round
per-step hit rates for display: on providers that report no cache-write
field (e.g. zhipuai), a step at 99.5%+ true hit rate displays as 100%. The
metric measures reuse of the byte-stable prefix; the per-request incremental
tokens (new tool/user messages) always count as uncached.

## 与 reeve 共存

[reeve](https://github.com/anomalyco/reeve) 0.5.0 registers hooks on the same
faces this plugin uses. Hooks execute **in registration order** (opencode
`packages/core/src/plugin/hooks.ts:81-107`), and each hook sees the bytes the
previous hook produced. Register deep-memory **after** reeve:

```jsonc
// opencode.json (v2)
{ "plugins": ["<reeve>", "<deep-memory>"] }  // ← order matters
```

| Face | Who sees the original bytes | Who produces the final bytes |
|---|---|---|
| `tool.execute.after` (v2) / `tool.execute.after` (v1) | reeve, first (raw tool result) | deep-memory, last — its capped bytes are what gets persisted and sent |
| `context` (v2) / `messages.transform` (v1) | reeve, first | deep-memory, last — its idempotent transforms produce the request bytes |

Byte-passing semantics this plugin relies on (and that the pinned order
guarantees):

- **`tool.execute.after`**: all mutations — reeve's rewrites and deep-memory's
  caps — happen before the result is normalized/persisted and before the next
  request. The provider never sees the pre-mutation bytes either way, so hook
  order does not change the cache outcome; it changes *whose* bytes are final.
  With deep-memory last, its cap is the final word and the `.tool-outputs` dump +
  `deep_expand` hash refer to bytes that match what was actually persisted.
- **If the order is inverted** (deep-memory before reeve): reeve's rewrite can
  overwrite deep-memory's capped bytes — the cap becomes void and the CCR
  original no longer matches the persisted text. That is a recovery-fidelity
  regression on deep-memory's side, **not** a cache regression (still zero
  pre-persistence rewrites).
- **`context` hook**: deep-memory's transforms are idempotent per class on a
  FIXED message array EXCEPT G9's per-pass quota: while more than 2 matching
  CCR hashes remain unannotated on the target user message, later passes
  (after the throttle) append the remaining already-matched hashes one batch
  per pass even with no new CCR entry or message; a pass with no unannotated
  match changes nothing. As the session grows, every new event is still a
  one-time prefix break: a newly aging-out injected message (path 2), a new
  duplicate call (path 5), or a newly matched
  CCR entry (path 3 / G9) each changes bytes once (see the CACHE DISCIPLINE list). G9's
  annotation marker is per (message, hash): one pass may append up to 2
  different-hash annotations to the target user message (the last user message
  carrying text), later passes append newly matched or quota-leftover hashes
  (not a one-time global cost), and every append rewrites bytes from the
  target user message position onward when any messages trail it (including an
  attachment-only user message).
  Running last therefore costs at most one re-prefill per mutation pass/EVENT
  as the session grows, not a permanent 0. reeve rewriting after deep-memory
  would similarly re-order whose bytes are final without changing the cache
  mechanics.
- **`compaction` hook**: deep-memory runs the same messages.transform pipeline
  over the compaction request's message list (0.17.1 byte-symmetry bridge) and
  appends one stable handoff line (the checkpoint index) as a tail message;
  reeve never replaces the compaction prompt either, so the two compose
  cleanly — ordering only affects the sequence of tail additions. One reeve
  side check remains: if reeve rewrites the `subagent` TOOL DESCRIPTION only
  in the context domain, the compaction request's tools bytes would diverge
  from the cached prefix (tool definitions are part of the prefix per zhipuai);
  reeve must cover the compaction path with the same rewrite or leave tools
  untouched everywhere.

> Scope note: this section is authoritative for deep-memory's own semantics.
> `reeve/README.md` has a separately maintained「与 deep-memory 0.17 共存」
> counterpart section; it is not auto-synced and currently lags (as of
> 2026-12-22 it still lists a removed aging-out error rewrite — O17 is gone and
> error strings are never rewritten — refers to a nonexistent "path 6"
> duplicate call — duplicate marking is path 5 — and omits the attachment-only
> trailing user message case). Fixing that file belongs to the reeve repo;
> where the two disagree, this section and the DM implementation are
> authoritative for deep-memory.

## Tools

| Tool | Purpose |
|---|---|
| `context_compress` | Agent-initiated compression with optional subagent summarization. With `summary`: main agent writes it. Without: a background subagent generates it (agent id configurable, see Configuration). |
| `deep_expand` | Restore the original of a capture-time-capped or `stale=expand` tool output from the **in-process CCR cache** (hash from the `[compressed — call deep_expand(...)]` marker). CCR is SHA-256-keyed (24 hex), TTL 30 minutes, LRU-evicted above 200 entries; it never reads disk — after expiry/restart use `read`/`grep` on the `.tool-outputs/` path. |
| `memory_expand` | Restore a compressed message's original content from `checkpoint.raw.json` on disk (legacy name kept: it is the reader half of the checkpoint recovery surface, not a memory-layer tool). |

### Recovery surfaces and their limits

- **`.tool-outputs/` dumps (durable disk):** capture-time capped outputs and
  `stale=expand` pre-edit read originals are written under `.tool-outputs/`.
  Read or grep those files directly; old dumps are pruned by the 7-day
  compaction-event cleanup.
- **CCR / `deep_expand("<24-hex>")` (in-process cache only):** a SHA-256-derived
  24-hex key kept in the plugin process (`CCR_TTL_MS` = 30 minutes), lazily
  swept and LRU-evicted when more than 200 entries exist (trimmed to 150). It
  never reads disk: once expired, evicted, or after a process restart,
  `deep_expand` returns "expired or hash not found" even if the
  `.tool-outputs/` file still exists.
- **`memory_expand(messageID)` (disk):** reads the raw dump from
  `checkpoint.raw.json`.
- **Assistant-text CCR replacement (path 4):** `context_compress` writes only
  CCR for assistant text — it does NOT create a `.tool-outputs/` dump — so that
  `[compressed — call deep_expand("...")]` marker is reversible only within the
  same in-process 30-minute CCR window, not across restarts.

## Commands

- `/checkpoint` — **read-only inspection** of the checkpoint artifacts: summarizes `checkpoint.md`, reports raw-dump size and truncation state, lists rotation archives. It no longer runs memory consolidation.

## Compaction hook

On compaction (manual `/compact`, auto threshold, overflow) the hook is
**checkpoint-only + byte-symmetric** (0.17.1): it never touches the compaction
prompt and never re-injects content.

1. Capture the full conversation → `checkpoint.raw.json`, capped at 20MB per file, previous dumps rotated into `.deep-memory/checkpoints/`, only the newest 3 dumps kept on disk. Over-cap dumps keep the NEWEST messages (valid JSON + a `truncation` record inside); a single oversized message is clipped with the same surrogate-safe clip as tool output (including strings inside arrays), never clipping structural/identity fields (`info.id`, `info.role`, `part.type`, `part.tool`, `state.status`, `callID`, `sessionID`) — if a message cannot fit without touching them it is dropped whole instead.
2. Extract heuristics (user intents, decisions, constraints, gotchas, file changes) **from the full in-memory list** — the disk cap never shapes extraction.
3. Render + write `checkpoint.md` (with a one-line `已截断` + dump-pointer record when truncation happened).
4. Hand over exactly one stable index line — `Prior conversation archived to <checkpoint.md path>` — as handoff context (原文索引). When the host exposes the compaction request's message list (`output.messages`; the v2 adapter bridges `event.messages` onto it), the hook FIRST runs the identical `messages.transform` pipeline over that list (0.17.1 byte-symmetry bridge — the provider implicit cache holds the TRANSFORMED bytes from the primary requests, so the compaction request must carry the same bytes or the prefix breaks; measured on a real auto-compaction 2026-12-24: unbridged prefix break at the system tail ≈ 131K tokens re-prefilled, first in-message break at message 8 ≈ 69K tokens), and then appends the index line as a TAIL MESSAGE of that stream — tail bytes are new bytes, so the cached prefix survives, and the summarizer still sees the pointer (the post-compaction context keeps knowing checkpoint.md exists and `deep_expand` can restore originals). On hosts without a message surface the line falls back to `output.context` per the v1 SDK contract. Known trade-off (H9 Q7): after the bridge the summarizer sees the capped/marked content — exactly what the primary requests showed the provider; the summary-quality impact is accepted and unmeasured. The native summary prompt runs unbundled: the former 1,397B structured-prompt replacement and the 5-file post-compact re-injection chain were removed with the 0.17 checkpoint-only downgrade.

The symmetry measurement is repeatable: `npx tsx scripts/diagnose-compaction-symmetry.mjs` (offline probe over the last `checkpoint.raw.json`; prints offsets/counters/hashes only, never message content).

No background LLM sessions, no fire-and-forget, no memory consolidation.

## 中文安全声明

本插件的全部压缩行为都是**纯启发式字节规则**：确定性截断（头尾窗口 + 码点对齐
剪裁）、占位符/标记替换、重复结果标记、磁盘原文转储。**不引入、也不会引入**任何
学习型/监督式压缩器或英文语料驱动的摘要模型——学术证据明确显示此类压缩器在中文上
基本失效（arXiv 2608.26175："Chinese essentially none"），而字节级规则对中英混排、
CJK 扩展汉字与 emoji 一视同仁（码点迭代不劈半代理对）。
可恢复性按路径限定：capture-time 截断的原文保留在 `.tool-outputs/` 转储（磁盘，7天清理）
与 CCR（`deep_expand`；仅进程内缓存，30 分钟 TTL，>200 条时 LRU 淘汰，不读盘）中；
`context_compress` 对助手文本的 CCR 替换只写内存 CCR、不写 `.tool-outputs/`，故仅在
30 分钟进程内可恢复；`checkpoint.raw.json` 保留压缩前的会话消息（受 20MB 磁盘帽
限制）。但默认配置存在一条**不可恢复**的清理：`stale: "delete"`（默认）把编辑前的
旧 read 输出替换为纯 `[OUTDATED …]` 标记，不写 CCR/dump（只有 `stale: "expand"`
才启用双通道恢复）。旧错误串不再被截断（O17 已于 2026-12-22 移除，错误串原样保留）。
因此「压缩永不单向破坏」仅在可恢复
路径上成立，不覆盖上述默认清理。

## Storage

```
<project>/
└── .deep-memory/
    ├── checkpoint.md              last compaction extraction (incl. 已截断 record)
    ├── checkpoint.raw.json        current raw dump (≤20MB; memory_expand reads this)
    ├── checkpoints/               rotation archive — newest 3 dumps total on disk
    │   └── checkpoint-<UTC mtime>-<seq>.raw.json
    ├── .compaction-log.jsonl      compaction audit trail
    ├── .index-state.json          (legacy; unused since 0.17)
    └── .tool-outputs/             full originals of capped tool outputs (7-day cleanup)
```

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `DEEP_MEMORY_DEBUG` | off | `1` = debug log, `trace` = +hook I/O |
| `DEEP_MEMORY_PROJECT_SUBDIR` | `.deep-memory` | Project data directory name |
| `DEEP_MEMORY_GLOBAL_ROOT` | `~/.local/share/opencode/deep-memory` | Global root (currently only a placeholder — nothing global is read or written in 0.17) |
| `DEEP_MEMORY_COMPRESSION_AGENT` | `general` | Agent id the `context_compress` summarization sub-session runs as. `DEEP_MEMORY_CONSOLIDATION_AGENT` is honored as a legacy fallback |
| `DEEP_MEMORY_RETENTION_TRANSIENT` | `expand` | Typed retention row for transient-class tools (bash/grep/glob/find/search) |
| `DEEP_MEMORY_RETENTION_STALE` | `delete` | Typed retention row for outdated reads / superseded duplicates |
| `DEEP_MEMORY_RETENTION_SUMMARIZE` | `expand` | Typed retention row for everything else non-protected (read/webfetch/…) |
| `DEEP_MEMORY_RETENTION_PRESERVE` | `keep` | Typed retention row for decision-bearing tools (edit/write/todowrite/question/deep_expand/…) |

### Typed retention table (classifier 四类 → keep/expand/delete)

The table governs the class-driven actions on tool OUTPUTS: each class has an
explicit action — `keep` (that row's action leaves the bytes untouched),
`expand` (inline replacement, original recoverable), `delete` (inline marker,
original not preserved). **Defaults reproduce the shipped safe behavior on the
three cap-bearing paths** (`preserve` is keep-only); nothing changes until you
edit a row.

Scope limit of `keep` (outside this table): the boundary-② cleaner
(old-error input-field purge) AND the owner-accepted harness-injected-message
removal (path 2) do NOT consult retention — both still run even with every row
set to `keep` (old error strings are
never truncated; O17 removed 2026-12-22). Duplicate marking is gated by the `stale` row (so
`summarize=keep` does not stop superseded duplicates from being marked).
`transient=keep` / `summarize=keep` disable that row's capture-time cap;
`stale=keep` leaves outdated reads/duplicates verbatim.

| Class | Tools | Default | Default behavior | `keep` | `expand` | `delete` |
|---|---|---|---|---|---|---|
| `transient` | bash/grep/glob/find/search (legacy `search` name; opencode 1.18.31's `websearch` currently lands in `summarize`) | `expand` | capture-time cap (head/tail window) + `.tool-outputs/` dump + CCR (`deep_expand`) | full output, no cap | default | capped window without recovery dump/CCR |
| `stale` | read of an edited file; superseded duplicate calls | `delete` | `[OUTDATED …]` marker, original not preserved (stale by definition) | bytes stay | edited-read: pre-edit original kept in CCR + `.tool-outputs/` dump + marker with `deep_expand` hash; superseded duplicates: old copy marked only, no dump/CCR (the identical content lives on in the newer call) | default |
| `summarize` | read/webfetch/… non-protected | `expand` | capture-time cap of oversized outputs + `.tool-outputs/` dump + CCR (`deep_expand`) | full output, no cap | default | capped at capture without recovery |
| `preserve` | edit/write/apply_patch/todowrite/question/deep_expand/… | `keep` | untouched | default | — | **coerced to `keep`** — decision-bearing outputs are never destroyed |

Config precedence (lowest → highest): built-in defaults → env vars → plugin
options tuple (v1 hosts). When both an options value and its env var are set,
the options tuple wins (`resolveCompressionConfig`: `raw ?? fromEnv`); v2
hosts have no options tuple, so env vars are the override there:

```jsonc
// opencode.json (v1 plugin tuple)
{
  "plugin": [
    "@bd7pil/opencode-deep-memory",
    { "compression": { "agent": "general", "retention": { "stale": "expand", "summarize": "keep" } } }
  ]
}
```

```bash
# env (works on v1 and v2)
DEEP_MEMORY_RETENTION_STALE=expand
```

The former `consolidation` option key and the `DEEP_MEMORY_CONSOLIDATION{,_MAX_FAILURES,_PENDING_TIMEOUT_MS}`
env vars were removed with the memory layer.

## Disk caps

| Artifact | Cap | Retention |
|---|---|---|
| `checkpoint.raw.json` (each dump) | 20 MB per file — over-cap dumps are truncated to the newest messages, never re-fetched or re-compressed | newest 3 dumps total (current + archives), oldest deleted on rotation |
| `.tool-outputs/*` | — | files older than 7 days deleted on compaction events |

The 20MB per-file cap and the 3-dump retention are the defaults the owner
ratified on 2026-12-22（业主追认的默认值）— baseline values, not measured
limits.

The caps bound only the disk backup. They never change what is sent to the
model: extraction runs on the full in-memory message list, and no compression
behavior keys off file sizes.

## Development

```bash
npm install
npm run lint      # Biome, lint-only (formatting is not enforced)
npm run verify    # check-links + lint + typecheck + build + test + smoke + e2e
npm run test:coverage   # coverage with a hard floor (vitest.config.ts thresholds, only ratchets up)
npm run e2e:v2    # real opencode v2 engine against a stub LLM
```

The published tarball bundles zod; its license text ships in
[THIRD-PARTY.md](THIRD-PARTY.md).

## Evidence base (compression-relevant)

- **Prefix caching**: Gemini — "The first token that differs between two requests breaks the cache for everything after it" (aistudio.google.com/docs/caching, read 2026-12); Anthropic — "Cache hits require 100 percent identical prompt segments" (platform.claude.com, read 2026-12); GLM — implicit cache, hit price ≈50% of standard (docs.bigmodel.cn, read 2026-12). opencode engine facts: `applyCachePolicy` sends no breakpoints for implicit-cache models; `tool.execute.after` mutations persist before normalization; the engine's own media eviction moves cut points in batches to preserve the prefix.
- **Compression damage is quantified**: `/compact` keeps 53% of rules after one round, 10% after five (arXiv 2608.22752); compression tuned for the current question performs no better than random deletion on later ones (arXiv 2610.27301); learned extractive compressors essentially fail on Chinese (arXiv 2608.26175) — hence rules-only, byte-level truncation here.
- **Reversibility**: DTOC and Folio (arXiv 2611.16627) — "reversibility is critical"; originals on disk + pointers, never destructive-only rewrites.
- **Production anchors**: opencode engine `clip()` surrogate-pair guard (compaction.ts), Cline capture-time output caps, Claude Code microCompact file re-injection.

## License

MIT. See [LICENSE](LICENSE) and [THIRD-PARTY.md](THIRD-PARTY.md) (the bundled
zod 4.1.8 notice).
