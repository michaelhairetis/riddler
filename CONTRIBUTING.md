# Contributing to Riddler

Thank you for wanting to work on this. A few things worth knowing before you start.

## The CLA

Every contribution needs a signed [Contributor Licence Agreement](CLA.md). It is short. It says
you wrote the thing, you have the right to give it, and you grant Mike Hairetis a licence to use
it, including the right to release it under different terms later.

You keep your copyright. You are not signing it away.

The reason it exists: Riddler is Apache-2.0 today, and keeping one party able to relicense the
whole codebase is what keeps that decision reversible if it ever needs to be. Without a CLA,
relicensing means finding every contributor who ever landed a patch and asking permission.

Sign by adding a `Signed-off-by:` line to each commit (`git commit -s`) **and** by opening one
pull request against `CONTRIBUTORS.md` adding your name, once, with the sentence stated in
[CLA.md](CLA.md).

## Before you write code

**Open an issue first for anything that is not a bug fix.** Riddler has a lot of decisions
behind it that are not obvious from the code, and several things that look like missing features
were removed on purpose. A patch that reinstates one of them will be declined no matter how
good it is, and that is a waste of your evening.

Things that were deliberately removed and are not coming back: a server-side mailbox for offline
peers, a Docker jail around the peer process, and an approval step on invite redemption. Each one
has a long comment in the code explaining why.

## House style

The code is heavily commented, and the comments explain **why**, not what. If you are about to
write `// increment the counter`, don't. If you know something the next person will get wrong,
write that down instead. A `🔴` marks a comment that records a trap somebody already fell into.

- **Tests assert behaviour, with the reasoning in the test name or a comment above it.** Several
  tests exist specifically to stop a future "simplification" — for example `status.test.ts`
  asserts that `"0.1.10" < "0.1.9"` is true as strings, right next to the numeric comparison that
  works, so the trap reads as its own argument.
- **No new dependencies without a reason in the PR.** This is a security product. Every package
  is a supply-chain surface, and `style.ts` exists because eleven ANSI escape sequences were not
  worth a dependency.
- **Typecheck and test before pushing:** `npx tsc --build && npx vitest run`.

## What would actually help

- **Integrations for other agents.** Only Claude Code is built. The MCP server is generic, so
  most of the work is registration and guidance, not protocol.
- **A one-command self-hosting path** for the directory and signalling server.
- **OS-native sandboxing** for untrusted peers: `bwrap` on Linux, `sandbox-exec` on macOS. The
  Docker version was removed because npm cannot ship a container runtime; these need nothing
  installed, which is the entire point.
- **Review of the crypto.** The MLS usage in `packages/crypto` and the claim that no plaintext
  leaves the machine are exactly the things an outside pair of eyes is worth most on.

## What will be declined

- Windows-specific workarounds. Linux and macOS are the targets. Existing Windows code stays
  because it works, but no new branches to accommodate it.
- Anything that makes the server store user content.
- Telemetry, analytics, or a phone-home of any kind.
