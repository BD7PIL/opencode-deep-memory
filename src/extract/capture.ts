/**
 * Checkpoint capture — fetch messages from SDK and write checkpoint.raw.json.
 *
 * Called by the compacting hook before the host destroys the conversation.
 * Writes a raw JSON dump that can be re-read for heuristic extraction.
 *
 * Disk discipline (checkpoint-store): the dump is capped at 20MB per file and
 * rotated — the previous current dump moves into .deep-memory/checkpoints/ and
 * only the newest 3 dumps survive on disk. Truncation applies to the DISK
 * backup only; the full in-memory message list is still returned for heuristic
 * extraction (the cap never shapes compression behavior).
 */

import { writeFile, mkdir } from "node:fs/promises";
import path from "node:path";

import type { Logger } from "../shared/log.js";
import { checkpointRawPath } from "../shared/paths.js";
import { acquireLock } from "../shared/lock.js";
import { capRawDump, rotateRawDumps, type RawDumpTruncation } from "./checkpoint-store.js";

/** Minimal client shape needed — avoids importing full PluginInput type. */
interface SessionClient {
  session: {
    messages(opts: {
      path: { id: string };
      query?: { directory?: string; limit?: number };
    }): Promise<{ data: Array<{ info: unknown; parts: unknown[] }> | undefined }>;
  };
}

export interface CaptureArgs {
  client: SessionClient;
  sessionID: string;
  projectPath: string;
  logger?: Logger;
}

export interface CaptureResult {
  messageCount: number;
  rawFilePath: string;
  /** The full in-memory message list (heuristics must not depend on the disk cap). */
  messages?: Array<{ info: unknown; parts: unknown[] }>;
  /** Present when the disk dump exceeded the per-file cap and was truncated. */
  truncation?: RawDumpTruncation;
}

/**
 * Fetch all messages for a session and write them to checkpoint.raw.json.
 *
 * Defensive: returns empty result instead of throwing when no data.
 */
export async function captureMessages(args: CaptureArgs): Promise<CaptureResult> {
  const { client, sessionID, projectPath, logger } = args;

  let result: { data: Array<{ info: unknown; parts: unknown[] }> | undefined };
  try {
    result = await client.session.messages({ path: { id: sessionID } });
  } catch (err) {
    logger?.warn("captureMessages: SDK call failed", {
      sessionID,
      error: err instanceof Error ? err.message : String(err),
    });
    return { messageCount: 0, rawFilePath: "" };
  }

  if (!result.data || result.data.length === 0) {
    logger?.warn("captureMessages: no messages returned", { sessionID });
    return { messageCount: 0, rawFilePath: "" };
  }

  const rawFilePath = checkpointRawPath(projectPath, sessionID);
  const dump = {
    capturedAt: new Date().toISOString(),
    sessionID,
    messageCount: result.data.length,
    messages: result.data,
  };

  const capped = capRawDump(dump);
  if (capped.truncated) {
    logger?.warn("captureMessages: raw dump truncated to disk cap", {
      sessionID,
      ...capped.truncation,
    });
  }

  // Ensure directory exists before locking
  await mkdir(path.dirname(rawFilePath), { recursive: true });

  // Rotate AND write under the SAME lock: rotateRawDumps moves the previous
  // current dump to the archive; without the lock a concurrent capture could
  // interleave rotate/write and lose one dump entirely.
  const release = await acquireLock(rawFilePath);
  try {
    // Rotate first: the previous current dump becomes an archive, retention prunes.
    try {
      const rotation = await rotateRawDumps(projectPath);
      if (rotation.archived) {
        logger?.debug("captureMessages: archived previous raw dump", {
          archive: rotation.archived,
          pruned: rotation.pruned.length,
        });
      }
    } catch (err) {
      logger?.warn("captureMessages: rotation failed (non-fatal)", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    await writeFile(rawFilePath, capped.payload, "utf-8");
  } finally {
    release();
  }

  logger?.debug("captureMessages: wrote raw checkpoint", {
    sessionID,
    messageCount: result.data.length,
    rawFilePath,
    truncated: capped.truncated,
  });

  return {
    messageCount: result.data.length,
    rawFilePath,
    messages: result.data,
    ...(capped.truncation ? { truncation: capped.truncation } : {}),
  };
}
