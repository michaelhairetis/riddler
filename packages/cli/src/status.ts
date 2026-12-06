/**
 * The one-stop status view, shared by both runtime entry points.
 *
 * 🔴 `cli.ts` and `mcp.ts` both open channels, so both must be able to describe one — and they
 * must describe it the SAME way. Status was built in the CLI first and the MCP tool answered a
 * thinner, folder-scoped question, so one machine gave two different answers to "is riddler
 * working", depending on whether the operator or their agent asked. Typing `riddler status` at
 * an agent prompt reached the thin one. The rendering lives here so that cannot drift again.
 *
 * Colour comes from `style.ts`, which is off unless stdout is a terminal. The MCP server's
 * stdout is its JSON-RPC pipe and it never calls `configureColor`, so everything here renders
 * plain there by construction. 🔴 Do not "enable colour in the MCP server" — an agent reading
 * this back to its operator wants words, not escape sequences.
 */

import { NoSessionError, callControl } from "./control.js";
import { bold, boldGreen, boldRed, boldYellow, columns, cyan, dim, green, listed, pad, red, yellow } from "./style.js";

/**
 * 🔴 How status knows whether a channel is actually up.
 *
 * Until 2026-11-15 it could not, and that was the defect: status is the first command anybody
 * runs, and it answered everything EXCEPT the question being asked. It listed the rooms this
 * machine belongs to — static config, true whether or not anything is running — so the only way
 * to tell a live channel from a dead one was to go hunting in `ps` for the process. From a
 * second machine, which is the entire point of riddler, that is not available at all.
 *
 * `serveControl` runs for exactly as long as a session holds the channel and the socket is
 * removed when it closes, so **a reply from that socket IS the liveness proof** — there is no
 * separate flag to keep in sync and nothing that can claim live after a crash. The same reply
 * carries the connected peers and whether each is direct or relayed.
 *
 * 🔴 The timeout is short and probes run concurrently. Status is what you run when you suspect
 * something is wedged; a wedged channel must not be able to hang it. One unresponsive room
 * costs PROBE_MS once, not PROBE_MS per room.
 */
export const PROBE_MS = 1_500;

export type PeerDetail = { mode: string; since: number | null; address: string | null; rtt: number | null };

export type ChannelProbe =
  | {
      live: true;
      peers: Record<string, string>;
      since?: number;
      signalUrl?: string;
      self?: string;
      detail?: Record<string, PeerDetail>;
      /** Messages held on this machine for a peer who is away, by peer name. */
      queued?: Record<string, number>;
    }
  | { live: false; reason: string };

export interface InviteSummary {
  code: string;
  roomId: string;
  live: boolean;
  redeemedAt: number | null;
}

/** "3h 12m", "8m 41s", "6s" — an operator reads elapsed time, not a timestamp. */
export function duration(fromMs: number): string {
  const total = Math.max(0, Math.round((Date.now() - fromMs) / 1000));
  const d = Math.floor(total / 86400);
  const h = Math.floor((total % 86400) / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

export async function probeChannel(roomId: string): Promise<ChannelProbe> {
  try {
    const response = await callControl(roomId, { kind: "status" }, PROBE_MS);
    if (!response.ok) return { live: false, reason: response.error };
    if (response.kind !== "status") return { live: false, reason: "unexpected reply" };
    return {
      live: true,
      peers: response.peers,
      ...(response.since === undefined ? {} : { since: response.since }),
      ...(response.signalUrl === undefined ? {} : { signalUrl: response.signalUrl }),
      ...(response.self === undefined ? {} : { self: response.self }),
      ...(response.detail === undefined ? {} : { detail: response.detail }),
      ...(response.queued === undefined ? {} : { queued: response.queued }),
    };
  } catch (error) {
    // Nothing listening is the ordinary case, not an error worth a stack trace in front of
    // somebody who just wants to know if their laptop is reachable.
    if (error instanceof NoSessionError) return { live: false, reason: "not attached" };
    return { live: false, reason: (error as Error).message };
  }
}

/** The account block's label column. "entitled" is the longest label, plus breathing room. */
const HEAD = 10;
/** The per-channel label column, indented under the channel name it belongs to. */
const SUB = 9;
export function headRow(label: string, value: string): string {
  return `  ${dim(pad(label, HEAD))}${value}`;
}

export function subRow(label: string, value: string): string {
  return `      ${dim(pad(label, SUB))}${value}`;
}

/**
 * A section heading and its underline, as two lines:
 *
 *     THIS FOLDER
 *     -----------
 *
 * Underlined rather than `-- THIS FOLDER ----`, because the heading then reads as a word
 * instead of as part of the rule, and the underline is exactly as wide as what it underlines
 * at any terminal width.
 *
 * Plain ASCII hyphens, not box drawing: this text is read by a human in a terminal, by an agent
 * that may re-wrap it, and over a channel to a machine whose locale is not ours. A hyphen
 * survives all three.
 */
export function heading(label: string): string[] {
  return [bold(label), dim("-".repeat(label.length))];
}

/**
 * 🔴 The server says "unlimited" with `Number.MAX_SAFE_INTEGER`, so the literal rendering of a
 * paid plan was `peersPerRoom=9007199254740991  rooms=9007199254740991  devices=9007199254740991`
 * — sixty characters of noise that mean "no limit". Pricing is flat and unmetered by decision,
 * so every limit being unlimited IS the normal case, and it deserves a sentence.
 */
const UNLIMITED = Number.MAX_SAFE_INTEGER;

/** Server field names are internal. A `room` is a **channel** everywhere an operator can see. */
const LIMIT_WORDS: Record<string, string> = {
  peersPerRoom: "peers",
  rooms: "channels",
  devices: "devices",
};

export function formatLimits(limits: Record<string, number>): string {
  const entries = Object.entries(limits);
  if (entries.length === 0) return dim("(none reported)");
  const word = (key: string): string => LIMIT_WORDS[key] ?? key;
  if (entries.every(([, v]) => v >= UNLIMITED)) {
    return `unlimited ${listed(entries.map(([k]) => word(k)))}`;
  }
  return entries.map(([k, v]) => `${word(k)} ${v >= UNLIMITED ? "unlimited" : v}`).join("   ");
}

/**
 * One channel: the badge line and everything indented under it.
 *
 * `invites` is null when the directory could not be reached, which is a different statement
 * from "this channel has no invites" and must read differently.
 */
export function channelLines(args: {
  name: string;
  roomId: string;
  root: string;
  probe: ChannelProbe;
  invites: InviteSummary[] | null;
  /** The account-level signalling URL, so a per-channel one prints only when it disagrees. */
  signalUrl?: string;
  /** What to do about a channel that is down. Omitted, nothing is suggested. */
  remedy?: string;
  /**
   * Peer id -> what YOU call that peer, from this machine's own address book.
   *
   * 🔴 Passed in rather than read here. This module renders and does not touch the disk, which
   * is what lets `mcp.ts` and `cli.ts` share it; reading `peers.json` from inside would put a
   * filesystem dependency into the one function both runtimes call. Unknown peers are simply
   * absent, and a peer id alone is still a complete answer.
   */
  labels?: Record<string, string>;
  /** Invite code -> who you sent it to, when `riddler invite --to` recorded one. */
  recipients?: Record<string, string>;
}): string[] {
  const { name, roomId, root, probe, invites, signalUrl, remedy, labels, recipients } = args;
  const lines: string[] = [];

  /**
   * `not attached` is the ordinary resting state of a channel nobody is using, so it is not an
   * error and must not be coloured like one. Any OTHER reason means the probe itself went
   * wrong, which is a malfunction — the glyph and the badge say which of the two this is
   * before the words are read.
   */
  const glyph = probe.live ? green("●") : probe.reason === "not attached" ? yellow("○") : red("○");
  const badge = probe.live
    ? boldGreen("LIVE")
    : probe.reason === "not attached"
      ? boldYellow("NOT ATTACHED")
      : boldRed(probe.reason.toUpperCase());
  // The name column is padded so badges line up down a list of channels; the uptime is not,
  // because the only badge that ever carries one is LIVE.
  const uptime = probe.live && probe.since !== undefined ? `  ${dim(`up ${duration(probe.since)}`)}` : "";
  lines.push(`  ${glyph} ${pad(bold(name), 22)} ${badge}${uptime}`);

  lines.push(subRow("folder", root));
  // The room id is dim on purpose: nobody is ever meant to type it. It is printed so a support
  // conversation has something unambiguous to quote, and for no other reason.
  lines.push(subRow("room", dim(roomId)));
  if (probe.live && probe.self !== undefined) lines.push(subRow("as", probe.self));
  // Only when it DISAGREES with the account-level answer. The same URL printed twice was
  // noise; a live session still on the old signalling host after a redeploy is not.
  if (probe.live && probe.signalUrl !== undefined && probe.signalUrl !== signalUrl) {
    lines.push(subRow("signal", yellow(probe.signalUrl)));
  }

  if (probe.live) {
    const peers = Object.entries(probe.peers);
    /**
     * 🔴 A peer with mail waiting gets a row even though they are NOT connected.
     *
     * Status used to list connected peers only, so somebody who had sent three messages to
     * a closed laptop saw nothing about them anywhere — and "not connected" on its own
     * reads as a dead end rather than as "it is held and it will arrive". The outbox has
     * had a `count()` carrying the comment "for riddler status" since it was written, and
     * nothing ever called it.
     */
    const waiting = probe.queued ?? {};
    const offlineWithMail = Object.keys(waiting).filter((p) => waiting[p]! > 0 && !(p in probe.peers));

    if (peers.length === 0 && offlineWithMail.length === 0) {
      lines.push(subRow("peers", dim("(nobody else connected yet)")));
    } else if (peers.length === 0) {
      lines.push(subRow("peers", dim("(nobody connected)")));
    } else {
      // `relayed` is not a failure — it is what a refusing network gets, and it works. It is
      // still worth distinguishing, because only `direct` has a peer address to report.
      const rows = columns(
        peers.map(([peer, mode]) => {
          const d = probe.detail?.[peer];
          return [
            /**
             * 🔴 The glyph carries the state, not the colour.
             *
             * Colour is off whenever stdout is not a terminal, which is every time an agent
             * runs this and reads the answer back — the path riddler exists for. A filled
             * circle against a half-filled one still says "direct" and "relayed" in plain
             * text, so the one piece of information somebody scans for survives the trip.
             */
            mode === "direct" ? green("●") : yellow("◐"),
            bold(peer),
            // Your own name for them, in its own column so a long contact note cannot push
            // the connection mode off to the right. Empty for a peer nobody has named, and
            // `columns` holds the column so the rows below still line up.
            labels?.[peer] === undefined ? "" : cyan(labels[peer]),
            mode === "direct" ? green(mode) : yellow(mode),
            d?.address ?? "",
            d?.since === null || d?.since === undefined ? "" : dim(`up ${duration(d.since)}`),
            d?.rtt === null || d?.rtt === undefined ? "" : dim(`${d.rtt}ms rtt`),
            waiting[peer] === undefined || waiting[peer] === 0 ? "" : yellow(`${waiting[peer]} waiting`),
          ];
        }),
      );
      // The label belongs to the group, not to every row in it.
      rows.forEach((line, i) => lines.push(subRow(i === 0 ? "peers" : "", line)));
    }

    /**
     * Peers who are NOT connected but have something held for them.
     *
     * Rendered with the same hollow circle `riddler list` uses for a peer that is known but
     * away, so the two commands teach one vocabulary. The count is the point: it turns a
     * dead end into a promise the transport actually keeps, because the outbox flushes the
     * moment that peer reappears.
     */
    for (const [i, peer] of offlineWithMail.entries()) {
      const n = waiting[peer]!;
      lines.push(
        subRow(
          peers.length === 0 && i === 0 ? "peers" : "",
          columns([[
            dim("○"),
            bold(peer),
            labels?.[peer] === undefined ? "" : cyan(labels[peer]),
            dim("not connected"),
            yellow(`${n} ${n === 1 ? "message" : "messages"} waiting, held here`),
          ]])[0]!,
        ),
      );
    }
  } else {
    lines.push(subRow("peers", dim("unknown — nothing on this machine is holding the channel")));
  }

  if (invites === null) {
    lines.push(subRow("invites", red("unknown — could not reach the directory")));
  } else {
    const mine = invites.filter((i) => i.roomId === roomId);
    if (mine.length === 0) {
      lines.push(subRow("invites", `${dim("none issued —")} ${cyan(`riddler invite ${roomId}`)}`));
    } else {
      const rows = columns(
        mine.map((i) => [
          cyan(i.code),
          i.live ? green("live") : red("purged"),
          i.redeemedAt !== null ? dim("used") : dim("never used"),
          // "never used" on its own does not say whether that matters. With a recipient it
          // reads as a fact about a person — you sent Andrew a code and he has not joined.
          recipients?.[i.code] === undefined ? "" : dim(`to ${recipients[i.code]}`),
        ]),
      );
      rows.forEach((line, i) => lines.push(subRow(i === 0 ? "invites" : "", line)));
    }
  }

  // The fix is printed with the problem. Somebody reading this at the far end of a channel
  // that is down should not have to go and look up which command restarts it.
  if (!probe.live && remedy !== undefined) lines.push(subRow("start", cyan(remedy)));

  return lines;
}

/**
 * The npm package name. The BINARY is `riddler`; the package it ships in is `riddler-peer`,
 * because the `riddler` npm name was taken and the org was unavailable (RIDDLER.md §7). Every
 * update instruction anybody is ever shown has to say the package name, not the command name.
 */
export const PACKAGE = "riddler-peer";

/** How long to wait on the registry before giving up and saying nothing. */
const REGISTRY_MS = 2_000;

/**
 * Numeric semver comparison, major.minor.patch only.
 *
 * 🔴 String comparison is wrong here and fails on the first interesting case: `"0.1.10" <
 * "0.1.9"` lexically, so the update that mattered would be the one nobody was told about. Any
 * prerelease suffix is ignored, which is correct for a check whose only question is "is there
 * something newer on the latest tag".
 */
export function isNewer(candidate: string, current: string): boolean {
  const parts = (v: string): number[] =>
    v.split("-")[0]!.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const a = parts(candidate);
  const b = parts(current);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const left = a[i] ?? 0;
    const right = b[i] ?? 0;
    if (left !== right) return left > right;
  }
  return false;
}

/**
 * What the registry's `latest` tag points at, or null if it could not be asked.
 *
 * 🔴 A plain `fetch`, not `npm view`. Spawning npm costs a second or more, needs npm to be on
 * PATH at all, and prints its own noise on failure — for one string. The registry answers this
 * over HTTP and `latest` only moves once a staged publish has been promoted, so a placeholder
 * version can never be reported as an update.
 *
 * Null on any failure, by design: an offline machine, a blocked registry or a corporate proxy
 * must cost the caller nothing. Nobody has ever wanted `status` to fail because npmjs.com was
 * unreachable.
 */
export async function latestVersion(pkg = PACKAGE): Promise<string | null> {
  try {
    const response = await fetch(`https://registry.npmjs.org/${pkg}/latest`, {
      signal: AbortSignal.timeout(REGISTRY_MS),
      headers: { accept: "application/vnd.npm.install-v1+json" },
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { version?: string };
    return typeof body.version === "string" ? body.version : null;
  } catch {
    return null;
  }
}

/**
 * One line for the bottom of a status view, or null when there is nothing to say.
 *
 * Only ever appears when an update actually exists. A reassuring "you are up to date" on every
 * status call is noise on the command somebody runs ten times a day.
 */
export function updateNotice(current: string, latest: string | null): string | null {
  if (latest === null || !isNewer(latest, current)) return null;
  return `${yellow(`update available: ${latest}`)} ${dim("— run:")} ${cyan("riddler update")}`;
}
