/**
 * Vitest global setup: isolate the typed-retention / compression-agent env
 * surface from the host machine.
 *
 * `resolveCompressionConfig()` defaults to `process.env` (documented v2 config
 * surface: DEEP_MEMORY_RETENTION_*, DEEP_MEMORY_COMPRESSION_AGENT,
 * DEEP_MEMORY_CONSOLIDATION_AGENT). A developer or CI machine that exports
 * e.g. DEEP_MEMORY_RETENTION_TRANSIENT=keep would otherwise change the v2
 * write-back tests' behavior and fail `npm test` for a documented config.
 * Snapshot and clear those variables before each test, restore after the file
 * finishes.
 */
import { beforeAll, beforeEach, afterAll } from "vitest";

const EXACT_KEYS = [
  "DEEP_MEMORY_COMPRESSION_AGENT",
  "DEEP_MEMORY_CONSOLIDATION_AGENT",
] as const;
const RETENTION_PREFIX = "DEEP_MEMORY_RETENTION_";

const saved = new Map<string, string | undefined>();

function clearCompressionEnv(): void {
  for (const key of Object.keys(process.env)) {
    if (!EXACT_KEYS.includes(key as (typeof EXACT_KEYS)[number]) && !key.startsWith(RETENTION_PREFIX)) {
      continue;
    }
    if (!saved.has(key)) saved.set(key, process.env[key]);
    delete process.env[key];
  }
}

beforeAll(clearCompressionEnv);
beforeEach(clearCompressionEnv);
afterAll(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  saved.clear();
});
