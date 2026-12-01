import { describe, expect, it } from "vitest";

import { currentSession, roomForPeerHere, type PeerAlias } from "./peers.js";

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
