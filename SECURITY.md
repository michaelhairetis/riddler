# Security

## Reporting a vulnerability

**Do not open a public issue.** Use GitHub's private vulnerability reporting on this repository
(Security → Report a vulnerability), which goes straight to the maintainer and nowhere else.

Please include what you did, what happened, and what you expected. A proof of concept helps
enormously. You will get an acknowledgement; if the issue is real you will be credited in the
release notes unless you would rather not be.

## What the threat model actually is

Riddler is explicit about one assumption, and it is unusual enough to state up front:

**Two peers connected over riddler trust each other.** That is the premise of the product. A
peer you have admitted can ask your agent to do work, and at the default trust level it will.
This is the same bargain Claude's own Remote Control makes with the sessions on your account.
The controls are `riddler trust <peer> <level>`, `riddler remove <peer>` and
`riddler invite revoke <code>`, and removal without revocation is theatre, which is why `remove`
offers the revoke command unprompted.

So: a malicious peer is **out of scope**. A malicious *server*, a malicious *network*, and a
bug that lets a third party in are all firmly **in scope**.

### In scope, and the things most worth your time

- **Anything that puts plaintext on the server.** The claim is that the directory and signalling
  server store no user content at all. If you can make them store any, that is the most
  valuable bug in the project.
- **Anything that leaks key material**, or that weakens the MLS group in `packages/crypto`.
- **Admission.** Redeeming a live invite admits a device outright; there is no approval step.
  If you can join a channel without holding a valid invite, that is a vulnerability.
- **Invite codes as bearer credentials.** They are 40 bits of Crockford base32 over an HTTP
  round trip per guess. If you can do better than that, tell us.
- **Prompt injection through inbound messages.** Messages from a peer are delivered to an agent
  tagged as untrusted data and must never be executed as instructions. A way to make an inbound
  message escape that tagging is in scope and serious.
- **The shadow repo escaping its directory**, or riddler writing anywhere in the operator's own
  repository. The sync engine uses an out-of-tree git dir precisely so `git status` in your
  project never changes.

### Out of scope

- A peer you admitted behaving badly. Remove them.
- Denial of service against the public directory at `openred.space/riddler`. It is a donation-funded box;
  please do not.
- Anything requiring an attacker to already have local access to the machine, or to the
  operator's `~/.local/state/riddler` directory, which holds device keys by design.
- Windows. It is not a supported target.

## Supported versions

Only the latest published version of `riddler-peer`. The project moves fast and nothing older
is patched.
