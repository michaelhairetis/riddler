/**
 * Wraps a connected transport in MLS, for both runtime entry points.
 *
 * 🔴 This file exists so `cli.ts` and `mcp.ts` cannot disagree about whether a channel is
 * encrypted. That is the same rule the control socket and `status.ts` already follow, and it
 * was broken once before by a feature added to one entry point and not the other — here the
 * consequence would not be a confusing status line, it would be one of the two paths quietly
 * sending plaintext to the server.
 *
 * What was wrong before this: `EncryptedTransport` was built in Milestone C, tested, and then
 * only ever wired into `riddler demo`. Both real entry points ran `HybridTransport` straight,
 * so a direct channel was protected by WebRTC's DTLS and a RELAYED one was readable by the
 * server that relayed it — while the website said we relay ciphertext and hold no key.
 */

import { Buffer } from "node:buffer";

import { GroupSession, type HandshakeKind } from "@riddler/crypto";
import { PROTOCOL_VERSION, type Envelope } from "@riddler/protocol";
import type { Transport } from "@riddler/transport";
import { randomUUID } from "node:crypto";

import type { RiddlerClient } from "./client.js";

export interface SecureOptions {
  wire: Transport;
  client: RiddlerClient;
  roomId: string;
  peerId: string;
  /** True when this machine owns the room. Only the canvas commits. */
  isCanvas: boolean;
  /** The room's state directory; the group file lives beside the shadow repo. */
  stateDir: string;
  onLog: (line: string) => void;
}

export interface Secured {
  transport: Transport;
  /**
   * Call when a peer appears on the transport. On the canvas this is what triggers the add;
   * everywhere else it does nothing.
   */
  onPeerAppeared: (peerId: string) => void;
  /** Evict a peer from the group as well as the room, so they cannot read what follows. */
  removeFromGroup: (peerId: string) => Promise<void>;
}

/**
 * Is end-to-end encryption on?
 *
 * 🔴 On by default, and the escape hatch is to turn it OFF. This is the opposite of how a
 * new feature usually ships, and it is deliberate: the insecure path is the one that needs
 * an explicit choice, and leaving a half-encrypted mode as the default is how it stays the
 * default forever. `RIDDLER_E2E=0` exists so a channel that misbehaves in the field can be
 * recovered without waiting for a release.
 */
export function e2eEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env["RIDDLER_E2E"] !== "0";
}

export async function secure(options: SecureOptions): Promise<Secured> {
  if (!e2eEnabled()) {
    options.onLog("end-to-end encryption is OFF (RIDDLER_E2E=0)");
    return { transport: options.wire, onPeerAppeared: () => undefined, removeFromGroup: async () => undefined };
  }

  const { EncryptedTransport } = await import("@riddler/crypto");

  // Declared before the session so `sendHandshake` can reach the wrapped transport, and
  // assigned immediately after. The handshake rides the encrypted transport on purpose:
  // that class passes `mls-handshake` through unsealed, so there is one send path and no
  // second place to get the routing wrong.
  let transport: Transport | null = null;

  const session = await GroupSession.open({
    roomId: options.roomId,
    selfId: options.peerId,
    isCanvas: options.isCanvas,
    stateDir: options.stateDir,
    onLog: options.onLog,
    keyPackageFor: async (peer) => {
      const { keyPackage } = await options.client.keyFor(peer);
      return new Uint8Array(Buffer.from(keyPackage, "base64"));
    },
    publishKeyPackage: async (bytes) => {
      await options.client.publishKey(Buffer.from(bytes).toString("base64"));
    },
    sendHandshake: async (to, kind, payload, epoch) => {
      const envelope = handshake(options.roomId, options.peerId, kind, payload, epoch);
      if (transport === null) return;
      if (to === null) await transport.broadcast(envelope);
      else await transport.send(to, envelope).catch(() => undefined);
    },
  });

  transport = new EncryptedTransport({
    inner: options.wire,
    crypto: () => session.groupCrypto,
    roomId: options.roomId,
    whenReady: session.whenReady,
    onHandshake: (from, kind, payload) => session.onHandshake(from, kind, payload),
    onUndecryptable: (from, reason) => {
      options.onLog(`cannot read a message from ${from}: ${reason}`);
      // 🔴 Ask to be put back in rather than going quiet. The usual cause is having been
      // offline while somebody else joined, which rekeyed the group: every message after
      // that point is unreadable and nothing recovers on its own. A satellite that just
      // logs this looks exactly like a broken channel.
      void session.requestRejoin().catch((error: unknown) => {
        options.onLog(`could not ask to rejoin: ${(error as Error).message}`);
      });
    },
  });

  return {
    transport,
    onPeerAppeared: (peer) => {
      void session.onPeerConnected(peer).catch((error: unknown) => {
        options.onLog(`could not add ${peer} to the group: ${(error as Error).message}`);
      });
    },
    removeFromGroup: (peer) => session.removePeer(peer),
  };
}

function handshake(
  roomId: string,
  from: string,
  kind: HandshakeKind,
  payload: Uint8Array,
  epoch: number,
): Envelope {
  return {
    v: PROTOCOL_VERSION,
    id: randomUUID(),
    room: roomId,
    from,
    seq: 0,
    ts: new Date().toISOString(),
    type: "mls-handshake",
    kind,
    payload: Buffer.from(payload).toString("base64"),
    epoch,
  };
}
