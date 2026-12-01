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
}

export function roomPaths(roomId: string, env?: NodeJS.ProcessEnv): RoomPaths {
  const dir = join(stateRoot(env), "rooms", roomId);
  return {
    dir,
    gitDir: join(dir, "git"),
    roomFile: join(dir, "room.json"),
    contextDir: join(dir, "context"),
    outboxDir: join(dir, "outbox"),
  };
}

export function configFile(env?: NodeJS.ProcessEnv): string {
  return join(stateRoot(env), "config.json");
}
