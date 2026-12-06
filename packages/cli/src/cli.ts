#!/usr/bin/env node
/**
 * `riddler` — the operator-facing binary.
 *
 * Decision #6 (§5.9): every interaction is plain text in a prompt, Claude Code style. No
 * GUI, no web console for session operations. Output is written to be read aloud by an
 * agent to its operator, so it says what happened and what to do next.
 */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, watchFile, unwatchFile, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { GroupCrypto, createIdentity, publishKeyPackage } from "@riddler/crypto";
import { AuditLog, BudgetLedger, TrustStore, type TrustLevel } from "@riddler/policy";
import {
  CourierExecutor,
  RiddlerNode,
  Watcher,
  createAdapter,
  detectAgent,
  withOutbox,
  wrapForPeer,
  type AgentName,
  type DeliveryOutcome,
} from "@riddler/daemon";
import { Shadow, formatPreflight, roomPaths, stateRoot } from "@riddler/sync";
import { LoopbackHub } from "@riddler/transport";

import {
  ApiError,
  DEFAULT_SERVER,
  RiddlerClient,
  channelMode,
  loadConfig,
  saveConfig,
  setChannelMode,
  type ChannelMode,
} from "./client.js";
import { acquireRoomLock, type RoomLock } from "./lock.js";
import { NoSessionError, callControl, serveControl, type ControlResponse } from "./control.js";
import {
  aliasTakenBy,
  currentSession,
  forgetPeer,
  inviteRecipients,
  isUnnamed,
  listPeers,
  peerLabels,
  rememberInviteSentTo,
  rememberPeer,
  rememberSeen,
  resolvePeer,
  roomForPeer,
  roomForPeerHere,
} from "./peers.js";
import { auditPath, loadTrust, saveTrust, trustPath } from "./state.js";
import { parseMentions, recipients, roomFor } from "./mentions.js";
import { secure } from "./secure.js";
import { removeAgents, setupAgents } from "./setup-agent.js";
import {
  PACKAGE,
  channelLines,
  duration,
  formatLimits,
  headRow,
  heading,
  isNewer,
  latestVersion,
  probeChannel,
  updateNotice,
} from "./status.js";
import { bold, boldRed, columns, configureColor, cyan, dim, green, red, yellow } from "./style.js";

const USAGE = `riddler — peer-to-peer collaboration between coding agents

  Setup (once per machine)
    riddler setup-agent                 Teach this machine's coding agent to drive riddler
    riddler setup-agent --remove        Undo that. Run it BEFORE npm uninstall -g riddler-peer
    riddler send-file <peer> <path>     Attach a file to a message, the way email does
    riddler mode                        What peers on this channel may reach here
    riddler allow-work                  Let peers hand work to this session
    riddler messages-only               Back to the default: messages are shown, never run
    riddler login <claim-code>          Attach this machine to an existing account
    riddler signup <email>              Create a new account (self-serve)
    riddler register <peer-name>        Register this machine and publish its key
    riddler status                      Everything in one go: account, entitlement, and
                                        per channel whether it is LIVE, who is connected,
                                        and the invite codes that reach it
    riddler renew                       Mint a fresh session credential
    riddler version                     Which build this machine is running
    riddler update                      Update riddler itself: the program, the agent
                                        guidance, and what to restart. Nothing updates
                                        on its own.
          --check                       Say whether an update exists, install nothing

  Collaborating — this is the whole workflow
    riddler join <code>                 Redeem an invite and hold the channel open.
                                        Whoever holds the code is IN; there is nothing
                                        for anyone to approve. Run it per session.
          [dir]                         Folder to share (default: this one)
          --detach                      Redeem but do not attach (for scripts)
    riddler open [dir] [--name <n>]     Share a folder and hold the channel open
          --with "<peer>"               ...and print an invite to send them
          --detach                      Set it up but do not attach (for scripts)
    riddler attach [name]               Re-enter a channel this machine already has
    riddler sync [channel]              Send the files ALREADY in this folder. Joining
                                        shares what you create from then on, not what
                                        was sitting there, so a peer who joined a
                                        folder with files in it sees nothing until this
    riddler close <room|peer>           Close the channel open on this machine
    riddler leave <room-id>             Leave a room for good

  Who you are connected with
    riddler list                        Everyone: connected now, seen before, and the
                                        invites you sent that nobody has used yet
    riddler peer add "<name>" <peer-id> Name a peer, so listings read in your words
          --email <address>             ...and note how to reach them off riddler
    riddler peer forget "<name>"        Forget one

  Controlling access
    riddler invite <room-id>            Issue a reusable invite code (never expires)
          --to "<who>"                  Note locally who you sent it to
    riddler invite list                 Invite codes you have issued
    riddler invite revoke <code>        Purge one — the only way an invite dies
    riddler remove <peer>               Put somebody out of the channel (canvas only)

  Running the channel yourself (scripts, odd setups)
    riddler run <room-id>               Hold a channel open by id. 'join' and 'attach'
                                        both do this for you — you should not need it.
          --relay-target <session>      Deliver here (default: the session you ran this from)
          --no-jobs                     Receive data, but never run work for a peer
          --agent claude|opencode       Which coding agent to deliver into (auto-detected)
          --opencode-url <url>          Where 'opencode serve' is listening
          --silent                      Deliver without waking the agent (opencode)

  Talking to a peer (needs a channel open in another terminal)
    riddler peers <room-id>             Who is connected, and direct or relayed
    riddler send <room-id> <peer> <msg> Drop a message into that peer's session
          --reply-to <id>               Answer a specific message
    riddler tell <peer|all> "<message>"  Tell a peer something (no answer expected)
    riddler ask  <peer> "<task>"         Ask a peer to do something, wait for the answer

  Safety
    riddler trust <peer> <level>        blocked | context | approve | execute
    riddler trust --default <level>     Posture for peers with no explicit setting
    riddler trust --list                Show the policy for every known peer
    riddler log [--limit N]             Read the local transcript
    riddler preflight <dir>             What would leave this machine

  Local
    riddler demo <dirA> <dirB>          Two peers in one process, no server

  Environment
    RIDDLER_SERVER                      Directory server (default ${DEFAULT_SERVER})
    RIDDLER_COLOR                       always | never | auto. Default auto: colour when
                                        stdout is a terminal, plain when an agent or a
                                        pipe is reading it. --color / --no-color override.
`;

function out(line = ""): void {
  process.stdout.write(`${line}\n`);
}

function fail(message: string, hint?: string): never {
  process.stderr.write(`riddler: ${message}\n`);
  if (hint !== undefined) process.stderr.write(`  ${hint}\n`);
  process.exit(1);
}

function flag(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(`--${name}`);
  return i === -1 ? undefined : argv[i + 1];
}

function has(argv: string[], name: string): boolean {
  return argv.includes(`--${name}`);
}

/**
 * Where inbound traffic is delivered.
 *
 * 🔴 Defaults to the session that started riddler. Claude Code exports
 * CLAUDE_CODE_SESSION_ID to every child process, so when an agent runs riddler on the
 * operator's behalf the answer is already known. Requiring `--relay-target` made the
 * operator supply a value only the agent could see, in a command they should never have
 * been typing in the first place.
 *
 * Still overridable: a channel may deliberately report into a different session from the
 * one that launched it.
 */
function relayTarget(argv: string[]): string | undefined {
  return flag(argv, "relay-target") ?? currentSession() ?? undefined;
}

// Paths and the trust policy live in ./state.ts so the MCP entry point shares one definition
// rather than keeping a second copy that drifts.

/** Every authenticated command needs these three, so resolve them in one place. */
function session(): { client: RiddlerClient; config: ReturnType<typeof loadConfig> } {
  const config = loadConfig();
  if (config.token === undefined || config.deviceId === undefined) {
    fail("this machine is not registered", "run: riddler signup <email> && riddler register <peer-name>");
  }
  // No expiry check: credentials no longer time out. `riddler renew` still exists for the
  // case where one was revoked, but a channel is not interrupted for the clock's sake.
  return { client: new RiddlerClient(config.serverUrl, config.token), config };
}

/** Mints a fresh session credential without re-registering the device. */
async function cmdRenew(): Promise<void> {
  const config = loadConfig();
  if (config.deviceId === undefined) fail("this machine is not registered", "run: riddler register <peer-name>");
  const client = new RiddlerClient(config.serverUrl);
  const { token, expiresAt } = await client.createSession(config.deviceId);
  saveConfig({ ...config, token, tokenExpiresAt: expiresAt });
  out(`Session renewed, valid until ${new Date(expiresAt).toISOString()}.`);
}

// ─── commands ────────────────────────────────────────────────────────────────

async function cmdSignup(argv: string[]): Promise<void> {
  const email = argv[0];
  if (email === undefined) fail("signup needs an email address");

  const config = loadConfig();
  const client = new RiddlerClient(config.serverUrl);
  const { account } = await client.createAccount(email);

  saveConfig({ ...config, accountId: account.id, email });
  out(`Account created for ${email}.`);
  out(`  account id: ${account.id}`);
  out();
  // 🔴 This said "Next: subscribe, then run riddler register" until 2026-12-05, five days
  // after the last of the billing code was deleted. It was the first line a new operator ever
  // saw, and it sent them looking for a checkout that does not exist, on a project whose
  // front page says there is nothing to buy. Nothing gates registration now.
  out("Next, on each machine you want on a channel:");
  out(`  ${cyan("riddler register <a-name-for-this-machine>")}`);
}

/**
 * Attaches this machine to an account that already exists, using a one-time claim code.
 *
 * Still the right command for a SECOND machine on one account, and for a private directory
 * whose operator creates accounts with `riddler-admin grant` rather than letting people sign
 * themselves up. On the public directory `signup` is the normal path and needs nobody's
 * permission.
 */
async function cmdLogin(argv: string[]): Promise<void> {
  const code = argv[0];
  if (code === undefined) fail("login needs a claim code", "ask whoever created your account for one");

  const config = loadConfig();
  const client = new RiddlerClient(config.serverUrl);
  const { account } = await client.claimAccount(code);

  saveConfig({ ...config, accountId: account.id, email: account.email });
  out(`This machine is attached to ${account.email}.`);
  out();
  out("Next: riddler register <a-name-for-this-machine>");
}

/**
 * Whether a folder holds anything a peer would expect to receive.
 *
 * Dotfiles are skipped: riddler's own state and a `.git` directory are not what somebody
 * means by "the files in this folder", and counting them would make the sync hint fire for a
 * folder that is empty as far as its owner is concerned.
 */
function hasVisibleFiles(root: string): boolean {
  try {
    return readdirSync(root).some((name) => !name.startsWith("."));
  } catch {
    return false;
  }
}

/**
 * A replacement peer name to offer when the one asked for is taken.
 *
 * Suffixes rather than numbers: `work-laptop-2` is the name the NEXT person to collide will
 * also be offered, so it just moves the collision one step along. The machine's own hostname
 * is the thing most likely to be unique to its owner and is already in front of them in every
 * shell prompt.
 */
function suggestPeerName(wanted: string): string {
  const host = hostname()
    .toLowerCase()
    .replace(/\..*$/, "")
    .replace(/[^a-z0-9-]/g, "");
  if (host.length > 0 && !wanted.toLowerCase().includes(host)) return `${wanted}-${host}`;
  // No usable hostname, or it is already in the name that collided. Four hex characters is
  // short enough to read out and long enough that two colleagues will not both land on it.
  return `${wanted}-${randomBytes(2).toString("hex")}`;
}

async function cmdRegister(argv: string[]): Promise<void> {
  const peerId = argv[0];
  if (peerId === undefined) fail("register needs a peer name, e.g. `riddler register mike-laptop`");

  const config = loadConfig();
  if (config.accountId === undefined) fail("no account on this machine", "run: riddler signup <email>");

  // The MLS identity is generated locally; only the public half is published.
  const identity = await createIdentity(peerId);
  const published = Buffer.from(publishKeyPackage(identity)).toString("base64");

  const client = new RiddlerClient(config.serverUrl);
  /**
   * 🔴 A peer name is unique across the WHOLE directory, not per account.
   *
   * It has to be: a peer id is how one account addresses a machine belonging to a different
   * account, so two `work-laptop`s on one directory would be unroutable. The consequence only
   * shows up on a shared public directory, where the obvious names are the ones everybody
   * reaches for, and a colleague registering on the same afternoon met a bare
   * `peer id already registered: work-laptop` with nothing to do about it.
   *
   * The name is local in every way that matters to its owner, so a suffix costs them nothing.
   */
  const { device } = await client
    .registerDevice(config.accountId, peerId, peerId, published)
    .catch((error: unknown) => {
      if (error instanceof ApiError && /already registered/i.test(error.message)) {
        fail(
          `the name "${peerId}" is taken on ${config.serverUrl}`,
          `peer names are unique across the whole directory, not just your account. ` +
            `Try something only you would pick: riddler register ${suggestPeerName(peerId)}`,
        );
      }
      throw error;
    });
  const { token, expiresAt } = await client.createSession(device.id);

  saveConfig({ ...config, deviceId: device.id, peerId, token, tokenExpiresAt: expiresAt });
  out(`Registered ${peerId}.`);
  out(`  fingerprint: ${device.fingerprint}`);
  out();
  out("Share that fingerprint with a peer if you want to verify it out of band.");
}

/**
 * The update check is STARTED first and AWAITED last, so the registry round trip overlaps
 * everything else and adds nothing to how long status takes. `finally` rather than a line at
 * the end because the body returns early in two ordinary cases — unregistered, and no channels
 * yet — and those are exactly the machines most likely to be running something old.
 */
async function cmdStatus(): Promise<void> {
  const pending = latestVersion();
  const current = version();
  try {
    await statusBody();
  } finally {
    const notice = updateNotice(current, await pending);
    if (notice !== null) {
      out();
      out(notice);
    }
  }
}

async function statusBody(): Promise<void> {
  const config = loadConfig();
  // Which build this is, on the one command somebody runs before reporting a problem. Two
  // machines are always involved, so "the latest" is never an answer to "which version".
  out(bold(`riddler ${version()}`));
  out();
  out(headRow("server", config.serverUrl));
  // 🔴 Points at `signup`, not `login`. It was the other way round while there were zero free
  // seats and a self-serve signup produced an account that could not open a room: sending a
  // new machine there was a dead end. Signup is now the ordinary path and works immediately,
  // and `login` needs a claim code that nobody on the public directory has.
  out(headRow("account", config.email ?? yellow("(none — run: riddler signup <your-email>)")));
  out(headRow("device", config.peerId ?? yellow("(none — run: riddler register <peer-name>)")));

  if (config.token === undefined) return;
  const client = new RiddlerClient(config.serverUrl, config.token);
  try {
    const me = await client.me();
    out(
      headRow(
        "enabled",
        me.entitled ? green("yes") : boldRed("no — this directory is private; ask its operator"),
      ),
    );
    out(headRow("limits", formatLimits(me.limits)));
  } catch (error) {
    out(headRow("entitled", red(`unknown (${(error as Error).message})`)));
  }

  const rooms = Object.entries(config.rooms ?? {});
  if (rooms.length === 0) {
    out();
    out(`${bold("channels")}  ${dim("(none)")}`);
    out(`          ${cyan("riddler open")}            share this folder and hold a channel open`);
    out(`          ${cyan("riddler join <code>")}     accept an invite somebody sent you`);
    return;
  }

  /**
   * The invite listing is a server round trip and the liveness probes are purely local, so a
   * directory that is slow or unreachable must not take the local half down with it. That half
   * is the one an operator needs most at the moment the network is the thing that is wrong.
   */
  const [invites, ice, probes] = await Promise.all([
    client.listInvites().catch(() => null),
    // Asked here as well as per channel, so "which signalling server am I on" has an answer
    // even when nothing is attached — which is exactly when somebody is debugging it.
    client.iceServers().catch(() => null),
    Promise.all(rooms.map(async ([id]) => await probeChannel(id))),
  ]);

  const signal = ice?.signalUrl ?? config.signalUrl;
  if (signal !== undefined) out(headRow("signal", signal));

  // Anybody connected right now goes into the address book, so `riddler list` can name them
  // later without the operator having to dig a peer id out of scrollback. Naming is never
  // overwritten; this only ever adds placeholders and a last-seen time.
  noteSeenPeers(rooms, probes);
  const labels = peerLabels();
  const sentTo = Object.fromEntries(
    Object.entries(inviteRecipients()).map(([code, r]) => [code, r.to]),
  );

  out();
  out(bold("channels"));
  rooms.forEach(([id, room], index) => {
    out();
    for (const line of channelLines({
      name: room.name,
      roomId: id,
      root: room.root,
      probe: probes[index] ?? { live: false, reason: "not probed" },
      invites,
      ...(signal === undefined ? {} : { signalUrl: signal }),
      remedy: `riddler attach ${room.name}`,
      labels,
      recipients: sentTo,
    })) {
      out(line);
    }
  });
}

/**
 * Files every peer a probe found into the address book.
 *
 * 🔴 Wrapped in a try/catch that swallows: a read-only state directory must not take down
 * `status`, which is the command somebody runs precisely when the machine is misbehaving.
 * Losing the bookkeeping is a nuisance; losing the only view of whether the channel is up is
 * the defect this command was built to fix.
 */
function noteSeenPeers(
  rooms: [string, { name: string; root: string }][],
  probes: Awaited<ReturnType<typeof probeChannel>>[],
): void {
  try {
    rooms.forEach(([id], index) => {
      const probe = probes[index];
      if (probe === undefined || !probe.live) return;
      for (const peer of Object.keys(probe.peers)) rememberSeen(peer, id);
    });
  } catch {
    /* the address book is a convenience; status is not */
  }
}

async function cmdPreflight(argv: string[]): Promise<void> {
  const dir = argv[0];
  if (dir === undefined) fail("preflight needs a directory");
  const root = resolve(dir);
  const paths = roomPaths(`preflight-${process.pid}`);
  await mkdir(paths.dir, { recursive: true });
  const shadow = await Shadow.open({ root, gitDir: paths.gitDir }, "preflight");
  const report = await shadow.preflight();
  out(formatPreflight(report));
  if (report.secrets.length > 0) process.exit(2);
}

async function cmdOpen(argv: string[]): Promise<void> {
  /**
   * 🔴 The directory defaults to the working directory.
   *
   * Nobody says "open a channel with andrew on /home/you/project". They say "open a channel
   * with andrew", and the folder they mean is the one their session is already in. An agent
   * translating that sentence has no directory to supply, so demanding one made the command
   * untranslatable - which made riddler unusable from a prompt, which is the only way it is
   * ever actually used.
   */
  const positional = argv.find((a, i) => !a.startsWith("--") && !argv[i - 1]?.startsWith("--"));
  const root = resolve(positional ?? process.cwd());
  const name = flag(argv, "name") ?? root.split("/").pop() ?? "room";

  const { client, config } = session();

  // 🔴 Review BEFORE the server is told anything. Creating the room first meant a refused
  // open still consumed a room from the plan's quota and left an orphan behind.
  const scratch = roomPaths(`preflight-${process.pid}`);
  await mkdir(scratch.dir, { recursive: true });
  const preview = await Shadow.open({ root, gitDir: scratch.gitDir }, "preflight");
  const report = await preview.preflight();

  out(formatPreflight(report));
  out();
  if (report.secrets.length > 0 && !has(argv, "yes")) {
    fail(
      "refusing to open a channel while credential-shaped files would be shared",
      "add them to .riddlerignore, or re-run with --yes if they are safe",
    );
  }

  const { room } = await client.createRoom(name);
  const paths = roomPaths(room.id);
  await mkdir(paths.dir, { recursive: true });
  const shadow = await Shadow.open({ root, gitDir: paths.gitDir }, room.id);
  await shadow.snapshot("riddler: opened channel");
  // Bind the channel to the session that opened it, so another session asking for a
  // channel with the same person gets its own rather than silently joining this one.
  const openedBy = currentSession();
  saveConfig({
    ...config,
    rooms: { ...config.rooms, [room.id]: { root, name, ...(openedBy === null ? {} : { sessionId: openedBy }) } },
  });

  out(`Channel open on ${root}`);
  out(`  room id: ${room.id}`);
  if (openedBy !== null) out("  bound to this session");
  out();

  const withPeer = flag(argv, "with");
  if (withPeer === undefined) {
    out(`Invite a peer:  riddler invite ${room.id}`);
    return;
  }

  // "open a new channel with andrew" - issue the invite here so the operator is handed
  // something to send rather than a second command to remember.
  const invite = await client.invite(room.id);
  // The operator has just said who this is for, so `riddler list` should not have to ask again.
  // Local note only; the directory is never told who a code was meant for.
  rememberInviteSentTo(invite.code, room.id, withPeer);
  out(`Send this to ${withPeer} however you like - SMS, email, chat.`);
  out(`It does not expire, and they can reuse it to rejoin after a restart:`);
  out();
  out(`    Install riddler, then run:`);
  out(`    riddler join ${invite.code} <a-folder-on-your-machine>`);
  out();
  out();
  if (has(argv, "detach")) {
    out(`Attach when you are ready:  riddler attach ${name}`);
    return;
  }
  out(`They will appear here as soon as they run it. Nothing for you to approve.`);
  out();
  await runChannel(room.id, argv);
}

async function cmdInvite(argv: string[]): Promise<void> {
  const roomId = argv[0];
  if (roomId === undefined) fail("invite needs a room id", "see: riddler status");
  const { client } = session();
  const invite = await client.invite(roomId, flag(argv, "for"));

  // 🔴 `--to` is recorded HERE and sent nowhere. The directory is deliberately not told who an
  // invite was meant for: it is a bearer credential, and a server that knew the intended
  // recipient of every code would be keeping the social graph this project exists to not keep.
  // Locally it is the difference between "never used" and "Andrew has not joined yet".
  const to = flag(argv, "to");
  if (to !== undefined) rememberInviteSentTo(invite.code, roomId, to);

  out("Send this to your peer by any channel you like. It carries no key material, does not");
  out("expire, and stays usable so they can rejoin after a restart:");
  out();
  out(`    riddler join ${invite.code} <their-directory>`);
  out();
  if (to !== undefined) out(`Noted as sent to ${to}. ${dim("That note stays on this machine.")}`);
  // No approval line here on purpose. Whoever holds this code is in, because deciding who to
  // send it to IS the decision. The two levers that remain are both listed.
  out("They are in as soon as they run it - you will see them arrive on the channel.");
  out("If the wrong person turns up:         riddler remove <their-peer-name>");
  out("When you want it closed for good:     riddler invite revoke " + invite.code);
}

/**
 * `riddler invite list` / `riddler invite revoke <code>`.
 *
 * An invite that never expires needs a visible off switch, or the operator has handed out a
 * standing key with no way to see it or take it back.
 */
async function cmdInviteAdmin(argv: string[]): Promise<void> {
  const { client } = session();
  const sub = argv[0];

  if (sub === "list") {
    const invites = await client.listInvites();
    if (invites.length === 0) return out("You have not issued any invites.");
    const sent = inviteRecipients();
    for (const i of invites) {
      out(`  ${i.code}  ${i.live ? "live   " : "purged "}  room ${i.roomId}` +
          (i.redeemedAt !== null ? "  (used)" : "  (never used)") +
          (sent[i.code] === undefined ? "" : `  to ${sent[i.code]!.to}`));
    }
    return;
  }

  const code = argv[1];
  if (code === undefined) fail("revoke needs an invite code", "see: riddler invite list");
  await client.revokeInvite(code);
  out(`Purged ${code}. Nobody new can join with it.`);
  out("Anyone already admitted stays - put them out with: riddler remove <their-peer-name>");
}

async function cmdJoin(argv: string[]): Promise<void> {
  // The directory is optional and defaults to the working directory, exactly as `open` does.
  // Requiring it here made the two halves of the same workflow inconsistent, and an operator
  // being handed an invite should need nothing but the code.
  const [code] = argv;
  if (code === undefined) fail("join needs an invite code");
  const dir = argv.find((a, i) => i > 0 && !a.startsWith("--") && !argv[i - 1]?.startsWith("--")) ?? process.cwd();

  const { client, config } = session();
  const { roomId, state } = await client.redeem(code);
  const root = resolve(dir);
  const paths = roomPaths(roomId);
  await mkdir(paths.dir, { recursive: true });
  await Shadow.open({ root, gitDir: paths.gitDir }, roomId);

  // Name the channel after the folder, not after the room UUID. The name is what `status` shows
  // and what `riddler attach <name>` takes, so a UUID here puts one back in front of the operator.
  const joinedName = root.split("/").filter((p) => p.length > 0).pop() ?? "room";
  /**
   * 🔴 A join records the mode EXPLICITLY, and the default is the safe one.
   *
   * `--allow-work` opts in at the moment of joining, which is the one moment the person is
   * actually paying attention to what they are agreeing to. Leaving it implicit is how
   * riddler spent its first months making everyone who accepted an invite remote-controllable
   * without ever asking them.
   */
  const joinMode: ChannelMode = has(argv, "allow-work") ? "allow-work" : "messages-only";
  saveConfig({
    ...config,
    rooms: { ...config.rooms, [roomId]: { root, name: joinedName, mode: joinMode } },
  });
  out(`Joined. Sharing ${root}`);
  out("");
  out(describeChannelMode(joinMode, joinedName));
  out("");
  if (has(argv, "detach")) {
    // Attach by re-running the same join. Invites are permanent and reusable, so the code the
    // operator was handed is the only string they ever have to type. Printing a room UUID here
    // would undo that: nobody should ever be asked to copy one.
    out(`Attach when you are ready:  riddler join ${code}`);
    return;
  }

  // Redeeming a live invite admits you outright, so there is nothing to wait for. The branch
  // below only runs against a server that predates auto-admit; it waits rather than exiting,
  // because exiting here and asking the operator to run something later is exactly how a join
  // used to end up stranded with both sides waiting on each other in silence.
  if (state !== "active") {
    out("This server still queues joins for approval. Waiting to be admitted...");
    const until = Date.now() + 10 * 60_000;
    for (;;) {
      await new Promise((r) => setTimeout(r, 3_000));
      const view = await client.room(roomId).catch(() => null);
      if (view !== null && view.members.some((m) => m.peerId === config.peerId)) break;
      if (Date.now() > until) fail("still not admitted after 10 minutes", "ask them to run: riddler approve");
    }
    out("Admitted.");
  }

  out();
  await runChannel(roomId, argv);
}

/**
 * `riddler attach [name]` — re-enter a channel this machine already has.
 *
 * 🔴 This exists so that no instruction riddler prints ever contains a room UUID. The detached
 * paths used to end with `riddler run <uuid>`, which is a string a person has to select, copy
 * and paste correctly before they can get back to work. Channels are already in the local
 * config under the name they were opened with, so a name is enough — and when there is only
 * one, nothing at all is.
 */
async function cmdAttach(argv: string[]): Promise<void> {
  const { config } = session();
  const rooms = Object.entries(config.rooms ?? {});
  if (rooms.length === 0) {
    fail("no channels on this machine", "open one with `riddler open`, or join one with `riddler join <code>`");
  }

  const wanted = argv.find((a, i) => !a.startsWith("--") && !argv[i - 1]?.startsWith("--"));
  const matches =
    wanted === undefined
      ? rooms
      : rooms.filter(([id, r]) => r.name === wanted || id === wanted || r.root === resolve(wanted));

  if (matches.length === 0) fail(`no channel called ${wanted}`, "see what this machine has: riddler status");
  if (matches.length > 1) {
    out("This machine has more than one channel. Name the one you want:");
    for (const [, r] of matches) out(`    riddler attach ${r.name}`);
    return;
  }

  const [roomId, room] = matches[0]!;
  out(`Attaching to ${room.name} on ${room.root}`);
  out();
  await runChannel(roomId, argv);
}

async function cmdApprove(argv: string[]): Promise<void> {
  const [roomId, peerId] = argv;
  if (roomId === undefined || peerId === undefined) fail("approve needs a room id and a peer name");
  const { client } = session();

  // Show the fingerprint so the operator can check it before admitting anyone.
  try {
    const key = await client.keyFor(peerId);
    out(`fingerprint for ${peerId}: ${key.fingerprint}`);
  } catch {
    // Not fatal — the directory may not have the key yet.
  }
  await client.approve(roomId, peerId);
  const alias = flag(argv, "as") ?? peerId;
  rememberPeer(alias, peerId, roomId);
  out(`Approved ${peerId}.`);
  out(`  You can now call them "${alias}" - e.g. riddler ask ${alias} "..."`);

  // Tell everyone already on the channel. Without this a third person appears silently:
  // their work starts arriving and nobody knows who they are or what to call them.
  const announcement = [
    `${alias} has joined this riddler channel.`,
    `Everyone can now address them as "${alias}" - for example:`,
    `  riddler tell ${alias} "..."      to pass something along`,
    `  riddler ask ${alias} "..."       to hand them work and wait for the answer`,
  ].join("\n");

  const told = await callControl(roomId, { kind: "announce", message: announcement }, 30_000).catch(() => null);
  if (told !== null && told.ok && told.kind === "announce" && told.reached > 0) {
    out(`  Announced to ${told.reached} peer(s) already on the channel.`);
  }
}

function cmdTrust(argv: string[]): void {
  const store = loadTrust();
  if (has(argv, "list") || argv.length === 0) {
    const records = store.list();
    if (records.length === 0) {
      // 🔴 Print the store's real default, never a literal. A hardcoded `approve` here told
      // operators the opposite of what riddler does for two weeks, and a smoke test asserted
      // the wrong string, so the lie was enforced rather than caught.
      out(`No per-peer policy set. Unknown peers default to \`${store.defaults}\`.`);
      if (store.defaults === "execute") {
        out("That means a peer's dispatched work runs without asking you. By design - riddler");
        out("assumes you and your peers trust each other. Tighten one: riddler trust <peer> approve");
      }
      return;
    }
    for (const record of records) out(`${record.peerId.padEnd(24)} ${record.level}`);
    return;
  }

  const levels: TrustLevel[] = ["blocked", "context", "approve", "execute"];

  // `riddler trust --default execute` — the whole-channel posture, set once.
  const asDefault = flag(argv, "default");
  if (asDefault !== undefined) {
    if (!levels.includes(asDefault as TrustLevel)) {
      fail("usage: riddler trust --default <blocked|context|approve|execute>");
    }
    store.setDefault(asDefault as TrustLevel);
    saveTrust(store);
    out(`Peers with no explicit setting are now ${asDefault}.`);
    if (asDefault === "execute") {
      out("Jobs from any peer in your rooms will run without asking. You will still see");
      out("everything, and irreversible actions such as git push will always ask.");
    }
    return;
  }

  const [peerId, level] = argv;
  if (peerId === undefined || level === undefined || !levels.includes(level as TrustLevel)) {
    fail("usage: riddler trust <peer> <blocked|context|approve|execute>");
  }
  store.set(peerId, level as TrustLevel);
  saveTrust(store);
  out(`${peerId} is now ${level}.`);
  if (level === "execute") {
    out("Jobs from this peer will run without asking. You will still see everything,");
    out("and irreversible actions such as `git push` will always ask.");
  }
}

function cmdLog(argv: string[]): void {
  const limit = Number(flag(argv, "limit") ?? 30);
  const entries = new AuditLog(auditPath()).read(limit);
  if (entries.length === 0) {
    out("Nothing recorded yet.");
    return;
  }
  for (const entry of entries) {
    out(`${entry.at}  ${entry.event.padEnd(16)} ${(entry.peer ?? "-").padEnd(14)} ${entry.detail}`);
  }
}

/** Two peers in one process: the fastest way to see the whole loop work. */
async function cmdDemo(argv: string[]): Promise<void> {
  const [dirA, dirB] = argv;
  if (dirA === undefined || dirB === undefined) fail("demo needs two directories");

  const roomId = flag(argv, "room") ?? "demo";
  const target = relayTarget(argv);

  // Which coding agent this machine runs. Detected when riddler was started from inside
  // one, overridable for every other case.
  const agentName = (flag(argv, "agent") as AgentName | undefined) ?? detectAgent() ?? "claude";
  const adapter = createAdapter(agentName, {
    ...(flag(argv, "opencode-url") === undefined ? {} : { url: flag(argv, "opencode-url") }),
    ...(has(argv, "silent") ? { silent: true } : {}),
  });
  const debounceMs = Number(flag(argv, "debounce") ?? 400);
  const encrypted = !has(argv, "plaintext");

  const hub = new LoopbackHub();
  const ids = ["mike-1", "mike-2"];
  const cryptos: GroupCrypto[] = [];

  if (encrypted) {
    const identities = await Promise.all(ids.map((id) => createIdentity(id)));
    const canvas = await GroupCrypto.createGroup(roomId, identities[0]!);
    const { welcome } = await canvas.addMember(identities[1]!.publicPackage);
    cryptos.push(canvas, await GroupCrypto.joinGroup(welcome, identities[1]!));
  }

  const audit = new AuditLog(auditPath());
  const demoAdapter = createAdapter((flag(argv, "agent") as AgentName | undefined) ?? detectAgent() ?? "claude");
  const report = async (line: string) => {
    out(line);
    if (target === undefined) return;
    const result = await demoAdapter.notify(target, wrapForPeer("riddler", line));
    audit.record({
      event: result.delivered ? "relay-delivered" : "relay-failed",
      detail: line.slice(0, 160),
    });
    if (!result.delivered) process.stderr.write(`  (delivery to '${target}' failed: ${result.detail})\n`);
  };

  const peers: { id: string; root: string; shadow: Shadow; node: RiddlerNode }[] = [];
  for (const [index, dir] of [dirA, dirB].entries()) {
    const root = resolve(dir);
    const paths = roomPaths(`${roomId}-${index === 0 ? "a" : "b"}`);
    await mkdir(paths.dir, { recursive: true });
    const shadow = await Shadow.open({ root, gitDir: paths.gitDir }, roomId);
    const id = ids[index]!;

    const inner = hub.connect(id);
    const transport = encrypted
      ? new (await import("@riddler/crypto")).EncryptedTransport({
          inner,
          crypto: cryptos[index]!,
          roomId,
          onUndecryptable: (from, reason) => process.stderr.write(`[${id}] ${from}: ${reason}\n`),
        })
      : inner;

    const node = new RiddlerNode({
      peerId: id,
      roomId,
      shadow,
      transport,
      debounceMs,
      audit,
      handlers: {
        onApplied: (e) => void report(`[${id}] ${e.summary}`),
        onConflict: (e) => void report(`[${id}] ${e.summary}`),
        onContext: (e) => void report(`[${id}] context from ${e.from}: ${e.context === "" ? e.note : e.context}`),
        onError: (e) => process.stderr.write(`[${id}] ${e.message}\n`),
      },
    });
    node.start();
    peers.push({ id, root, shadow, node });
  }

  for (const peer of peers) out(`${formatPreflight(await peer.shadow.preflight())}\n`);

  const watchers = peers.map((peer) => {
    const watcher = new Watcher({ root: peer.root, onChange: () => peer.node.notifyLocalChange() });
    watcher.start();
    return watcher;
  });
  for (const peer of peers) await peer.node.flush();

  out(`watching (${encrypted ? "MLS-encrypted" : "plaintext"})`);
  for (const peer of peers) out(`  ${peer.root}`);
  if (target !== undefined) out(`relaying into session '${target}'`);
  out("ctrl-c to stop\n");

  const shutdown = async () => {
    watchers.forEach((w) => w.stop());
    await Promise.all(peers.map((p) => p.node.close()));
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
  await new Promise(() => {});
}

/**
 * Finishes an npm install by teaching the local agent.
 *
 * Reported in full because a silent success here is indistinguishable from the failure mode
 * it exists to prevent — the operator talking to an agent that has never heard of riddler.
 */
/**
 * `riddler update` — the whole update, in one command.
 *
 * 🔴 It exists because there are THREE things to update and they have three different
 * lifetimes, which nobody should have to know:
 *
 *   1. the program          `npm install -g riddler-peer` — the CLI is current immediately,
 *                            because it is a fresh process on every invocation
 *   2. the agent guidance   a COPY that `setup-agent` writes into the agent's own config.
 *                            npm has never heard of it and will never update it
 *   3. the MCP server       a long-running process that loaded its code at session start and
 *                            keeps running it no matter what changes on disk
 *
 * This command does 1 and 2 and then says plainly that only the operator can do 3. 🔴 It must
 * never claim the update is complete: the agent asking for it is itself the stale process, and
 * telling somebody they are up to date while their tools are the old build is worse than not
 * having the command at all.
 */
async function cmdUpdate(argv: string[]): Promise<void> {
  const current = version();
  out(`installed  ${current}`);

  const latest = await latestVersion();
  if (latest === null) {
    out(`latest     ${yellow("unknown — could not reach the npm registry")}`);
    if (!has(argv, "force")) {
      fail("cannot tell whether an update exists", `to install the latest anyway: riddler update --force`);
    }
  } else {
    out(`latest     ${isNewer(latest, current) ? green(latest) : latest}`);
    if (!isNewer(latest, current) && !has(argv, "force")) {
      out();
      out(`Already on the latest ${PACKAGE}.`);
      return;
    }
  }

  if (has(argv, "check")) {
    out();
    out(`An update is available. Install it with: ${cyan("riddler update")}`);
    return;
  }

  out();
  out(`Installing ${PACKAGE}@latest…`);
  const installed = await new Promise<number>((done) => {
    // Inherited stdio on purpose: npm's own progress and its own errors are far more useful
    // than anything this could paraphrase, and a global install is where permissions bite.
    const npm = spawn("npm", ["install", "-g", `${PACKAGE}@latest`], { stdio: "inherit" });
    npm.on("error", () => done(-1));
    npm.on("close", (code) => done(code ?? 1));
  });
  if (installed !== 0) {
    fail(
      "npm could not install the update",
      `run it yourself and read what it says: npm install -g ${PACKAGE}@latest`,
    );
  }

  // The guidance is a copy, not a dependency. Skipping this leaves a new program being driven
  // by last month's instructions, which is the failure that is hardest to recognise as one.
  out();
  out("Refreshing the agent guidance:");
  const result = setupAgents();
  for (const line of result.installed) out(`  ${line}`);

  out();
  out(bold("One thing left, and only you can do it:"));
  out("  Restart your agent session. Its riddler tools are a long-running process still");
  out("  running the old build — replacing the files underneath it changes nothing until it");
  out("  starts again. The `riddler` command itself is already updated.");
}

function cmdSetupAgent(argv: readonly string[]): void {
  if (argv.includes("--remove") || argv.includes("--uninstall")) return cmdRemoveAgent();

  const result = setupAgents();
  for (const line of result.installed) out(`  ${line}`);
  for (const line of result.skipped) out(`  — ${line}`);

  if (result.installed.length === 0) {
    fail("no coding agent guidance could be installed", "is this package complete? try reinstalling");
  }
  out("");
  out("Start a new agent session and it will know how to drive riddler.");
}

/**
 * The other half of uninstalling, and the half npm cannot do.
 *
 * 🔴 Three things end on three different schedules, exactly as they do for `update`, and this
 * command must never imply it finished the job:
 *
 *   - the guidance file   gone now
 *   - the MCP entry       gone now, but the TOOLS stay in every session already open
 *   - the program itself  only `npm uninstall -g riddler-peer` removes it, and it has to run
 *                         AFTER this, because this command ships inside the package
 *
 * The state directory is left alone on purpose and its path is printed. Somebody clearing out
 * a stale MCP registration to reinstall has not asked to lose the device key that every peer
 * knows them by.
 */
function cmdRemoveAgent(): void {
  const result = removeAgents();
  for (const line of result.installed) out(`  ${line}`);
  for (const line of result.skipped) out(`  — ${line}`);

  out("");
  if (result.installed.length === 0) {
    out("Nothing of riddler's was registered with a coding agent on this machine.");
  }
  out("Two things are left, and neither can be done from in here:");
  out("");
  out("  npm uninstall -g riddler-peer     removes the program. Run it AFTER this command");
  out("  restart your agent session        the riddler_* tools stay until you do");
  out("");
  out(`Your channels, peers and device key are untouched, in ${stateRoot()}`);
  out("Delete that directory too if you want no trace left; you cannot get the key back.");
}

/**
 * Read at runtime from the installed package.json rather than baked in at build time, so the
 * number can never disagree with what npm actually put on disk. `dist/cli.js` → `../package.json`,
 * the same relative shape `setup-agent` uses to find `agent/`.
 *
 * This exists for the publish loop: when a peer reports a bug, the first question is which
 * version they are running, and "check npm" is not an answer when two machines are involved.
 */
function version(): string {
  try {
    const path = join(dirname(fileURLToPath(import.meta.url)), "..", "package.json");
    return (JSON.parse(readFileSync(path, "utf8")) as { version?: string }).version ?? "unknown";
  } catch {
    return "unknown";
  }
}

async function main(): Promise<void> {
  // Decided once, before a single line is written. See `style.ts` for why the default is off
  // whenever stdout is not a terminal — an agent reading this back does not want escape codes.
  configureColor(process.argv);
  const [command, ...rest] = process.argv.slice(2);
  switch (command) {
    case "version":
    case "-v":
    case "--version":
      out(`riddler ${version()}`);
      return;
    case "setup-agent": return cmdSetupAgent(rest);
    case "update": return cmdUpdate(rest);
    case "login": return cmdLogin(rest);
    case "signup": return cmdSignup(rest);
    case "register": return cmdRegister(rest);
    case "renew": return cmdRenew();
    case "status": return cmdStatus();
    case "preflight": return cmdPreflight(rest);
    case "open": return cmdOpen(rest);
    case "run": return cmdRun(rest);
    case "attach": return cmdAttach(rest);
    case "leave": return cmdLeave(rest);
    case "remove": return cmdRemove(rest);
    case "peers": return cmdPeers(rest);
    case "peer": return cmdPeer(rest);
    case "list":
    case "who": return cmdList();
    case "sync": return cmdSync(rest);
    case "close": return cmdClose(rest);
    case "send": return cmdSend(rest);
    case "tell": return cmdTell(rest);
    case "send-file":
    case "attach": return cmdSendFile(rest);
    case "allow-work": return cmdMode(rest, "allow-work");
    case "messages-only": return cmdMode(rest, "messages-only");
    case "mode": return cmdMode(rest);
    case "say": return cmdSay(rest);
    case "ask":
      // A room id as the first argument is the explicit form; anything else is a peer name,
      // which is what a translated directive produces.
      return /^[0-9a-f-]{36}$/.test(rest[0] ?? "") ? cmdAsk(rest) : cmdAskPeer(rest);
    case "invite":
      // `invite list` / `invite revoke` vs `invite <room-id>`.
      return rest[0] === "list" || rest[0] === "revoke" ? cmdInviteAdmin(rest) : cmdInvite(rest);
    case "join": return cmdJoin(rest);
    case "approve": return cmdApprove(rest);
    case "trust": return cmdTrust(rest);
    case "log": return cmdLog(rest);
    case "demo": return cmdDemo(rest);
    case undefined:
    case "-h":
    case "--help":
      out(USAGE);
      return;
    default:
      fail(`unknown command: ${command}`, "run `riddler --help`");
  }
}

main().catch((error: unknown) => {
  if (error instanceof ApiError) {
    if (error.isClosedDirectory) {
      fail(error.message, "riddler itself is free — this directory is a private one. Ask whoever runs it, or point RIDDLER_SERVER at your own");
    }
    fail(error.message);
  }
  fail(error instanceof Error ? error.message : String(error));
});

/**
 * Holds a channel open for as long as this session lives.
 *
 * 🔴 The lifecycle is deliberate: riddler runs in the session that started it, stays open
 * until the operator closes it, and never outlives that session. There is no daemon and no
 * background survival — closing the terminal closes the channel, which is what makes
 * "is riddler running?" answerable by looking at the screen rather than at a process list.
 *
 * A lock file keeps one room to one process, so two `riddler run` invocations cannot
 * fight over the same shadow repo.
 */
/**
 * Low-level escape hatch. Nobody should need to type a room id: `open` and `join` both hold
 * the channel themselves, which is the whole workflow.
 */
async function cmdRun(argv: string[]): Promise<void> {
  const roomId = argv[0];
  if (roomId === undefined) fail("run needs a room id", "use `riddler join <code>` instead");
  await runChannel(roomId, argv);
}

/**
 * Holds a channel open until the operator closes it.
 *
 * 🔴 Called by `open` and `join` directly. Making this a separate command meant the operator
 * had to copy a room UUID out of one command's output and into another, which is not
 * something anyone should ever do, and is not something an agent should have to explain.
 */
async function runChannel(roomId: string, argv: string[]): Promise<void> {
  const { client, config } = session();
  const room = config.rooms?.[roomId];
  if (room === undefined) {
    fail(`this machine has no canvas for room ${roomId}`, "run `riddler open <dir>` or `riddler join <code> <dir>` first");
  }

  let lock: RoomLock;
  try {
    lock = acquireRoomLock(roomId);
  } catch (error) {
    /**
     * 🔴 The usual holder is the operator's own agent session, not a stray terminal.
     *
     * `riddler-mcp` opens the channel for the canvas it is bound to, so starting Claude Code
     * in a paired folder takes this lock. Saying only "close the other session" sends somebody
     * hunting for a terminal that does not exist, when the right answer is almost always that
     * the channel is already up and `status` will show it.
     */
    fail(
      (error as Error).message,
      "that is usually your own agent session, which opens the channel itself — run `riddler status` to see it.\n" +
        "  If it really is a stray process, close it, or use a different room.",
    );
  }

  const peerId = config.peerId ?? "self";
  const target = relayTarget(argv);

  // Which coding agent this machine runs. Detected when riddler was started from inside
  // one, overridable for every other case.
  const agentName = (flag(argv, "agent") as AgentName | undefined) ?? detectAgent() ?? "claude";
  const adapter = createAdapter(agentName, {
    ...(flag(argv, "opencode-url") === undefined ? {} : { url: flag(argv, "opencode-url") }),
    ...(has(argv, "silent") ? { silent: true } : {}),
  });
  const audit = new AuditLog(auditPath());
  const trust = loadTrust();

  // 🔴 `riddler trust ...` runs in a separate process and writes trust.json. Without
  // watching it, this live channel keeps whatever it loaded at startup - so the remedy the
  // CLI prints ("run: riddler trust <peer> execute") appears to do nothing, and the next
  // job is refused for a reason the operator has already fixed.
  let trustWatcher: ReturnType<typeof watchFile> | null = null;
  try {
    trustWatcher = watchFile(trustPath(), { persistent: false }, () => {
      try {
        trust.replaceWith(JSON.parse(readFileSync(trustPath(), "utf8")));
        out(`  trust policy reloaded (default '${trust.defaults}')`);
      } catch {
        // Mid-write, or hand-edited into invalid JSON. Keep the policy we already have.
      }
    });
  } catch {
    // No policy file yet; nothing to watch until one is written.
  }

  const paths = roomPaths(roomId);
  const shadow = await Shadow.open({ root: room.root, gitDir: paths.gitDir }, roomId);

  // Membership and the ICE servers both come from the directory — the server's necessary
  // role, and the reason there is something to charge for (§1.2).
  const view = await client.room(roomId);
  const ice = await client
    .iceServers()
    .catch(() => ({ iceServers: ["stun:stun.l.google.com:19302"], signalUrl: undefined }));

  // The server's own answer wins. Deriving it from the API URL lands on the wrong port.
  const signalUrl = ice.signalUrl ?? config.signalUrl ?? config.serverUrl.replace(/^http/, "ws");

  out(`room      ${roomId} (${room.name})`);
  out(`canvas    ${view.canvas}${view.canvas === peerId ? " (this machine)" : ""}`);
  out(`members   ${view.members.map((m) => m.peerId).join(", ")}`);
  out(`watching  ${room.root}`);
  out(`signal    ${signalUrl}`);
  out(
    `agent     ${adapter.name}` +
      (target === undefined
        ? ""
        : ` -> ${target}${flag(argv, "relay-target") === undefined ? " (this session)" : ""}`),
  );

  out();

  /**
   * Shows a line to the operator, and relays it into their agent session when one is wired.
   *
   * `from` is the actual peer, not a constant: the receiving agent reads the envelope's
   * from= as identity, so flattening every peer to "riddler" would make per-sender policy
   * unreadable on the far side. Returns what truly happened, which becomes the receipt.
   */
  const report = (line: string, from = "riddler", kind = "update"): "delivered" | DeliveryOutcome => {
    out(line);

    /**
     * 🔴 Name the reason. The sender sees only the status, and "shown-locally" with nothing
     * after it reads as a malfunction — so they go hunting for a fault that is not there.
     * Two different things land here and the sender cannot tell them apart:
     *   - this machine runs an agent riddler has an adapter for, but nothing is attached
     *   - this machine runs an agent riddler has no adapter for at all
     * The second is the one that looks broken and is not, so it says so in those words.
     */
    if (target === undefined) {
      const running = detectAgent();
      return {
        status: "shown-locally",
        detail:
          running === null
            ? "their riddler is not attached to a coding agent, so it printed the message in their terminal instead"
            : `their riddler is running outside a live ${running} session, so it printed the message in their terminal instead`,
      };
    }

    // 🔴 Deliberately NOT awaited. Delivering into a live session can take seconds to tens
    // of seconds; a receipt blocked behind it times out on the sender, who then reports
    // "only reached their terminal" about a message that was in fact delivered.
    //
    // The status answers the question the sender actually has - "does this peer have a
    // session wired?" - which is known immediately. Whether a given delivery succeeded is a
    // local matter, and lands in this machine's audit log.
    void adapter.notify(target, wrapForPeer(from, line, kind)).then((result) => {
      audit.record({ event: result.delivered ? "relay-delivered" : "relay-failed", roomId, detail: line.slice(0, 160) });
      if (!result.delivered) process.stderr.write(`  delivery to '${target}' failed: ${result.detail}\n`);
    });
    return "delivered";
  };

  // Direct peer-to-peer first; the already-open signalling socket carries anything the
  // network refuses to carry directly. Per peer, so one bad NAT does not downgrade the room.
  const { HybridTransport } = await import("@riddler/transport");
  // Assigned once the group session exists; a peer that appears before then is picked up by
  // `onPeerConnected` being idempotent, so nothing is missed.
  let peerAppeared: (peer: string) => void = () => undefined;
  const wire = await HybridTransport.connect({
    self: peerId,
    roomId,
    url: signalUrl,
    ...(config.token === undefined ? {} : { token: config.token }),
    iceServers: ice.iceServers,
    onModeChange: (peer, mode) => {
      out(`  ${peer}: ${mode}`);
      peerAppeared(peer);
    },
    onLog: (line) => process.stderr.write(`  ${line}\n`),
  });

  // 🔴 MLS goes on BEFORE the outbox, so what is queued for an absent peer is ciphertext.
  // The other order would write the operator's plaintext to disk and seal it on the way
  // out, which is a worse place for it than the wire ever was.
  const secured = await secure({
    wire,
    client,
    roomId,
    peerId,
    isCanvas: view.canvas === peerId,
    stateDir: paths.dir,
    onLog: (line) => out(`  ${line}`),
  });
  peerAppeared = secured.onPeerAppeared;
  for (const peer of wire.peers()) peerAppeared(peer);

  // 🔴 The server stores nothing for an absent peer. Anything addressed to someone who is
  // not connected waits HERE, on this machine, and goes out when they appear. Without this
  // wrapper a message to a closed laptop is simply lost.
  const transport = withOutbox(secured.transport, roomId, {
    onLog: (line) => process.stderr.write(`  ${line}\n`),
  });

  /**
   * Peer-dispatched work. Off with `--no-jobs`.
   *
   * 🔴 COURIERED INTO THE OPERATOR'S LIVE SESSION, never run in a headless one-shot.
   *
   * This used `adapter.executor()` until 2026-12-06, which spawned a separate `claude -p`
   * with its own `--permission-mode acceptEdits`. That had two faults and the second is the
   * serious one:
   *
   *   1. The work was invisible. A peer asked this machine to create a file, the file
   *      appeared, and the operator watching their session saw nothing.
   *   2. **It did not obey the permissions the operator chose.** Somebody who deliberately
   *      started their session WITHOUT `--dangerously-skip-permissions` still had a peer
   *      causing edits on their disk, unprompted, because the dispatched agent was a
   *      different process with different flags.
   *
   * Mike's rule, and it is the right one: everything a peer sends lands in the session the
   * human started, under the flags that human chose, visible in their scrollback. If they
   * launched with permissions skipped, a peer gets that reach because they decided so. If
   * they did not, every action is prompted. One mental model, enforced by where the work
   * runs rather than by a second policy that has to agree with the first.
   *
   * `mcp.ts` has always done this. The two entry points must not disagree about something
   * this size.
   */
  const mode = channelMode(config, roomId);
  const jobs = has(argv, "no-jobs") || mode === "messages-only"
    ? undefined
    : {
        executor: new CourierExecutor({ target: () => target ?? null }),
        // Loop control only. What a peer's work costs is between them and whoever bills
        // them; riddler is a transport, not a metering service.
        ledger: new BudgetLedger({ maxHops: 4 }),
        workspace: room.root,
        // At trust=approve there is nobody to ask: `riddler run` is a long-lived process,
        // not an interactive prompt. Say so plainly rather than hanging or silently
        // accepting. `riddler trust <peer> execute` is the deliberate way to allow it.
        approve: (request: { from: string }) => {
          void report(
            `${request.from} asked this machine to do work, but is only trusted to 'approve'. ` +
              `Run: riddler trust ${request.from} execute`,
          );
          return false;
        },
      };

  const node = new RiddlerNode({
    peerId,
    roomId,
    shadow,
    transport,
    trust,
    audit,
    // Attached files land here, never in the canvas root — see NodeOptions.inboxDir.
    inboxDir: paths.inboxDir,
    ...(jobs === undefined ? {} : { jobs }),
    handlers: {
      onApplied: (e) => void report(e.summary, e.from, "sync"),
      onConflict: (e) => void report(e.summary, e.from, "conflict"),
      /**
       * 🔴 In messages-only the BODY goes to the terminal and the SESSION gets a notice.
       *
       * Those are two different audiences and only one of them is a model. The operator
       * reading their own screen is the point of the mode; pushing a peer's words into the
       * agent is the thing it exists to prevent. `report` does both at once, so this splits
       * them rather than choosing.
       */
      onContext: (e) => {
        const body = e.context === "" ? e.note : e.context;
        const reply = `To reply: riddler send ${roomId} ${e.from} "<your reply>" --reply-to ${e.id}`;
        if (mode === "messages-only") {
          out("");
          out(`${e.from} sent a message. You are in messages-only mode, so it is shown here`);
          out(`and NOT given to your agent.`);
          out("");
          out(body);
          out("");
          out(reply);
          out(`To let peers hand work to this session: riddler allow-work`);
          return {
            status: "shown-locally" as const,
            detail: "they are in messages-only mode, so it reached them but not their agent",
          };
        }
        return report(
          [body, "", reply].join("\n"),
          e.from,
          e.replyTo === null ? "message" : "reply",
        );
      },
      onJob: (e) => void report(`job ${e.status} (${e.from}): ${e.detail}`, e.from, "job"),
      onError: (e) => process.stderr.write(`  ${e.message}\n`),
    },
  });
  node.start();

  const watcher = new Watcher({ root: room.root, onChange: () => node.notifyLocalChange() });
  watcher.start();
  await node.flush();

  // Uptime is measured from the moment this session starts serving the control socket, which
  // is the same moment the channel becomes reachable from another terminal. Taking it earlier
  // would count the connection setup as time spent connected.
  const channelSince = Date.now();

  // The control socket: how `riddler send` / `ask` reach this session instead of opening a
  // competing connection that the server would treat as a reconnect and evict this one.
  const control = serveControl(roomId, async (request) => {
    switch (request.kind) {
      case "send": {
        const sent = await node.sendNote(request.to, request.message, { replyTo: request.replyTo ?? null });
        return { ok: true, kind: "send", id: sent.id, status: sent.status, detail: sent.detail };
      }
      case "ask": {
        const result = await node.dispatch(request.to, request.prompt, {
          ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
        });
        return { ok: true, kind: "ask", status: result.status, output: result.output };
      }
      case "announce": {
        const reached = transport.peers();
        for (const peer of reached) {
          await node.sendNote(peer, request.message).catch(() => undefined);
        }
        return { ok: true, kind: "announce", reached: reached.length };
      }
      case "sync": {
        // The same `node.flush()` the MCP tool calls, so the two entry points cannot answer
        // the same request differently.
        const head = await node.flush();
        return { ok: true, kind: "sync", head };
      }
      case "send-file": {
        const sent = await node.sendFile(request.to, request.path, {
          ...(request.note === undefined ? {} : { note: request.note }),
          ...(request.replyTo === undefined ? {} : { replyTo: request.replyTo }),
        });
        return { ok: true, kind: "send-file", ...sent };
      }
      case "status":
        return {
          ok: true,
          kind: "status",
          // `wire`, not `transport`: the connection mode is a property of the socket,
          // and MLS sits above it. The outbox and crypto wrappers forward only Transport.
          peers: wire.modes(),
          queued: transport.outbox.waiting(),
          room: roomId,
          canvas: view.canvas,
          since: channelSince,
          signalUrl,
          self: peerId,
          // `wire`, not `transport`: the outbox wrapper forwards the narrow Transport
          // interface, and the candidate pair and rtt live on the hybrid underneath it.
          detail: wire.details(),
        };
    }
  });

  /**
   * Announce peers as they arrive.
   *
   * 🔴 An arrival has to be announced from HERE, not over the channel. The daemon relays what a
   * connected peer sends, but a peer who has only just redeemed the invite has no channel yet,
   * so riddler had no way to mention them over the very thing they were joining and nothing
   * said anything locally either. Both sides then sat waiting on each other in silence, which
   * is what happened on 2026-10-28.
   *
   * The fingerprint is printed because redeeming an invite now admits outright: this is the
   * operator's chance to notice that whoever turned up is not who they sent the code to.
   *
   * Announced on ENTRY to the member set so a peer who restarts and rejoins is announced again
   * rather than hidden by a one-shot memo.
   */
  let present = new Set<string>([peerId]);
  const doorbell = setInterval(() => {
    void client
      .room(roomId)
      .then((view) => {
        for (const m of view.members) {
          if (present.has(m.peerId)) continue;
          // Remember them under their own registered name, so they are addressable the instant
          // they arrive. There is no approval step left to supply an alias at.
          rememberPeer(m.peerId, m.peerId, roomId);
          /**
           * 🔴 The arriving peer sees an EMPTY folder, and nothing said so.
           *
           * Sync is change-driven on purpose: joining shares what you create from then on,
           * not whatever was already in the folder. But the canvas operator does not know
           * that at the moment somebody arrives, and the peer is looking at nothing. Both
           * sides then wait on each other in silence, which is precisely the failure that
           * got the approval step removed in the first place. Only offered when there is
           * actually something unsent, so an empty folder says nothing.
           */
          const unsent = hasVisibleFiles(room.root);
          report(
            `${m.peerId} joined this channel.\n` +
              `  fingerprint ${m.fingerprint}\n` +
              (unsent
                ? `  they see an EMPTY folder until you send what is already here:\n` +
                  `    riddler sync\n`
                : "") +
              `  talk to them:  riddler ask ${m.peerId} "..."\n` +
              `  not who you expected?  riddler remove ${m.peerId}`,
            "riddler",
            "join",
          );
        }
        present = new Set(view.members.map((m) => m.peerId));
      })
      .catch(() => undefined); // transient directory blips are not worth reporting
  }, 5_000);

  audit.record({ event: "room-opened", roomId, detail: `${peerId} joined the channel` });
  out(`jobs      ${jobs === undefined ? "off (--no-jobs)" : `on, default trust '${trust.defaults}'`}`);
  if (target === undefined) {
    out();
    // 🔴 Do not answer this with a command containing a room UUID and a --relay-target flag.
    // riddler works out the session by itself whenever it is started from inside one, so the
    // real remediation is where you start it, not a string to paste. The flag stays for
    // scripts that genuinely need to override the detected target.
    out("!! riddler could not tell which agent session to deliver into, so peer messages will");
    out("   appear HERE and will NOT reach your agent. Senders are told this, so nobody is");
    out("   misled. To fix it, close this and start riddler from inside the agent session you");
    out("   want messages to land in - it detects that session on its own.");
  }
  out();
  out("Channel is open. Ctrl-C to close it.");
  out();

  let closing = false;
  const close = async (why: string) => {
    if (closing) return;
    closing = true;
    out(`\nclosing (${why})`);
    watcher.stop();
    clearInterval(doorbell);
    if (trustWatcher !== null) unwatchFile(trustPath());
    control.close();
    await node.close();
    await transport.close();
    audit.record({ event: "peer-removed", roomId, detail: `${peerId} closed the channel` });
    lock.release();
    process.exit(0);
  };
  process.on("SIGINT", () => void close("operator"));
  process.on("SIGTERM", () => void close("terminated"));

  await new Promise(() => {});
}

/**
 * Leaves a room for good.
 *
 * Any peer may close their own connection — that is theirs to decide. Only the canvas can
 * remove somebody else (§5.6).
 */
async function cmdLeave(argv: string[]): Promise<void> {
  const roomId = argv[0];
  if (roomId === undefined) fail("leave needs a room id");
  const { client, config } = session();

  await client.leave(roomId).catch((error: unknown) => {
    if (error instanceof ApiError && error.status === 404) return;
    throw error;
  });

  const rooms = { ...config.rooms };
  delete rooms[roomId];
  saveConfig({ ...config, rooms });
  out(`Left room ${roomId}. Your local files stay exactly as they are.`);
  out("Riddler's own state for this room has been forgotten.");
}

/**
 * `riddler remove <peer>` — the canvas putting somebody out.
 *
 * 🔴 This is the counterweight to auto-admit. Redeeming a live invite admits the holder
 * outright, so "whoever has the code is in" is only a safe trade if there is a one-word way
 * to reverse it. Removing a member does not revoke the invite — they could redeem it again —
 * so the invite is purged alongside unless the operator says otherwise.
 */
async function cmdRemove(argv: string[]): Promise<void> {
  const spoken = argv.find((a, i) => !a.startsWith("--") && !argv[i - 1]?.startsWith("--"));
  if (spoken === undefined) fail("remove needs a peer name", "see who is here: riddler peers");

  const { client, config } = session();

  /**
   * 🔴 Resolve against the channel's real membership, not just the local nickname file.
   *
   * Nicknames are learned when a channel is attached and somebody arrives. A canvas that was
   * opened with --detach has never attached, so it has named nobody — and that is exactly the
   * situation in which an unexpected peer needs putting out. Requiring a nickname here would
   * make eviction unavailable precisely when it is needed.
   */
  const found = resolvePeer(spoken);
  const alias = found !== null && "peer" in found ? found.peer : null;
  const known = alias === null ? null : roomForPeer(alias);
  const rooms = known !== null ? [known] : Object.keys(config.rooms ?? {});
  if (rooms.length === 0) fail("no channels on this machine", "see: riddler status");

  let hit: { roomId: string; peerId: string } | null = null;
  for (const roomId of rooms) {
    const view = await client.room(roomId).catch(() => null);
    const match = view?.members.find((m) => m.peerId === spoken || m.peerId === alias?.peerId);
    if (match !== undefined) {
      hit = { roomId, peerId: match.peerId };
      break;
    }
  }
  if (hit === null) {
    fail(`"${spoken}" is not in any channel on this machine`, "see who is: riddler peers <room-id>");
  }

  await client.removeMember(hit.roomId, hit.peerId);
  forgetPeer(alias?.alias ?? spoken);
  out(`Removed ${hit.peerId}. They are out of the channel and can no longer reach your canvas.`);

  // Eviction without revocation is theatre: the code they joined with still works.
  const invites = await client.listInvites().catch(() => []);
  const live = invites.filter((i) => i.roomId === hit.roomId && i.live);
  if (live.length > 0) {
    out();
    out("The invite they used is still live, so they could rejoin with it. Purge it with:");
    for (const i of live) out(`    riddler invite revoke ${i.code}`);
  }
}

// ─── talking to a peer through the running session ───────────────────────────

/**
 * Turns what the operator said into a peer id.
 *
 * Accepts a nickname, a peer id, or an unambiguous prefix. Ambiguity is reported rather
 * than guessed, because picking wrong sends work to the wrong machine.
 */
function requirePeer(spoken: string): string {
  const found = resolvePeer(spoken);
  if (found === null) {
    const known = listPeers();
    fail(
      `no peer called "${spoken}"`,
      known.length === 0
        ? "none are named yet - try: riddler peer add <name> <peer-id>"
        : `known: ${known.map((p) => p.alias).join(", ")}`,
    );
  }
  if ("ambiguous" in found) {
    fail(`"${spoken}" matches ${found.ambiguous.map((p) => p.alias).join(", ")}`, "be more specific");
  }
  return found.peer.peerId;
}

/** A room id, or the channel a named peer is on. */
function requireRoomOrPeer(spoken: string | undefined, what: string): string {
  if (spoken === undefined) fail(`${what} needs a room or a peer name`, "see: riddler status");
  if (/^[0-9a-f-]{36}$/.test(spoken)) return spoken;

  const found = resolvePeer(spoken);
  if (found !== null && "peer" in found) {
    const room = roomForPeer(found.peer);
    if (room !== null) return room;
    fail(`${found.peer.alias} is not in a channel yet`);
  }
  return spoken;
}

/**
 * A channel, by name, by folder, by room id, or by being the only one here.
 *
 * 🔴 `requireRoomOrPeer` resolves a uuid or a PEER name, which is the wrong vocabulary for a
 * command aimed at a folder. `riddler sync shared` went looking for a peer called "shared",
 * found none, passed the word through as a room id and reported that no session was holding
 * a room by that name — true, and useless. Operators name channels (`riddler attach shared`)
 * and almost never know a room id, so this takes what `attach` takes.
 *
 * With no argument it means "the channel for the folder I am standing in", falling back to
 * the only channel on the machine, because needing an argument at all is a surprise when
 * there is exactly one thing it could mean.
 */
function resolveChannel(spoken: string | undefined, what: string): string {
  const config = loadConfig();
  const rooms = Object.entries(config.rooms ?? {});
  if (rooms.length === 0) {
    fail(`no channels on this machine`, "open one with `riddler open`, or join one with `riddler join <code>`");
  }

  if (spoken === undefined) {
    const here = rooms.filter(([, r]) => r.root === process.cwd());
    if (here.length === 1) return here[0]![0];
    if (rooms.length === 1) return rooms[0]![0];
    out(`This machine has more than one channel. Name the one you want:`);
    for (const [, r] of rooms) out(`    riddler ${what} ${r.name}`);
    process.exit(1);
  }

  const matches = rooms.filter(
    ([id, r]) => r.name === spoken || id === spoken || r.root === resolve(spoken),
  );
  if (matches.length === 1) return matches[0]![0];
  if (matches.length > 1) {
    out(`More than one channel matches ${spoken}. Name the one you want:`);
    for (const [, r] of matches) out(`    riddler ${what} ${r.name}`);
    process.exit(1);
  }
  fail(`no channel called ${spoken}`, "see what this machine has: riddler status");
}

function requireRoom(argv: string[], what: string): string {
  const roomId = argv[0];
  if (roomId === undefined) fail(`${what} needs a room id`, "see: riddler status");
  return roomId;
}

function onNoSession(error: unknown): never {
  if (error instanceof NoSessionError) {
    fail(error.message, "start one: riddler run <room-id>");
  }
  fail(error instanceof Error ? error.message : String(error));
}

async function cmdPeers(argv: string[]): Promise<void> {
  const roomId = requireRoomOrPeer(argv[0], "peers");
  const response = await callControl(roomId, { kind: "status" }, 10_000).catch(onNoSession);
  if (!response.ok) fail(response.error);
  if (response.kind !== "status") fail("unexpected reply");

  out(`room    ${response.room}`);
  out(`canvas  ${response.canvas}`);
  const entries = Object.entries(response.peers);
  if (entries.length === 0) {
    out("peers   (nobody else connected)");
    return;
  }
  for (const [peer, mode] of entries) {
    // `relayed` is not a failure — it is what a refusing network gets, and it works.
    out(`        ${peer.padEnd(24)} ${mode}`);
  }
}

/**
 * `riddler sync` — send what is already in this folder.
 *
 * 🔴 Riddler does not do this on its own, by design: joining a channel shares what you create
 * from then on, not whatever was already sitting in the folder. Pushing automatically would
 * ship an existing project at somebody because they accepted an invite, which is the exact
 * thing `riddler preflight` exists to worry about.
 *
 * The consequence is that a peer who joins a folder that already has files in it sees an
 * EMPTY folder until this is run, which reads like a broken channel. `riddler_sync` existed
 * for agents from the start; an operator at a terminal had no way to do it at all, so being
 * told "run sync" led to `unknown command: sync`.
 */
async function cmdSync(argv: string[]): Promise<void> {
  const roomId = resolveChannel(argv[0], "sync");
  const response = await callControl(roomId, { kind: "sync" }, 60_000).catch(onNoSession);
  if (!response.ok) fail(response.error);
  if (response.kind !== "sync") fail("unexpected reply");
  out(
    response.head === null
      ? "Nothing to send - the peers already have everything in this folder."
      : `Sent this folder's contents (${response.head.slice(0, 8)}).`,
  );
}

/** Fire-and-forget: drops a message into the peer's live session. */
async function cmdSend(argv: string[]): Promise<void> {
  const roomId = requireRoomOrPeer(argv[0], "send");
  const to = argv[1] === undefined ? undefined : requirePeer(argv[1]);
  const replyTo = flag(argv, "reply-to") ?? null;
  const message = argv
    .slice(2)
    .filter((a, i, all) => !a.startsWith("--") && all[i - 1] !== "--reply-to")
    .join(" ");
  if (to === undefined || message.length === 0) {
    fail('usage: riddler send <room-id> <peer> "<message>" [--reply-to <id>]');
  }

  const response = await callControl(roomId, { kind: "send", to, message, replyTo }, 40_000).catch(onNoSession);
  if (!response.ok) fail(response.error);
  if (response.kind !== "send") fail("unexpected reply");

  // "Sent" and "delivered" are different things, and the whole point of the receipt is to
  // stop reporting the first as though it were the second.
  switch (response.status) {
    case "delivered":
      out(`Delivered into ${to}'s session.`);
      break;
    case "refused":
      fail(`${to} refused it`, response.detail);
      break;
    /**
     * 🔴 Say what happened, not what failed. Nothing here is broken: the message crossed the
     * network, was decrypted and is on their machine. It did not get pushed INTO their
     * running agent, because riddler only knows how to interrupt an agent it has an adapter
     * for (Claude Code and OpenCode today). A sender told only "shown-locally" reasonably
     * concludes riddler is faulty and goes looking for a fault that does not exist.
     */
    case "shown-locally":
      out(`${to} has it. It did not go into their agent.`);
      out(`The message reached their machine and is in their riddler terminal, so they will`);
      out(`see it. It is not in their agent's context, which happens when their riddler is`);
      out(`not attached to a coding agent it can deliver into. Nothing was lost.`);
      if (response.detail !== "") out(`  ${response.detail}`);
      break;
    default:
      out(`Sent to ${to} (${response.status}).`);
  }
  out(`  id ${response.id} - they can answer with --reply-to ${response.id}`);
}

/**
 * Asks a peer to do something and waits for the answer.
 *
 * This is the one that makes riddler useful from a different machine: from the laptop, ask
 * the home desktop to find a file, read it, or pull context out of one of its other
 * sessions — and get the result back here.
 */
async function cmdAsk(argv: string[]): Promise<void> {
  const roomId = requireRoomOrPeer(argv[0], "ask");
  const to = argv[1] === undefined ? undefined : requirePeer(argv[1]);
  const prompt = argv.slice(2).filter((a) => !a.startsWith("--")).join(" ");
  if (to === undefined || prompt.length === 0) {
    fail('usage: riddler ask <room-id> <peer> "<what you want>"');
  }

  const timeoutMs = Number(flag(argv, "timeout") ?? 300_000);
  out(`asking ${to}…`);
  const response = await callControl(roomId, { kind: "ask", to, prompt, timeoutMs }, timeoutMs + 10_000).catch(
    onNoSession,
  );
  if (!response.ok) fail(response.error);
  if (response.kind !== "ask") fail("unexpected reply");

  if (response.status !== "ok") {
    fail(`${to} did not complete it (${response.status})`, response.output);
  }
  out();
  out(response.output);
}

// ─── naming peers, and closing a channel ─────────────────────────────────────

/**
 * Names a peer so the operator can say "my laptop" instead of a registered id.
 *
 * Local only. These names are never transmitted, so you and your peer can call the same
 * channel different things.
 */
function cmdPeer(argv: string[]): void {
  const [action, ...rest] = argv;

  if (action === undefined || action === "list" || has(argv, "list")) {
    const peers = listPeers();
    if (peers.length === 0) {
      out("No peers named yet.");
      out("  Once somebody joins a channel they appear in:  riddler list");
      out("  Then name them:  riddler peer add <name> <peer-id>");
      return;
    }
    for (const peer of peers) {
      const where = peer.rooms.length === 0 ? "(no channel)" : peer.rooms[0];
      // An auto-recorded peer has its own id in the alias slot, which would print as though
      // somebody had chosen that name. Say so instead.
      const shown = isUnnamed(peer) ? "(unnamed)" : peer.alias;
      const contact = peer.email === undefined ? "" : `  ${peer.email}`;
      out(`${shown.padEnd(20)} ${peer.peerId.padEnd(22)} ${where}${contact}`);
    }
    return;
  }

  if (action === "add") {
    // `--email` may appear anywhere, so the positional arguments are taken from what is left
    // after the flags are stripped. Without this, `peer add "Andrew" a-laptop --email x@y`
    // reads "--email" as the room id and silently files the peer under a channel called
    // "--email", where nothing can ever find it again.
    const positional = rest.filter((a, i) => !a.startsWith("--") && !rest[i - 1]?.startsWith("--"));
    const [alias, peerId, roomId] = positional;
    const email = flag(argv, "email");
    if (alias === undefined || peerId === undefined) {
      fail('usage: riddler peer add "<name>" <peer-id> [room-id] [--email <address>]');
    }
    // Refuse to repoint a name that already means somebody else. Allowing it loses the old
    // peer's entry and silently redirects every later `tell` and `ask` to the new machine.
    const taken = aliasTakenBy(alias, peerId);
    if (taken !== null) {
      fail(
        `"${alias}" already means ${taken}`,
        `pick another name, or drop that one first: riddler peer forget "${alias}"`,
      );
    }
    const saved = rememberPeer(alias, peerId, roomId, email);
    out(`"${saved.alias}" now means ${saved.peerId}.`);
    if (saved.email !== undefined) out(`  contact: ${saved.email}  ${dim("(kept on this machine only)")}`);
    return;
  }

  if (action === "forget") {
    const [alias] = rest;
    if (alias === undefined) fail("usage: riddler peer forget <name>");
    out(forgetPeer(alias) ? `Forgot "${alias}".` : `No peer called "${alias}".`);
    return;
  }

  fail("usage: riddler peer <list|add|forget> ...");
}

/**
 * `riddler list` — who you are connected with.
 *
 * 🔴 The question this answers had no command. `riddler peers <room-id>` needed a room id and
 * only worked while that one channel was attached; `riddler peer list` showed the names the
 * operator had typed in by hand, which was usually nothing, because naming a peer needs a peer
 * id that only ever appeared in scrollback. So "who am I connected with" was answerable only
 * by reading back through a terminal.
 *
 * Three groups, because they are three different facts and only the first is about right now:
 * who is connected at this moment, everyone this machine has ever seen, and the invites you
 * handed out that nobody has redeemed. The last one is the common case at the start — you sent
 * three colleagues a code and want to know which of them has got round to it.
 *
 * Names are local. Nothing in this view has been near the directory except the invite list.
 */
async function cmdList(): Promise<void> {
  const config = loadConfig();
  const rooms = Object.entries(config.rooms ?? {});
  const roomName = (id: string): string => config.rooms?.[id]?.name ?? id.slice(0, 8);

  /**
   * Probes are local, the invite listing is a network round trip, and they run together.
   *
   * 🔴 The invites are fetched BEFORE deciding whether there is anything to show. They used to
   * be fetched last, after an early return for "no peers and nobody named" — so the state
   * immediately after inviting your first colleague, when the only fact worth reporting is
   * that a code is out and unredeemed, printed "you are not connected with anybody yet" and
   * nothing else. That is the exact moment somebody runs this command.
   */
  const client =
    config.token === undefined ? null : new RiddlerClient(config.serverUrl, config.token);
  const [probes, invites] = await Promise.all([
    Promise.all(rooms.map(async ([id]) => await probeChannel(id))),
    client === null ? Promise.resolve(null) : client.listInvites().catch(() => "unreachable" as const),
  ]);
  noteSeenPeers(rooms, probes);

  const sent = inviteRecipients();
  const waiting =
    invites === null || invites === "unreachable"
      ? []
      : invites.filter((i) => i.live && i.redeemedAt === null);

  /** Peer id -> how it is connected right now, on whichever channel it is connected through. */
  const live = new Map<string, { mode: string; room: string; since: number | null; address: string | null }>();
  rooms.forEach(([id], index) => {
    const probe = probes[index];
    if (probe === undefined || !probe.live) return;
    for (const [peer, mode] of Object.entries(probe.peers)) {
      const d = probe.detail?.[peer];
      live.set(peer, { mode, room: roomName(id), since: d?.since ?? null, address: d?.address ?? null });
    }
  });

  const known = listPeers();
  out(bold(`riddler ${version()}`));

  if (known.length === 0 && live.size === 0 && waiting.length === 0) {
    out();
    out(dim("You are not connected with anybody yet, and nobody has been named."));
    out();
    out(`  ${cyan("riddler open --with \"andrew\"")}   share this folder and print a code to send them`);
    out(`  ${cyan("riddler join <code>")}            accept a code somebody sent you`);
    return;
  }

  if (live.size > 0) {
    out();
    for (const line of heading("CONNECTED NOW")) out(line);
    out(`  ${dim("● direct   ◐ relayed")}`);
    const rows = columns(
      [...live.entries()].map(([peer, l]) => [
        // Same glyph vocabulary as `status`, for the same reason: it survives a pipe.
        l.mode === "direct" ? green("●") : yellow("◐"),
        bold(peer),
        peerLabels()[peer] === undefined ? dim("(unnamed)") : cyan(peerLabels()[peer]!),
        l.mode === "direct" ? green(l.mode) : yellow(l.mode),
        l.room,
        l.address ?? "",
        l.since === null ? "" : dim(`up ${duration(l.since)}`),
      ]),
    );
    for (const row of rows) out(`  ${row}`);
  }

  // Everyone else: named, or seen before and gone. A peer that is connected right now is in
  // the group above and is not repeated here.
  const resting = known.filter((p) => !live.has(p.peerId));
  if (resting.length > 0) {
    out();
    for (const line of heading("NOT CONNECTED")) out(line);
    const rows = columns(
      resting.map((p) => [
        // Hollow: known to this machine, nothing connected right now.
        dim("○"),
        bold(p.peerId),
        isUnnamed(p)
          ? dim("(unnamed)")
          : cyan(p.email === undefined ? p.alias : `${p.alias} <${p.email}>`),
        p.rooms.length === 0 ? dim("(no channel)") : p.rooms.map(roomName).join(", "),
        p.lastSeen === undefined ? dim("never seen connected") : dim(`last seen ${duration(p.lastSeen)} ago`),
      ]),
    );
    for (const row of rows) out(`  ${row}`);

    // The fix is printed with the gap. An unnamed peer is the normal state right after
    // somebody joins, and the command to fix it needs a peer id nobody wants to retype.
    const unnamed = resting.filter(isUnnamed);
    if (unnamed.length > 0) {
      out();
      // A placeholder, not a plausible name: a concrete one reads better right up until it
      // collides with a name already in this list, and repointing a name is refused.
      out(`  ${dim("name one:")} ${cyan(`riddler peer add "<your-name-for-them>" ${unnamed[0]!.peerId} --email <their-email>`)}`);
    }
  }

  // Invites nobody has used. The directory half is optional: a listing of your own peers,
  // which is entirely local, must not fail because the network is down.
  if (invites === "unreachable") {
    out();
    out(`  ${red("could not reach the directory, so outstanding invites are unknown")}`);
    return;
  }
  if (waiting.length > 0) {
    out();
    for (const line of heading("SENT, NOT YET JOINED")) out(line);
    const rows = columns(
      waiting.map((i) => [
        cyan(i.code),
        sent[i.code] === undefined ? dim("(no note of who)") : `to ${sent[i.code]!.to}`,
        roomName(i.roomId),
      ]),
    );
    for (const row of rows) out(`  ${row}`);
  }
}

/**
 * Closes a channel held by `riddler run` on this machine.
 *
 * The counterpart to opening one conversationally: an operator who said "open a session
 * with my laptop" should be able to say "close it" without hunting for a terminal or a
 * process id.
 */
async function cmdClose(argv: string[]): Promise<void> {
  const roomId = requireRoomOrPeer(argv[0], "close");
  const lock = `${roomPaths(roomId).dir}/run.lock`;

  let pid: number | null = null;
  try {
    pid = (JSON.parse(readFileSync(lock, "utf8")) as { pid: number }).pid;
  } catch {
    fail(`no riddler channel is open for ${roomId} on this machine`);
  }

  if (pid === null) fail("could not read the channel lock");
  try {
    // SIGTERM so it shuts down the way Ctrl-C would: announce, flush, release the lock.
    process.kill(pid, "SIGTERM");
    out(`Closing channel ${roomId} (pid ${pid}).`);
    out("Your files stay exactly as they are; the peer is told you went offline.");
  } catch {
    fail(`the process holding that channel (pid ${pid}) is already gone`, "the lock will be reclaimed automatically");
  }
}

// ─── talking to the channel in plain language ────────────────────────────────

/**
 * Resolves "@andrew ... @mike-laptop ..." into who to contact and on which channel.
 *
 * Refuses rather than guessing when a handle is unknown or ambiguous: sending a work
 * instruction to the wrong machine is worse than asking which person was meant.
 */
function addressees(text: string, explicitRoom?: string) {
  const parsed = parseMentions(text);
  const { peers, unknown, ambiguous } = recipients(parsed);

  if (unknown.length > 0) {
    const known = listPeers();
    fail(
      `don't know who @${unknown.join(", @")} is`,
      known.length === 0 ? "no peers named yet" : `known: ${known.map((p) => "@" + p.alias).join(", ")}`,
    );
  }
  if (ambiguous.length > 0) {
    const first = ambiguous[0]!;
    fail(`@${first.spoken} matches ${first.ambiguous.map((p) => p.alias).join(", ")}`, "be more specific");
  }
  if (peers.length === 0) fail("nobody to send that to", "name a peer: riddler peer add <name> <peer-id>");

  const roomId = explicitRoom ?? roomFor(peers);
  if (roomId === null) fail("those peers are not in a channel yet");
  return { peers, roomId, body: parsed.body, broadcast: parsed.broadcast || parsed.mentions.length === 0 };
}

/**
 * Says something to the channel. Fire and forget; use `ask` when an answer is wanted.
 *
 *   riddler say "@all heads up, I just pushed the schema change"
 *   riddler say "@andrew the staging key is in 1password"
 */
async function cmdSay(argv: string[]): Promise<void> {
  const text = argv.filter((a) => !a.startsWith("--")).join(" ");
  if (text.length === 0) fail('usage: riddler say "@andrew ..." | "@all ..."');

  const { peers, roomId, body, broadcast } = addressees(text, flag(argv, "room"));
  out(broadcast ? `to everyone (${peers.length}):` : `to ${peers.map((p) => "@" + p.alias).join(", ")}:`);

  for (const peer of peers) {
    const response = await callControl(roomId, { kind: "send", to: peer.peerId, message: body }, 40_000).catch(
      onNoSession,
    );
    if (!response.ok) {
      out(`  @${peer.alias}: refused — ${response.error}`);
      continue;
    }
    if (response.kind !== "send") continue;
    out(
      response.status === "delivered"
        ? `  @${peer.alias}: delivered`
        : response.status === "refused"
          ? `  @${peer.alias}: refused — ${response.detail}`
          : `  @${peer.alias}: reached their terminal only (no agent session wired)`,
    );
  }
}

/**
 * Dispatches work to everyone mentioned and waits for all of them.
 *
 *   riddler ask "@andrew build the checkout and wire up stripe,
 *                @mike-laptop do the reservation page and a menu"
 *
 * Each recipient gets the WHOLE message, so they can see what the others were asked to do
 * and stay out of each other's way. Answers come back together.
 */
async function cmdAskMany(argv: string[]): Promise<void> {
  const text = argv.filter((a, i, all) => !a.startsWith("--") && all[i - 1] !== "--room" && all[i - 1] !== "--timeout").join(" ");
  if (text.length === 0) fail('usage: riddler ask "@andrew do x, @mike do y"');

  const { peers, roomId, body } = addressees(text, flag(argv, "room"));
  const timeoutMs = Number(flag(argv, "timeout") ?? 600_000);

  out(`asking ${peers.map((p) => "@" + p.alias).join(", ")}…`);
  out();

  // In parallel: the whole point is that two peers work at the same time.
  const results = await Promise.all(
    peers.map(async (peer) => {
      const response = await callControl(
        roomId,
        { kind: "ask", to: peer.peerId, prompt: body, timeoutMs },
        timeoutMs + 10_000,
      ).catch((error: unknown) => ({ ok: false as const, error: (error as Error).message }));
      return { peer, response };
    }),
  );

  for (const { peer, response } of results) {
    out(`─── @${peer.alias} ───`);
    if (!response.ok) out(`  failed: ${response.error}`);
    else if (response.kind !== "ask") out("  unexpected reply");
    else if (response.status !== "ok") out(`  did not complete (${response.status}): ${response.output}`);
    else out(response.output);
    out();
  }
}

// ─── directive form: what an agent actually calls ────────────────────────────

/**
 * The shape a spoken directive maps onto.
 *
 * "riddler, tell andrew I'm done and to pull and continue working"
 *   -> riddler tell andrew "I'm done - pull and continue working"
 *
 * 🔴 The room is inferred from the peer. An agent translating a sentence should not have to
 * produce a uuid the operator never said; requiring one is what made the earlier surface
 * unusable from a prompt.
 */
function peerAndRoom(spoken: string | undefined, verb: string): { peerId: string; alias: string; roomId: string } {
  if (spoken === undefined) fail(`usage: riddler ${verb} <peer> "<message>"`);

  const found = resolvePeer(spoken);
  if (found === null) {
    const known = listPeers();
    fail(
      `don't know a peer called "${spoken}"`,
      known.length === 0
        ? "name one first: riddler peer add <name> <peer-id>"
        : `known: ${known.map((p) => p.alias).join(", ")}`,
    );
  }
  if ("ambiguous" in found) {
    fail(`"${spoken}" matches ${found.ambiguous.map((p) => p.alias).join(", ")}`, "be more specific");
  }

  const config = loadConfig();
  const picked = roomForPeerHere(found.peer, config.rooms ?? {}, currentSession());
  if (picked === null) {
    fail(`${found.peer.alias} is not in a channel yet`, `open one: riddler open <dir> --with "${found.peer.alias}"`);
  }
  if ("ambiguous" in picked) {
    out(`${found.peer.alias} is in more than one channel:`);
    for (const id of picked.ambiguous) out(`  ${id}  ${config.rooms?.[id]?.name ?? ""}`);
    fail("this session is not bound to one of them", "name it: --room <room-id>");
  }
  return { peerId: found.peer.peerId, alias: found.peer.alias, roomId: picked.roomId };
}

/** "riddler, tell andrew ..." — a message, no answer expected. */
/**
 * `riddler send-file <peer> <path> [--note "..."]`
 *
 * 🔴 The attachment verb, and deliberately separate from `sync`. Before this the only way
 * to get a PDF to somebody was to move it into the channel's folder and sync, which put a
 * file they mailed you into your git history. An attachment lands in their inbox instead:
 * one file, one direction, no version control.
 */
/**
 * `riddler allow-work` / `riddler messages-only`
 *
 * 🔴 The consent step, moved to where consent actually happens. These two modes existed as
 * per-peer trust levels nobody was ever shown, defaulting to the permissive one — so
 * accepting an invite made you remote-controllable having never been asked, and the way
 * back was a command you had to know existed.
 */
function cmdMode(argv: string[], wanted?: ChannelMode): void {
  // Same resolver every other channel command uses: this folder, or a channel by name.
  const roomId = resolveChannel(argv[0], wanted === undefined ? "mode" : wanted);
  const config = loadConfig();
  const name = config.rooms?.[roomId]?.name ?? roomId;

  const current = channelMode(config, roomId);
  if (wanted === undefined || wanted === current) {
    out(describeChannelMode(current, name));
    return;
  }

  out(describeChannelMode(setChannelMode(roomId, wanted, config), name));
  out("");
  out("🔴 This applies to messages arriving from now on. A session already holding this");
  out("   channel keeps the mode it started with until it restarts.");
}

/** What the mode means, in the operator's words. Says what is enforced and stops there. */
function describeChannelMode(mode: ChannelMode, channel: string): string {
  if (mode === "allow-work") {
    return [
      `${channel}: ALLOW WORK`,
      "",
      "  peers' messages arrive in your agent's context, in full",
      "  peers can hand work to this session, and it runs here",
      "  what that work may do is bounded by the permissions you started this session",
      "  with, and by nothing else riddler adds",
      "",
      "  back to the default:  riddler messages-only",
    ].join("\n");
  }
  return [
    `${channel}: MESSAGES ONLY  (the default)`,
    "",
    "  a peer's message is shown to you; it is NOT handed to your agent unasked",
    "  work dispatched by a peer is refused outright, inside riddler itself",
    "  your agent may open a held message when you ask, or when a standing",
    "  instruction of yours covers it, and every open is written to the audit log",
    "",
    "  It is like email. You are told something arrived and you choose to open it.",
    "  This does NOT promise a peer's words can never reach your agent. It promises",
    "  nothing arrives unasked, no dispatched work runs, and opening leaves a trace.",
    "",
    "  let peers hand work to this session:  riddler allow-work",
  ].join("\n");
}

async function cmdSendFile(argv: string[]): Promise<void> {
  const target = argv[0];
  const path = argv[1];
  if (target === undefined || path === undefined) {
    fail('usage: riddler send-file <peer> <path> [--note "<message>"]');
  }
  const note = flag(argv, "note") ?? "";
  const t = peerAndRoom(target, "send-file");
  if (t.roomId.length === 0) fail(`${t.alias} is not in a channel`);

  const response = await callControl(
    t.roomId,
    { kind: "send-file", to: t.peerId, path: resolve(path), note },
    120_000,
  ).catch(onNoSession);
  if (!response.ok) fail(response.error);
  if (response.kind !== "send-file") fail("unexpected reply");

  out(`Sent ${response.filename} (${(response.bytes / 1024).toFixed(1)} KB) to ${t.alias}.`);
  out(`  It lands in their riddler inbox, not in the shared folder.`);
}

async function cmdTell(argv: string[]): Promise<void> {
  const target = argv[0];
  const everyone = target !== undefined && ["all", "everyone", "everybody", "channel"].includes(target.toLowerCase());
  const message = argv.slice(1).filter((a, i, all) => !a.startsWith("--") && all[i - 1] !== "--room").join(" ");
  if (message.length === 0) fail('usage: riddler tell <peer|all> "<message>"');

  const targets = everyone
    ? listPeers().map((p) => ({ peerId: p.peerId, alias: p.alias, roomId: p.rooms[0] ?? "" }))
    : [peerAndRoom(target, "tell")];
  if (targets.length === 0) fail("no peers named yet");

  for (const t of targets) {
    if (t.roomId.length === 0) {
      out(`  ${t.alias}: not in a channel`);
      continue;
    }
    const response = await callControl(t.roomId, { kind: "send", to: t.peerId, message }, 40_000).catch(onNoSession);
    if (!response.ok) { out(`  ${t.alias}: ${response.error}`); continue; }
    if (response.kind !== "send") continue;
    out(
      response.status === "delivered"
        ? `Told ${t.alias}.`
        : response.status === "refused"
          ? `${t.alias} refused it: ${response.detail}`
          : `${t.alias} got it, but only in their terminal - no agent session wired there.`,
    );
  }
}

/** "riddler, ask andrew to ..." — dispatch work and wait for the answer. */
async function cmdAskPeer(argv: string[]): Promise<void> {
  const { peerId, alias, roomId } = peerAndRoom(argv[0], "ask");
  const prompt = argv.slice(1).filter((a, i, all) => !a.startsWith("--") && all[i - 1] !== "--timeout" && all[i - 1] !== "--room").join(" ");
  if (prompt.length === 0) fail('usage: riddler ask <peer> "<what you want done>"');

  const timeoutMs = Number(flag(argv, "timeout") ?? 600_000);

  /**
   * 🔴 Check presence BEFORE dispatching.
   *
   * An `ask` to a peer who is not connected used to sit in total silence for the full ten
   * minutes: no message, no progress, nothing. The job was queuing correctly in the mailbox
   * the whole time, so the machinery worked and only the reporting failed — which is the
   * worst case, because the operator cannot tell "working" from "queued" from "broken".
   */
  const presence = await callControl(roomId, { kind: "status" }, 15_000).catch(() => null);
  const online =
    presence !== null && presence.ok && presence.kind === "status"
      ? Object.keys(presence.peers ?? {}).includes(peerId)
      : true; // status unavailable: assume online rather than refuse to try

  if (!online) {
    out(`${alias} is not connected right now, so there is nobody to answer yet.`);
    // Dispatch anyway: it lands in their mailbox and runs when they next connect. A short
    // wait, because there is nothing to wait for.
    await callControl(roomId, { kind: "ask", to: peerId, prompt, timeoutMs: 8_000 }, 25_000)
      .catch(() => undefined);
    out(`Queued for ${alias}. It runs when they come online, and the answer arrives here.`);
    return;
  }

  out(`asking ${alias}...`);
  const response = await callControl(roomId, { kind: "ask", to: peerId, prompt, timeoutMs }, timeoutMs + 10_000)
    .catch(onNoSession);

  if (!response.ok) fail(response.error);
  if (response.kind !== "ask") fail("unexpected reply");
  if (response.status !== "ok") fail(`${alias} did not complete it (${response.status})`, response.output);
  out();
  out(response.output);
}
