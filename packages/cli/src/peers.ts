/**
 * Peer nicknames.
 *
 * The operator says "my laptop", not "mike-laptop" and certainly not a uuid. Riddler has to
 * carry that mapping, because the whole point is being driven from a prompt in plain
 * language — an agent that has to ask "which peer id?" has already broken the illusion.
 *
 * Local to this machine. Nicknames are how YOU refer to a peer; they are never transmitted,
 * so two people can call the same channel different things.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { stateRoot } from "@riddler/sync";

export interface PeerAlias {
  /** What the operator calls it: "my laptop", "andrew". */
  alias: string;
  /** The registered peer id it resolves to. */
  peerId: string;
  /** Rooms this peer is in, so "open a session with my laptop" can find the channel. */
  rooms: string[];
  addedAt: number;
}

interface AliasFile {
  peers: Record<string, PeerAlias>;
}

function aliasPath(): string {
  return join(stateRoot(), "peers.json");
}

function load(): AliasFile {
  try {
    return JSON.parse(readFileSync(aliasPath(), "utf8")) as AliasFile;
  } catch {
    return { peers: {} };
  }
}

function save(file: AliasFile): void {
  mkdirSync(stateRoot(), { recursive: true });
  writeFileSync(aliasPath(), `${JSON.stringify(file, null, 2)}\n`, "utf8");
}

/** Normalised so "My Laptop", "my laptop" and "my-laptop" are the same peer. */
function key(alias: string): string {
  return alias.trim().toLowerCase().replace(/[\s_]+/g, "-");
}

export function rememberPeer(alias: string, peerId: string, roomId?: string): PeerAlias {
  const file = load();
  const existing = file.peers[key(alias)];
  const rooms = new Set(existing?.rooms ?? []);
  if (roomId !== undefined) rooms.add(roomId);

  const record: PeerAlias = {
    alias: alias.trim(),
    peerId,
    rooms: [...rooms],
    addedAt: existing?.addedAt ?? Date.now(),
  };
  file.peers[key(alias)] = record;
  save(file);
  return record;
}

export function forgetPeer(alias: string): boolean {
  const file = load();
  if (file.peers[key(alias)] === undefined) return false;
  delete file.peers[key(alias)];
  save(file);
  return true;
}

export function listPeers(): PeerAlias[] {
  return Object.values(load().peers).sort((a, b) => a.alias.localeCompare(b.alias));
}

/**
 * Resolves what the operator said to a peer.
 *
 * Tries the nickname first, then the literal peer id, then a unique prefix — so "laptop"
 * finds "my laptop" when there is only one. Ambiguity is reported rather than guessed at,
 * because picking the wrong peer sends someone's work to the wrong machine.
 */
export function resolvePeer(spoken: string): { peer: PeerAlias } | { ambiguous: PeerAlias[] } | null {
  const peers = listPeers();
  const wanted = key(spoken);

  const exact = peers.find((p) => key(p.alias) === wanted || p.peerId === spoken.trim());
  if (exact !== undefined) return { peer: exact };

  const partial = peers.filter((p) => key(p.alias).includes(wanted) || p.peerId.includes(spoken.trim()));
  if (partial.length === 1) return { peer: partial[0]! };
  if (partial.length > 1) return { ambiguous: partial };
  return null;
}

/** The room to use when the operator names a peer but not a channel. */
export function roomForPeer(peer: PeerAlias): string | null {
  return peer.rooms[0] ?? null;
}


/**
 * The Claude Code session that invoked riddler, when there is one.
 *
 * Exported into every process Claude Code spawns. Absent when riddler is run from a plain
 * terminal, which is a legitimate case - a channel opened there simply has no session
 * binding and is available to whoever asks.
 */
export function currentSession(env: NodeJS.ProcessEnv = process.env): string | null {
  const id = env["CLAUDE_CODE_SESSION_ID"];
  return id !== undefined && id.length > 0 ? id : null;
}

/**
 * Picks the channel a peer should be reached on from THIS session.
 *
 * Prefers a room opened by the current session, so two sessions collaborating with the same
 * person stay separate. Falls back to the peer's only room. Reports ambiguity rather than
 * picking, because silently using the wrong channel sends work to a folder the operator is
 * not looking at.
 */
export function roomForPeerHere(
  peer: PeerAlias,
  rooms: Record<string, { sessionId?: string }>,
  sessionId: string | null,
): { roomId: string } | { ambiguous: string[] } | null {
  const candidates = peer.rooms.filter((r) => rooms[r] !== undefined);
  if (candidates.length === 0) return peer.rooms[0] !== undefined ? { roomId: peer.rooms[0] } : null;

  if (sessionId !== null) {
    const mine = candidates.filter((r) => rooms[r]?.sessionId === sessionId);
    if (mine.length === 1) return { roomId: mine[0]! };
    if (mine.length > 1) return { ambiguous: mine };
  }
  if (candidates.length === 1) return { roomId: candidates[0]! };
  return { ambiguous: candidates };
}
