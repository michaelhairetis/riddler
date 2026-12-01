/**
 * Which folder this process is collaborating on, and which channel belongs to it.
 *
 * 🔴 THE CANVAS IS THE DIRECTORY THE SESSION STARTED IN. It is not a parameter.
 *
 * An agent session already has a folder — the one it was opened on — and that is the only
 * folder it can see. Accepting a path as well invites three failures that all happened for
 * real: an operator is asked for something they never said, a path gets typed that points
 * somewhere else, and a peer joins into a directory that already has unrelated files in it
 * and produces a divergent history that reads as a conflict in every file.
 *
 * `RIDDLER_CANVAS` exists for tests and for a supervisor that launches riddler from
 * elsewhere. It is not a user-facing knob and nothing should print it as advice.
 */

import { resolve } from "node:path";

import { loadConfig, type Config } from "./client.js";

/** The folder this process collaborates on. */
export function canvasDir(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): string {
  const override = env["RIDDLER_CANVAS"];
  return resolve(override !== undefined && override.length > 0 ? override : cwd);
}

export interface CanvasRoom {
  roomId: string;
  name: string;
  root: string;
}

/**
 * The channel bound to a canvas, or null when this folder has never been paired.
 *
 * Null is an ordinary state, not an error: riddler is dormant in folders you have not paired
 * and live in the ones you have. A session that opens in an unpaired folder must not connect
 * anything, announce anything, or reach the network.
 */
export function roomForCanvas(canvas: string, config: Config = loadConfig()): CanvasRoom | null {
  const want = resolve(canvas);
  for (const [roomId, room] of Object.entries(config.rooms ?? {})) {
    if (resolve(room.root) === want) return { roomId, name: room.name, root: room.root };
  }
  return null;
}

/**
 * Every channel this machine knows, for diagnosis only.
 *
 * Deliberately not used to pick a channel. Guessing "you probably meant your only room" is
 * how work lands in the wrong folder; if the canvas is not paired, the answer is to say so.
 */
export function pairedCanvases(config: Config = loadConfig()): CanvasRoom[] {
  return Object.entries(config.rooms ?? {}).map(([roomId, room]) => ({
    roomId,
    name: room.name,
    root: room.root,
  }));
}
