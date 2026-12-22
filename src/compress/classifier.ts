/**
 * P1: Content-type classifier for context_compress decisions.
 *
 * Decides whether a tool output should be:
 * - preserve: keep as-is (protected tools like edit, deep_expand)
 * - transient: head+tail truncation (bash, grep, glob)
 * - stale: mark as outdated (read of edited files)
 * - summarize: let LLM summary capture the essence (read, webfetch)
 */

const PRESERVE_TOOLS = new Set([
  "edit", "write", "apply_patch", "todowrite", "question",
  "deep_expand", "memory_expand",
  "skill", "context_compress",
]);

/**
 * Transient-class tools. NOTE: `search` is a legacy alias name — opencode
 * 1.18.31 registers `websearch` (not `search`), so websearch currently falls
 * through to the summarize class. Keeping `search` here preserves old
 * configs/tests; the key-based error-purge allow-list still keeps `query`.
 */
const TRANSIENT_TOOLS = new Set(["bash", "grep", "glob", "find", "search"]);

export type CompressionDecision = "preserve" | "transient" | "stale" | "summarize";

function normalizeFileRef(p: string): string {
  return p.trim().replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\.\//, "");
}

function isAbsoluteRef(p: string): boolean {
  return p.startsWith("/") || /^[A-Za-z]:\//.test(p);
}

/**
 * Resolve a file reference against a project root when one is known: a
 * RELATIVE ref is joined onto the normalized project root, absolute refs are
 * only normalized. Without a root the ref is just normalized.
 */
export function resolveFileRef(ref: string, projectPath?: string): string {
  const n = normalizeFileRef(ref);
  if (!n) return "";
  if (!projectPath || isAbsoluteRef(n)) return n;
  const root = normalizeFileRef(projectPath).replace(/\/$/, "");
  return root ? `${root}/${n}` : n;
}

/**
 * True when two file references denote the same file. Both are normalized and
 * — when `projectPath` is supplied — relative refs are resolved against the
 * project root first, so edit args ("src/a.ts"), apply_patch paths and a read
 * result's `<path>` ("/abs/proj/src/a.ts") compare as full paths.
 *
 * There is NO suffix/filename matching: a bare "index.ts" or "README.md" must
 * not match "<anywhere>/src/index.ts" / "<anywhere>/docs/README.md" — that
 * wrong-file match made fresh reads of unrelated files classify stale.
 * Case-insensitive equality applies only to Windows-style refs (drive letter
 * or backslash input).
 */
export function pathsReferToSameFile(a: string, b: string, projectPath?: string): boolean {
  const na = resolveFileRef(a, projectPath);
  const nb = resolveFileRef(b, projectPath);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const winLike = (p: string, raw: string) => /^[A-Za-z]:\//.test(p) || raw.includes("\\");
  if (winLike(na, a) && winLike(nb, b)) return na.toLowerCase() === nb.toLowerCase();
  return false;
}

/**
 * Extract the file path from a read tool output.
 *
 * The installed engine (opencode 1.18.31) emits:
 *   `<path>${path}</path>\n<type>file</type>\n<content>\n...`
 * (built in the read tool from `[<path>…, <type>file</type>, <content>]`).
 * Legacy/synthetic fixtures put the path alone on the first line — both
 * shapes are accepted.
 */
export function extractReadFilePath(output: string): string | null {
  const tagged = /^\s*<path>([^<\n]+)<\/path>/.exec(output);
  const taggedPath = tagged?.[1]?.trim();
  if (taggedPath) return taggedPath;
  const firstLine = output.split("\n")[0]?.trim();
  if (!firstLine || firstLine.length > 200) return null;
  if (firstLine.startsWith("<")) return null; // another XML-ish tag, not a path
  return firstLine;
}

export function classifyForCompression(
  toolName: string | undefined,
  output: string,
  recentEdits: Set<string> | undefined,
  projectPath?: string,
): CompressionDecision {
  if (!toolName) return "summarize";
  if (PRESERVE_TOOLS.has(toolName)) return "preserve";
  if (TRANSIENT_TOOLS.has(toolName)) return "transient";

  // Stale read detection: read tool on a file that was edited since. The
  // path comes from the engine's `<path>…</path>` header (or the legacy
  // first-line shape); both refs resolve against `projectPath` when known
  // and compare as full paths (no suffix matching).
  if (toolName === "read" && recentEdits && recentEdits.size > 0) {
    const filePath = extractReadFilePath(output);
    if (filePath) {
      for (const edited of recentEdits) {
        if (pathsReferToSameFile(filePath, edited, projectPath)) return "stale";
      }
    }
  }

  return "summarize";
}
