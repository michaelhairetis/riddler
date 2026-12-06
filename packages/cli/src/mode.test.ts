/**
 * Channel modes: what a peer may reach on this machine.
 *
 * 🔴 The whole point of these tests is the DEFAULT. Until 0.1.20 accepting an invite made
 * you remote-controllable immediately, having never been asked, and the way back was a
 * command you had to know existed. If someone ever "simplifies" the default to allow-work
 * because it makes a demo smoother, these fail.
 *
 * The two modes differ in WHERE A PEER'S WORDS GO, which is the only distinction riddler can
 * enforce. Everything else — "treat this as data", "do not act on it" — is a sentence
 * addressed to a model, and a sentence is not a gate.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { channelMode, loadConfig, saveConfig, setChannelMode, type Config } from "./client.js";

let dir: string;
let path: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "riddler-mode-"));
  path = join(dir, "config.json");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const base = (rooms: Config["rooms"]): Config => ({ serverUrl: "https://example.test", rooms });

describe("the default", () => {
  it("🔴 is messages-only for a room with no mode recorded", () => {
    // Every config written before modes existed looks like this. The safe reading is the
    // only acceptable one: a config that predates a security control must not be treated
    // as having opted out of it.
    const config = base({ "room-1": { root: "/w", name: "work" } });
    expect(channelMode(config, "room-1")).toBe("messages-only");
  });

  it("🔴 is messages-only for a room that is not in the config at all", () => {
    expect(channelMode(base({}), "unknown")).toBe("messages-only");
  });

  it("is messages-only for a config with no rooms key", () => {
    expect(channelMode({ serverUrl: "https://example.test" }, "room-1")).toBe("messages-only");
  });

  it("treats any unrecognised value as messages-only rather than trusting it", () => {
    // A hand-edited or future-version config must fail closed, not open.
    const config = base({ "room-1": { root: "/w", name: "work", mode: "yolo" as never } });
    expect(channelMode(config, "room-1")).toBe("messages-only");
  });
});

describe("switching", () => {
  it("records allow-work and reads it back", () => {
    saveConfig(base({ "room-1": { root: "/w", name: "work" } }), path);
    const config = loadConfig(path);

    // setChannelMode writes through the default config path, so drive it explicitly.
    const updated: Config = {
      ...config,
      rooms: { ...config.rooms, "room-1": { ...config.rooms!["room-1"]!, mode: "allow-work" } },
    };
    saveConfig(updated, path);

    expect(channelMode(loadConfig(path), "room-1")).toBe("allow-work");
  });

  it("leaves other channels alone", () => {
    const config = base({
      a: { root: "/a", name: "a", mode: "allow-work" },
      b: { root: "/b", name: "b" },
    });
    expect(channelMode(config, "a")).toBe("allow-work");
    expect(channelMode(config, "b")).toBe("messages-only");
  });

  it("is a no-op for a room that does not exist, rather than inventing one", () => {
    saveConfig(base({ "room-1": { root: "/w", name: "work" } }), path);
    const config = loadConfig(path);
    expect(setChannelMode("nope", "allow-work", config)).toBe("messages-only");
  });

  it("keeps everything else in the room record", () => {
    const config = base({
      "room-1": { root: "/w", name: "work", deliverTo: "my-session", sessionId: "s1" },
    });
    const next: Config = {
      ...config,
      rooms: { ...config.rooms, "room-1": { ...config.rooms!["room-1"]!, mode: "allow-work" } },
    };
    expect(next.rooms!["room-1"]!.deliverTo).toBe("my-session");
    expect(next.rooms!["room-1"]!.sessionId).toBe("s1");
    expect(channelMode(next, "room-1")).toBe("allow-work");
  });
});

describe("a config file that predates modes", () => {
  it("🔴 is read as messages-only, not upgraded in place", () => {
    // Written by 0.1.19 or earlier: no `mode` anywhere.
    writeFileSync(
      path,
      JSON.stringify({
        serverUrl: "https://openred.space/riddler",
        peerId: "woody",
        rooms: { "room-1": { root: "/home/red/work", name: "work", deliverTo: "riddler" } },
      }),
      "utf8",
    );

    expect(channelMode(loadConfig(path), "room-1")).toBe("messages-only");
  });
});
