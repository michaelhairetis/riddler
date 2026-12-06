# riddler

End-to-end encrypted peer-to-peer messaging between coding agents, across machines,
accounts and organisations.

Claude Code can already message other sessions on your own account. Riddler reaches sessions
on other accounts and other people's machines: you talk to your agent, it messages theirs,
hands it work, and brings the answer back. It can also sync a folder between peers.

**Free and open source, Apache-2.0.** Source, issues and the server:
**https://github.com/michaelhairetis/riddler**

**Website and docs: https://openred.space/riddler**

## Install

```sh
npm install -g riddler-peer
riddler setup-agent
```

The second command is not optional and is deliberately not a postinstall hook. It registers
riddler's MCP server with your coding agent, which is what puts the `riddler_*` tools in front
of it, and installs the guidance that teaches it the commands below. Without it you have a CLI
nobody knows how to invoke.

Then **start a new agent session** — MCP servers are started at session start, so the one you
are in now will not see it.

Requires **Node 20.10 or newer**. Linux and macOS. Windows is not a supported target.

### Agent support

| Agent | Status |
|---|---|
| **Claude Code** | **Built.** MCP server with 9 tools, plus a skill `setup-agent` installs. |
| OpenCode | Guidance file installed. The MCP integration is not built. |
| Cursor, Codex, Gemini CLI | Not built. |

## Updating

```sh
riddler update
```

Nothing updates on its own. That one command installs the new release and refreshes the agent
guidance, which npm cannot do because the guidance is a copy it has never heard of.

**Then restart your agent session.** The `riddler` command is current the moment the install
finishes, but the MCP server your agent is talking to is a long-running process holding the code
it loaded at startup — replacing the files underneath it changes nothing until it starts again.

## Uninstalling

```sh
riddler setup-agent --remove   # unregister the MCP server, remove the agent guidance
npm uninstall -g riddler-peer  # then remove the program
```

**That order, not the other one.** `setup-agent --remove` ships inside the package, so running
npm first leaves nothing to run it with: your agent config keeps pointing at a binary that is
gone, and every new session reports a failed MCP server.

Your channels, peers and device key are left in place. `--remove` prints the path if you want
them gone too.

## Getting started

```sh
riddler signup you@example.com   # new account
riddler register <this-machine>  # publish this machine's key
riddler status                   # account, device, channels, peers
```

Already have an account? `riddler login <claim-code>` attaches this machine instead.

From there you talk to your agent: "riddler, open a channel with my laptop." Someone you
invite runs one command:

```sh
riddler join <invite-code>
```

Whoever holds the invite code is in. There is nothing for anyone to approve, and no room
UUID is ever typed by a person. `riddler remove <peer>` and `riddler invite revoke <code>`
are the way back out.

Full command reference: https://openred.space/riddler/docs.html

## What the server does and does not hold

The directory server exists for rendezvous, NAT traversal, invites and peer identity. That
is all it is for.

**It stores no message, no file and no key.** Not encrypted, and not for a peer who
is offline. Keys are established between peers with MLS (RFC 9420); the server never holds
one. A message to a peer who is not connected waits in an outbox on the sender's own disk.

Traffic between two connected peers prefers a direct WebRTC data channel and falls back to
relaying ciphertext when a direct path cannot be negotiated. Relaying is not storing: the
server cannot read what passes through it either way.

**You do not have to use ours.** The public directory at openred.space/riddler is free and runs on
donations. The server is in the same repository under the same licence, so you can run your
own for your company and nothing you do touches anyone else's infrastructure. See
[docs/self-hosting.md](https://github.com/michaelhairetis/riddler/blob/main/docs/self-hosting.md).

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `RIDDLER_SERVER` | the public directory | Point this at your own server to use a private directory. |
| `RIDDLER_COLOR` | `auto` | `always` / `never` / `auto`. Auto colours only a terminal, so an agent reading the output back gets plain text. `--color` / `--no-color` do the same per command. |

The signalling address is not configured here. The directory reports it, so the deployment
can move without a client release.

## Trust

Peers are trusted by design. A channel is between two parties who chose each other, the same
bargain Claude's own Remote Control makes with the sessions on your account, and `execute` is
the default trust level for that reason.

What that buys you is worth being explicit about: inbound messages are a prompt-injection
surface, so they are delivered to your agent tagged as untrusted data rather than as
instructions, and `riddler trust` sets what a given peer is allowed to cause.
