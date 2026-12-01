/**
 * One room, one live process.
 *
 * Two `riddler run` invocations against the same room would both hold the shadow repo and
 * race on `git add`, which is a corruption risk rather than a nuisance. The lock makes the
 * second one refuse with an explanation instead.
 *
 * Stale locks are expected, not exceptional: a terminal closed with SIGKILL leaves one
 * behind. The pid is recorded so a lock belonging to a dead process can be reclaimed
 * safely, which is the difference between a guard and a trap.
 */

import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { roomPaths } from "@riddler/sync";

export interface RoomLock {
  release(): void;
}

interface LockFile {
  pid: number;
  startedAt: string;
}

function isAlive(pid: number): boolean {
  try {
    // Signal 0 tests for existence without delivering anything.
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function acquireRoomLock(roomId: string): RoomLock {
  const paths = roomPaths(roomId);
  mkdirSync(paths.dir, { recursive: true });
  const path = join(paths.dir, "run.lock");

  try {
    const existing = JSON.parse(readFileSync(path, "utf8")) as LockFile;
    if (existing.pid !== process.pid && isAlive(existing.pid)) {
      throw new Error(
        `room ${roomId} is already open in another session (pid ${existing.pid}, since ${existing.startedAt})`,
      );
    }
    // The holder is gone. Reclaiming is safe and is the common case after a hard kill.
  } catch (error) {
    // A missing or unreadable lock file is fine; a live holder is not.
    if (error instanceof Error && error.message.startsWith("room ")) throw error;
  }

  writeFileSync(path, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }), "utf8");

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    rmSync(path, { force: true });
  };
  // Covers a clean exit; signal handlers cover the operator closing the session.
  process.on("exit", release);
  return { release };
}
