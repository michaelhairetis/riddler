/**
 * `@mention` routing.
 *
 * The operator types one sentence naming several people:
 *
 *   "@andrew build the checkout and hook it to stripe, @mike-laptop do the reservation
 *    page, and @andrew is the home page usable?"
 *
 * **Several sigils are accepted on purpose.** `@` opens Claude Code's file-mention menu, so
 * typing it in a prompt fights the terminal. `+andrew` is the recommended form - unreserved,
 * and it reads as addressing rather than questioning. `?`, `~` and `@` all work too, so a
 * message written somewhere `@` is natural still parses, and nobody has to remember which
 * one riddler wanted.
 *
 * 🔴 Everyone mentioned receives the WHOLE message, not just the clause addressed to them.
 * That is deliberate: the point of a shared channel is that Andrew knows Mike is doing the
 * reservation page. Splitting the message per recipient would produce two people working in
 * the dark on the same codebase, which is the exact failure a shared canvas exists to stop.
 */

import { listPeers, resolvePeer, type PeerAlias } from "./peers.js";

export interface Mention {
  /** The text as typed, without the @. */
  spoken: string;
  peer: PeerAlias | null;
  /** More than one named peer matched; the operator has to disambiguate. */
  ambiguous: PeerAlias[];
}

export interface ParsedMessage {
  /** True when +all / +everyone (any sigil) was used. */
  broadcast: boolean;
  mentions: Mention[];
  /** The message with @handles left intact — recipients should see who else was addressed. */
  body: string;
}

const ALL = new Set(["all", "everyone", "everybody", "channel", "here"]);

/**
 * Sigils that introduce a handle.
 *
 * `+` is the documented one because `@` triggers Claude Code's file picker mid-sentence.
 * The rest are accepted so a message is not silently misread depending on where it was
 * typed.
 */
export const MENTION_SIGILS = ["+", "?", "~", "@"] as const;

/** Recommended in help text and docs. */
export const PREFERRED_SIGIL = "+";

const MENTION_RE = /(?:^|[\s(])[+?~@]([A-Za-z0-9][A-Za-z0-9._-]*)/g;

/**
 * Pulls @handles out of a message.
 *
 * Handles may contain letters, digits, dash, underscore and dot. A trailing comma, colon or
 * full stop is punctuation, not part of the name — "@andrew, build the cart" means andrew.
 */
export function parseMentions(text: string): ParsedMessage {
  const found = new Map<string, Mention>();
  let broadcast = false;

  for (const match of text.matchAll(MENTION_RE)) {
    const raw = (match[1] ?? "").replace(/[.,:;!?]+$/, "");
    if (raw.length === 0) continue;

    if (ALL.has(raw.toLowerCase())) {
      broadcast = true;
      continue;
    }
    if (found.has(raw.toLowerCase())) continue;

    const resolved = resolvePeer(raw);
    found.set(raw.toLowerCase(), {
      spoken: raw,
      peer: resolved !== null && "peer" in resolved ? resolved.peer : null,
      ambiguous: resolved !== null && "ambiguous" in resolved ? resolved.ambiguous : [],
    });
  }

  return { broadcast, mentions: [...found.values()], body: text.trim() };
}

/**
 * Works out who a message actually goes to.
 *
 * `@all` wins over individual mentions — if someone says "@all and also @andrew", they mean
 * everyone. A message with no mentions at all is treated as a broadcast, because an operator
 * in a two-person channel should not have to name the only other person.
 */
export function recipients(parsed: ParsedMessage, known: PeerAlias[] = listPeers()): {
  peers: PeerAlias[];
  unknown: string[];
  ambiguous: Mention[];
} {
  if (parsed.broadcast || parsed.mentions.length === 0) {
    return { peers: known, unknown: [], ambiguous: [] };
  }

  const peers: PeerAlias[] = [];
  const unknown: string[] = [];
  const ambiguous: Mention[] = [];

  for (const mention of parsed.mentions) {
    if (mention.ambiguous.length > 0) ambiguous.push(mention);
    else if (mention.peer === null) unknown.push(mention.spoken);
    else if (!peers.some((p) => p.peerId === mention.peer!.peerId)) peers.push(mention.peer);
  }
  return { peers, unknown, ambiguous };
}

/** The room implied by who was addressed, when the operator did not name one. */
export function roomFor(peers: PeerAlias[]): string | null {
  for (const peer of peers) {
    const room = peer.rooms[0];
    if (room !== undefined) return room;
  }
  return null;
}
