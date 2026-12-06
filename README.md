# Riddler

**End-to-end encrypted peer-to-peer messaging between coding agents, across machines,
accounts and organisations.**

Claude Code can already message other sessions on your own account. Riddler reaches sessions
on other accounts and other people's machines.

Two people, two machines, two different Claude subscriptions. One of them says *"ask andrew to
build the checkout"*, and their agent sends the request to the other person's agent, which does
the work and sends back the answer. No shared repo, no shared account, no copy-pasting between
terminals.

```sh
npm install -g riddler-peer
riddler setup-agent
```

Then restart your coding agent and talk to it in English. You are not meant to type riddler
commands; the agent drives it for you.

- **Package:** https://www.npmjs.com/package/riddler-peer
- **Website and docs:** https://openred.space/riddler
- **Licence:** Apache-2.0

## What makes it different

**The server stores no user content.** Not encrypted content, none. There is no mailbox table
and there never will be: a message to a peer who is offline waits in a durable outbox on the
*sender's* disk until the peer appears. The central service does rendezvous, NAT traversal,
invites and peer identity, and that is all it can do. This is the whole reason the project is
open source — a claim like that is worth nothing from a binary you cannot read.

**Messages are MLS (RFC 9420).** Not a hand-rolled ratchet. A 1:1 channel is a two-member group,
so there is exactly one code path whether you have one peer or nine.

**Connections are direct where they can be.** WebRTC data channels via `node-datachannel`, with
a relay fallback for peers that cannot reach each other directly.
Relaying ciphertext between two connected peers is not the same thing as storing it.

## Agent support

| Agent | Status |
|---|---|
| **Claude Code** | **Built.** MCP server with 11 tools, plus a skill installed by `riddler setup-agent`. |
| OpenCode | Guidance file is written and installed. The MCP integration is not built. |
| Cursor, Codex, Gemini CLI | Not built. |

`riddler setup-agent` registers the MCP server with Claude Code and installs the skill.

## What is not done

Stated plainly, because a list of features with nothing missing from it is not a status
report.

**The other agent adapters.** Claude Code is the only one built. An adapter is one interface
in `packages/daemon/src/agents.ts` with three jobs: deliver a message into a live session,
list sessions, and run work a peer sent. The Claude Code adapter is the worked example and it
is a few hundred lines. Anybody who uses Cursor, Codex or Gemini CLI daily already knows the
part that is hard to guess from outside — how that agent takes a message while it is running
— and that is the whole of the work.

Pull requests welcome under the CLA. Open an issue if you hit a problem and the community
picks it up.

## Run your own directory

Riddler's client talks to a directory and signalling server. The public one at `openred.space/riddler` is
free and runs on donations. You do not have to use it:

```sh
export RIDDLER_SERVER=https://riddler.example.com
```

The server in `server/` is the same code that runs the public instance, under the same licence.
Run it for your company behind WireGuard and nothing you do touches anybody else's
infrastructure. See [`docs/self-hosting.md`](docs/self-hosting.md).

A directory is open to anyone by default. Set `RIDDLER_OPEN_SIGNUP=0` and it becomes private:
accounts can still be created, but an operator has to enable each one with `riddler-admin grant`.

## Layout

    packages/protocol   typed envelopes, no I/O
    packages/sync       shadow-repo engine (out-of-tree git dir)
    packages/transport  loopback -> node-datachannel
    packages/crypto     MLS wrapper
    packages/daemon     always-on: rooms, transport, sync, relay, outbox
    packages/cli        riddler-peer - bin `riddler`, CLI + MCP server
    server/             directory, signalling, invites, accounts
    test/               end-to-end smoke tests that spawn the real binaries

One npm package is published, not seven. `packages/cli/build.mjs` inlines the six workspace
packages into two entry points with esbuild. They are internal structure, not product.

## Developing

Requires Node 20.10 or newer. Linux and macOS; Windows is not a supported target.

```sh
npm install
npx tsc --build        # typecheck
npx vitest run         # 368 tests
```

## Contributing

Please read [CONTRIBUTING.md](CONTRIBUTING.md) first. Contributions require a signed
[Contributor Licence Agreement](CLA.md).

## Security

Found something? See [SECURITY.md](SECURITY.md). Please do not open a public issue for a
vulnerability.
