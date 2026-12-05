import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  aliasTakenBy,
  currentSession,
  inviteRecipients,
  isUnnamed,
  listPeers,
  peerLabels,
  rememberInviteSentTo,
  rememberPeer,
  rememberSeen,
  resolvePeer,
  roomForPeerHere,
  type PeerAlias,
} from "./peers.js";

const andrew = (rooms: string[]): PeerAlias => ({
  alias: "andrew",
  peerId: "andrew-box",
  rooms,
  addedAt: 0,
});

describe("a channel belongs to the session that opened it", () => {
  it("prefers the room this session opened", () => {
    // Two sessions both collaborating with andrew. Each must stay on its own channel.
    const rooms = { "room-a": { sessionId: "session-1" }, "room-b": { sessionId: "session-2" } };
    expect(roomForPeerHere(andrew(["room-a", "room-b"]), rooms, "session-2")).toEqual({ roomId: "room-b" });
    expect(roomForPeerHere(andrew(["room-a", "room-b"]), rooms, "session-1")).toEqual({ roomId: "room-a" });
  });

  it("🔴 refuses to guess when this session owns none of them", () => {
    // Silently picking would send work to a folder the operator is not looking at.
    const rooms = { "room-a": { sessionId: "session-1" }, "room-b": { sessionId: "session-2" } };
    const picked = roomForPeerHere(andrew(["room-a", "room-b"]), rooms, "session-3");
    expect(picked).toHaveProperty("ambiguous");
  });

  it("uses the only channel when there is just one", () => {
    const rooms = { "room-a": { sessionId: "session-1" } };
    expect(roomForPeerHere(andrew(["room-a"]), rooms, "session-9")).toEqual({ roomId: "room-a" });
  });

  it("works from a plain terminal, where there is no session to bind to", () => {
    const rooms = { "room-a": {} };
    expect(roomForPeerHere(andrew(["room-a"]), rooms, null)).toEqual({ roomId: "room-a" });
  });

  it("returns null for a peer with no channel at all", () => {
    expect(roomForPeerHere(andrew([]), {}, "session-1")).toBeNull();
  });

  it("reads the session id Claude Code exports to its children", () => {
    expect(currentSession({ CLAUDE_CODE_SESSION_ID: "abc-123" })).toBe("abc-123");
    expect(currentSession({})).toBeNull();
    expect(currentSession({ CLAUDE_CODE_SESSION_ID: "" })).toBeNull();
  });
});

/**
 * The address book on disk.
 *
 * 🔴 Every test here sets `XDG_STATE_HOME` to its own temp directory. `stateRoot()` reads the
 * environment on each call, so without this the suite would write into whoever ran it — the
 * same reason every `setup-agent` test injects its runner instead of letting the real `claude`
 * on a developer's PATH be found.
 */
describe("the address book, which fills itself in", () => {
  let state: string;
  let previous: string | undefined;

  beforeEach(() => {
    previous = process.env["XDG_STATE_HOME"];
    state = mkdtempSync(join(tmpdir(), "riddler-peers-"));
    process.env["XDG_STATE_HOME"] = state;
  });

  afterEach(() => {
    if (previous === undefined) delete process.env["XDG_STATE_HOME"];
    else process.env["XDG_STATE_HOME"] = previous;
    rmSync(state, { recursive: true, force: true });
  });

  it("records a peer it has seen, with no name, so there is something to name later", () => {
    // This is the whole point: a peer id belongs to the machine at the far end and used to
    // appear only in scrollback, so `riddler peer add` needed a string the operator did not
    // have. An arrival now files itself.
    rememberSeen("andrew-box", "room-a");
    const [peer] = listPeers();
    expect(peer?.peerId).toBe("andrew-box");
    expect(peer?.auto).toBe(true);
    expect(peer?.rooms).toEqual(["room-a"]);
    expect(peer?.lastSeen).toBeGreaterThan(0);
  });

  it("does not put an unnamed peer in the label map", () => {
    // A placeholder's alias IS its peer id, so labelling it would render `andrew-box
    // (andrew-box)` in every listing.
    rememberSeen("andrew-box", "room-a");
    expect(peerLabels()).toEqual({});
  });

  it("never overwrites a name with a later sighting", () => {
    rememberPeer("Andrew", "andrew-box", "room-a", "andrew@example.com");
    rememberSeen("andrew-box", "room-b");
    const [peer] = listPeers();
    expect(peer?.alias).toBe("Andrew");
    expect(peer?.email).toBe("andrew@example.com");
    expect(peer?.auto).toBeUndefined();
    // The new channel is still recorded; only the name is protected.
    expect(peer?.rooms).toEqual(["room-a", "room-b"]);
  });

  it("🔴 folds the auto record away when the peer is named, instead of keeping both", () => {
    // Two writers, one peer. Leaving both records would show the same machine twice in
    // `riddler list` — once named, once not — and `resolvePeer` would then call it ambiguous
    // and refuse to send anything to either.
    rememberSeen("andrew-box", "room-a");
    rememberPeer("Andrew", "andrew-box", undefined, "andrew@example.com");

    expect(listPeers()).toHaveLength(1);
    const [peer] = listPeers();
    expect(peer?.alias).toBe("Andrew");
    // The room the sighting knew about survives the fold.
    expect(peer?.rooms).toEqual(["room-a"]);
    expect(peer?.lastSeen).toBeGreaterThan(0);
    expect(resolvePeer("Andrew")).toHaveProperty("peer");
    expect(resolvePeer("andrew-box")).toHaveProperty("peer");
  });

  it("renames without leaving the old name behind", () => {
    rememberPeer("Andy", "andrew-box");
    rememberPeer("Andrew", "andrew-box");
    expect(listPeers()).toHaveLength(1);
    expect(listPeers()[0]?.alias).toBe("Andrew");
  });

  it("labels a peer with its contact note when there is one, and the bare name when not", () => {
    rememberPeer("Andrew", "andrew-box", undefined, "andrew@example.com");
    rememberPeer("my laptop", "mike-laptop");
    expect(peerLabels()).toEqual({
      "andrew-box": "Andrew <andrew@example.com>",
      "mike-laptop": "my laptop",
    });
  });

  it("🔴 reports a name that already means somebody else, rather than stealing it", () => {
    // Last-write-wins by alias would drop Andrew's record entirely and send every later
    // `tell "Andrew"` to Dave's machine, with nothing in the output saying so.
    rememberPeer("Andrew", "andrew-box");
    expect(aliasTakenBy("Andrew", "dave-wk")).toBe("andrew-box");
    // Case and spacing are normalised, so the collision is caught however it is typed.
    expect(aliasTakenBy("  ANDREW ", "dave-wk")).toBe("andrew-box");
    // Pointing a name at the peer it already means is a rename, and stays allowed.
    expect(aliasTakenBy("Andrew", "andrew-box")).toBeNull();
    expect(aliasTakenBy("Sara", "dave-wk")).toBeNull();
  });

  it("keeps a note of who an invite went to, and that note never leaves this machine", () => {
    rememberInviteSentTo("RDL1-C4V32DDD", "room-a", "andrew@example.com");
    expect(inviteRecipients()["RDL1-C4V32DDD"]).toMatchObject({
      to: "andrew@example.com",
      roomId: "room-a",
    });
  });
});

describe("a peer the channel registered under its own id", () => {
  let state: string;
  let previous: string | undefined;

  beforeEach(() => {
    previous = process.env["XDG_STATE_HOME"];
    state = mkdtempSync(join(tmpdir(), "riddler-peers-"));
    process.env["XDG_STATE_HOME"] = state;
  });
  afterEach(() => {
    if (previous === undefined) delete process.env["XDG_STATE_HOME"];
    else process.env["XDG_STATE_HOME"] = previous;
    rmSync(state, { recursive: true, force: true });
  });

  /**
   * 🔴 The running channel calls `rememberPeer(m.peerId, m.peerId, roomId)` the moment somebody
   * arrives, so they can be reached by `riddler ask` without being named first. That predates
   * the `auto` flag and writes a record that looks named, which printed the id in the label
   * column as well: `coworker-laptop   coworker-laptop   direct`.
   */
  it("is not treated as named just because it has an alias", () => {
    rememberPeer("coworker-laptop", "coworker-laptop", "room-a");
    expect(peerLabels()).toEqual({});
    expect(isUnnamed(listPeers()[0]!)).toBe(true);
  });

  it("becomes named once the operator picks a different name", () => {
    rememberPeer("coworker-laptop", "coworker-laptop", "room-a");
    rememberPeer("Dana", "coworker-laptop", undefined, "dana@example.com");
    expect(listPeers()).toHaveLength(1);
    expect(peerLabels()).toEqual({ "coworker-laptop": "Dana <dana@example.com>" });
    expect(isUnnamed(listPeers()[0]!)).toBe(false);
  });
});
