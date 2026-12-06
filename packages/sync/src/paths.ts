/**
 * Where riddler keeps its state.
 *
 * Everything lives outside the operator's folder (ARCHITECTURE-DIAGRAMS.md §5.10). The one
 * file riddler expects inside a canvas root is `.riddlerignore`, which the operator writes.
 */

import { homedir } from "node:os";
import { join } from "node:path";

/** Honours XDG_STATE_HOME so a test, or a second instance, can be fully isolated. */
export function stateRoot(env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env["XDG_STATE_HOME"];
  if (xdg !== undefined && xdg.length > 0) return join(xdg, "riddler");
  return join(homedir(), ".local", "state", "riddler");
}

export interface RoomPaths {
  dir: string;
  gitDir: string;
  roomFile: string;
  contextDir: string;
  outboxDir: string;
  /**
   * Files peers have attached to messages.
   *
   * 🔴 Deliberately NOT the canvas root. An attachment is a copy of one file somebody sent
   * you, the way an email carries one — it has not joined the shared folder, it is not
   * versioned, and it must not be. Writing it into the root would sync it straight back to
   * everyone, show up as a change the receiver never made, and land in their git history.
   */
  inboxDir: string;
}

export function roomPaths(roomId: string, env?: NodeJS.ProcessEnv): RoomPaths {
  const dir = join(stateRoot(env), "rooms", roomId);
  return {
    dir,
    gitDir: join(dir, "git"),
    roomFile: join(dir, "room.json"),
    contextDir: join(dir, "context"),
    outboxDir: join(dir, "outbox"),
    inboxDir: join(dir, "inbox"),
  };
}

export function configFile(env?: NodeJS.ProcessEnv): string {
  return join(stateRoot(env), "config.json");
}
