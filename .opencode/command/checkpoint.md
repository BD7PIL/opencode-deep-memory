---
description: Inspect the plugin's checkpoint artifacts (read-only)
---

Inspect the deep-memory checkpoint state for this project. Read-only — do NOT modify any file, do NOT run any memory consolidation.

1. Read `.deep-memory/checkpoint.md` (if present) and summarize its sections to the user: User Intent, Decisions, Constraints, Gotchas, File Changes.
2. Report the raw dump state:
   - `.deep-memory/checkpoint.raw.json` — size on disk (KB/MB) and, if the JSON carries a `truncation` record, state that the dump was truncated to the 20MB disk cap and how many messages were kept (keptMessages/totalMessages).
   - `.deep-memory/checkpoints/` — list the archived dumps with their sizes. Retention keeps the newest 3 dumps total (current + archives).
3. Remind the user how recovery works: `memory_expand(messageID)` restores a compressed message from the raw dump on disk; `read`/`grep` on a `.tool-outputs/` file reads the durable capture-time (or `stale=expand`) dump from disk. `deep_expand("<hash>")` restores only from the in-process CCR cache (30-minute TTL, LRU-evicted over 200 entries) — it does NOT read disk, and after expiry/restart it returns "expired or hash not found" even if the `.tool-outputs/` dump still exists; for durable recovery use the dump path via `read`/`grep`.

Keep the whole report under 20 lines.
