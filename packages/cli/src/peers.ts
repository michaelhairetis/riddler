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
  /**
   * How to reach this person away from riddler — usually an email address, but any string the
   * operator recognises will do.
   *
   * 🔴 This is YOUR note about THEM and it is never transmitted. It is not an identity, it is
   * not verified, and the directory never sees it. The server knows a peer by its registered
   * peer id and nothing else; a riddler account's email exists only as a row key on whichever
   * directory you signed up to. So two people can hold completely different contact details
   * for the same peer and both are correct.
   */
  email?: string;
  /**
   * True when riddler recorded this peer by itself, having seen it on a channel, rather than
   * the operator naming it. An auto record is a placeholder with a real peer id and no name:
   * it exists so `riddler list` can show an arrival that nobody has named yet, and so there
   * is something to point `riddler peer add` at. Naming it clears the flag.
   */
  auto?: boolean;
  /** When this peer was last seen connected on one of our channels. */
  lastSeen?: number;
}

interface AliasFile {
  peers: Record<string, PeerAlias>;
  /**
   * Invite code -> who you sent it to, when `riddler invite --to` was used.
   *
   * 🔴 Local, never transmitted, and deliberately not a server field. An invite is a bearer
   * credential: the directory must not be told who it was meant for, or the directory becomes
   * the record of who you talk to. This is the half of that record that is useful — your own
   * note about a code you handed out — kept on your own disk.
   */
  sent?: Record<string, { to: string; roomId: string; at: number }>;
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

export function rememberPeer(
  alias: string,
  peerId: string,
  roomId?: string,
  email?: string,
): PeerAlias {
  const file = load();
  const existing = file.peers[key(alias)];

  /**
   * 🔴 Any OTHER entry for the same peer id is folded into this one and removed.
   *
   * Two paths create entries now — the operator naming somebody, and riddler recording an
   * arrival it saw on a channel — and without this, naming an auto-recorded peer leaves both
   * records in the file. `riddler list` would then show the same machine twice, once with a
   * name and once without, and `resolvePeer` would call it ambiguous and refuse to send
   * anything to either. The rooms and the first-seen time are kept from whichever record had
   * them, so naming a peer never loses history.
   */
  const dupes = Object.entries(file.peers).filter(([k, p]) => p.peerId === peerId && k !== key(alias));
  const rooms = new Set([...(existing?.rooms ?? []), ...dupes.flatMap(([, p]) => p.rooms)]);
  if (roomId !== undefined) rooms.add(roomId);
  const inherited = dupes.map(([, p]) => p);
  const addedAt = Math.min(
    existing?.addedAt ?? Date.now(),
    ...inherited.map((p) => p.addedAt),
  );
  const lastSeen = Math.max(
    existing?.lastSeen ?? 0,
    ...inherited.map((p) => p.lastSeen ?? 0),
  );
  for (const [k] of dupes) delete file.peers[k];

  const record: PeerAlias = {
    alias: alias.trim(),
    peerId,
    rooms: [...rooms],
    addedAt,
    ...(email !== undefined
      ? { email }
      : existing?.email !== undefined
        ? { email: existing.email }
        : inherited.find((p) => p.email !== undefined)?.email !== undefined
          ? { email: inherited.find((p) => p.email !== undefined)!.email! }
          : {}),
    ...(lastSeen > 0 ? { lastSeen } : {}),
  };
  file.peers[key(alias)] = record;
  save(file);
  return record;
}

/**
 * Records a peer riddler has just seen connected, without naming it.
 *
 * 🔴 This is what makes the address book fill itself in. Before it existed, `peers.json` was
 * written only by `riddler peer add`, which needs a peer id the operator does not have — the
 * id belongs to the machine at the far end and is printed by whichever command happened to be
 * watching the channel at the moment it arrived. So the honest answer to "who am I connected
 * with" lived in scrollback, and the feature that was supposed to answer it stayed empty.
 *
 * Called from the commands that enumerate live peers, not from the transport: the probe
 * already has the list, and keeping it out of the connection path means a write failure can
 * never cost somebody a channel. An unnamed arrival is a placeholder to point
 * `riddler peer add` at, so nobody has to go hunting for an id again.
 *
 * Returns the record, named or not. Never overwrites a name.
 */
export function rememberSeen(peerId: string, roomId?: string, when = Date.now()): PeerAlias {
  const file = load();
  const found = Object.entries(file.peers).find(([, p]) => p.peerId === peerId);
  const k = found?.[0] ?? key(peerId);
  const existing = found?.[1];

  const rooms = new Set(existing?.rooms ?? []);
  if (roomId !== undefined) rooms.add(roomId);

  const record: PeerAlias = {
    // An existing name is never touched. Only the rooms and the last-seen time move.
    alias: existing?.alias ?? peerId,
    peerId,
    rooms: [...rooms],
    addedAt: existing?.addedAt ?? when,
    ...(existing?.email === undefined ? {} : { email: existing.email }),
    ...(existing === undefined || existing.auto === true ? { auto: true } : {}),
    lastSeen: when,
  };
  file.peers[k] = record;
  save(file);
  return record;
}

/**
 * The peer id a name is already taken by, when it is taken by a DIFFERENT peer.
 *
 * 🔴 Naming is last-write-wins by alias, so `peer add "Andrew" dave-wk` while "Andrew" already
 * means `andrew-box` silently repoints the name and folds the old record away: Andrew's entry
 * is gone, and every later `tell`/`ask` addressed to "Andrew" goes to Dave's machine instead.
 * Nothing in the output said so. Re-pointing a name at the SAME peer is a rename and is
 * allowed, which is why this compares the peer id rather than just the presence of the key.
 *
 * Returns null when the name is free or already means this peer.
 */
export function aliasTakenBy(alias: string, peerId: string): string | null {
  const existing = load().peers[key(alias)];
  if (existing === undefined || existing.peerId === peerId) return null;
  return existing.peerId;
}

/** The record for a peer id, or null. Used to put YOUR name beside a peer in any listing. */
export function aliasForPeerId(peerId: string): PeerAlias | null {
  return Object.values(load().peers).find((p) => p.peerId === peerId) ?? null;
}

/**
 * Whether the operator has actually chosen a name for this peer.
 *
 * 🔴 `alias === peerId` counts as UNNAMED, as well as the `auto` flag. Two different writers
 * create placeholder records: `rememberSeen`, which sets `auto`, and the running channel in
 * `cli.ts`, which calls `rememberPeer(m.peerId, m.peerId, roomId)` when somebody arrives so
 * they are addressable by `riddler ask` immediately. That second one predates `auto` and
 * produces a record that looks named, so every listing rendered the id twice:
 *
 *     coworker-laptop   coworker-laptop   direct   shared   up 2m
 *
 * Checking the alias as well catches that call site and any peers.json written before the
 * flag existed, without changing the auto-registration, which is doing something useful.
 */
function isNamed(p: PeerAlias): boolean {
  return p.auto !== true && p.alias !== p.peerId;
}

/**
 * What to show for a peer: your name for it, and your contact note when you set one.
 *
 * Returns undefined for a peer you have never named, so a caller can print the bare peer id
 * rather than `andrew-laptop (andrew-laptop)`.
 */
export function labelForPeerId(peerId: string): string | undefined {
  const record = aliasForPeerId(peerId);
  if (record === null || !isNamed(record)) return undefined;
  return record.email === undefined ? record.alias : `${record.alias} <${record.email}>`;
}

/** Every peer id to your label for it, for the listings that render peers in bulk. */
export function peerLabels(): Record<string, string> {
  const labels: Record<string, string> = {};
  for (const p of Object.values(load().peers)) {
    if (!isNamed(p)) continue;
    labels[p.peerId] = p.email === undefined ? p.alias : `${p.alias} <${p.email}>`;
  }
  return labels;
}

/** True when this peer is still showing as its own id, so a listing can offer to name it. */
export function isUnnamed(p: PeerAlias): boolean {
  return !isNamed(p);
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

/** Notes who an invite code was handed to, so `invite list` can say more than "never used". */
export function rememberInviteSentTo(code: string, roomId: string, to: string): void {
  const file = load();
  file.sent = { ...file.sent, [code]: { to: to.trim(), roomId, at: Date.now() } };
  save(file);
}

/** Invite code -> who you sent it to. Empty when `--to` has never been used. */
export function inviteRecipients(): Record<string, { to: string; roomId: string; at: number }> {
  return load().sent ?? {};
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
