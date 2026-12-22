/**
 * Checkpoint rotation fallback: a failed archive rename (cross-volume / locked)
 * must be swallowed — the rotation reports no archive and never loses the
 * current dump, so the caller's subsequent write still lands.
 *
 * `rename` is mocked module-wide to forward to the real implementation by
 * default; this test rejects it once. Kept in its own file so the module mock
 * cannot leak into the real-filesystem rotation tests.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, rename: vi.fn(actual.rename) };
});

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as fsp from "node:fs/promises";
import { rotateRawDumps } from "../../src/extract/checkpoint-store.js";

describe("rotateRawDumps rename-failure fallback", () => {
  let project: string;

  beforeEach(() => {
    project = fs.mkdtempSync(path.join(os.tmpdir(), "dm-ckpt-rename-"));
  });

  afterEach(() => {
    fs.rmSync(project, { recursive: true, force: true });
  });

  it("swallows a rename failure: no archive reported, current dump stays, rotation resolves", async () => {
    const deepDir = path.join(project, ".deep-memory");
    fs.mkdirSync(deepDir, { recursive: true });
    const currentPath = path.join(deepDir, "checkpoint.raw.json");
    fs.writeFileSync(currentPath, "old dump", "utf8");

    const renameMock = vi.mocked(fsp.rename);
    renameMock.mockRejectedValueOnce(new Error("EXDEV: simulated cross-volume rename failure"));

    const result = await rotateRawDumps(project);

    expect(renameMock).toHaveBeenCalledTimes(1);
    expect(result.archived).toBeUndefined();
    expect(result.pruned).toEqual([]);
    // The source is untouched (not lost by the failed rename) and no archive
    // file was created.
    expect(fs.readFileSync(currentPath, "utf8")).toBe("old dump");
    const archiveDir = path.join(deepDir, "checkpoints");
    expect(fs.readdirSync(archiveDir)).toEqual([]);
  });
});
