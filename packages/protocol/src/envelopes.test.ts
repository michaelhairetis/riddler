import { describe, expect, it } from "vitest";

import {
  type Envelope,
  LIMITS,
  PROTOCOL_VERSION,
  ProtocolError,
  decodeEnvelope,
  encodeEnvelope,
  isEnvelopeType,
  parseEnvelope,
} from "./envelopes.js";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const UUID_A = "11111111-1111-4111-8111-111111111111";
const UUID_B = "22222222-2222-4222-8222-222222222222";

function envelopeBase(seq = 0) {
  return {
    v: PROTOCOL_VERSION,
    id: UUID_A,
    room: "room-1",
    from: "mike-1",
    seq,
    ts: "2026-10-18T12:00:00.000Z",
  } as const;
}

/** One valid instance of every variant, so the round-trip test stays exhaustive. */
const SAMPLES: Record<Envelope["type"], Envelope> = {
  "file-sync": {
    ...envelopeBase(),
    type: "file-sync",
    base: null,
    head: SHA_A,
    files: [{ path: "src/contact.tsx", status: "add", bytes: 120, sha: SHA_B }],
    bundle: "AAAA",
  },
  conflict: {
    ...envelopeBase(),
    type: "conflict",
    base: SHA_A,
    ours: SHA_A,
    theirs: SHA_B,
    paths: ["src/contact.tsx"],
    reason: "diverged",
  },
  "context-bundle": {
    ...envelopeBase(),
    type: "context-bundle",
    note: "finished the contact form",
    context: "# where we are\n...",
    sourceSession: "riddler",
    replyTo: null,
  },
  receipt: {
    ...envelopeBase(),
    type: "receipt",
    ofId: UUID_B,
    status: "delivered",
    detail: "",
  },
  job: {
    ...envelopeBase(),
    type: "job",
    jobId: UUID_B,
    parent: null,
    to: "andrew",
    prompt: "extend the site with a reservation form",
    hops: 0,
    hopLimit: 3,
    budget: { turns: 40 },
    deadline: null,
    claimedTrust: "approve",
  },
  "job-result": {
    ...envelopeBase(),
    type: "job-result",
    jobId: UUID_B,
    status: "ok",
    output: "added reservation form",
    head: SHA_B,
    spent: { turns: 12 },
  },
  presence: { ...envelopeBase(), type: "presence", state: "online" },
  "member-change": {
    ...envelopeBase(),
    type: "member-change",
    action: "add",
    member: "andrew",
    epoch: 2,
  },
};

describe("round trip", () => {
  for (const [type, sample] of Object.entries(SAMPLES)) {
    it(`preserves a ${type} envelope`, () => {
      expect(decodeEnvelope(encodeEnvelope(sample))).toEqual(sample);
    });
  }

  it("covers every variant in the union", () => {
    // Guards against adding an envelope type and forgetting to test it.
    expect(Object.keys(SAMPLES).sort()).toEqual(
      [
        "conflict",
        "context-bundle",
        "file-sync",
        "job",
        "job-result",
        "member-change",
        "presence",
        "receipt",
      ].sort(),
    );
  });

  it("narrows by type", () => {
    const envelope = SAMPLES.job;
    if (!isEnvelopeType(envelope, "job")) throw new Error("expected a job");
    expect(envelope.hopLimit).toBe(3);
  });
});

describe("threading and receipts", () => {
  it("defaults replyTo to null, so an unthreaded note stays valid", () => {
    const { replyTo, ...withoutReplyTo } = SAMPLES["context-bundle"] as Record<string, unknown>;
    void replyTo;
    const parsed = parseEnvelope(withoutReplyTo);
    if (parsed.type !== "context-bundle") throw new Error("expected a context-bundle");
    expect(parsed.replyTo).toBeNull();
  });

  it("carries the id of the message being answered", () => {
    const parsed = parseEnvelope({ ...SAMPLES["context-bundle"], replyTo: UUID_B });
    if (parsed.type !== "context-bundle") throw new Error("expected a context-bundle");
    expect(parsed.replyTo).toBe(UUID_B);
  });

  it("distinguishes delivered from shown-locally, which is the whole point", () => {
    for (const status of ["delivered", "shown-locally", "refused"]) {
      expect(() => parseEnvelope({ ...SAMPLES.receipt, status })).not.toThrow();
    }
    expect(() => parseEnvelope({ ...SAMPLES.receipt, status: "probably" })).toThrow(ProtocolError);
  });

  it("rejects a receipt that does not say what it acknowledges", () => {
    const { ofId, ...withoutOfId } = SAMPLES.receipt as Record<string, unknown>;
    void ofId;
    expect(() => parseEnvelope(withoutOfId)).toThrow(ProtocolError);
  });
});

describe("rejection", () => {
  it("rejects an unknown type", () => {
    expect(() => parseEnvelope({ ...envelopeBase(), type: "nope" })).toThrow(ProtocolError);
  });

  it("rejects a version mismatch", () => {
    expect(() => parseEnvelope({ ...SAMPLES.presence, v: 99 })).toThrow(ProtocolError);
  });

  it("rejects malformed JSON", () => {
    expect(() => decodeEnvelope("{oh no")).toThrow(ProtocolError);
  });

  it("rejects a non-sha git ref", () => {
    expect(() => parseEnvelope({ ...SAMPLES["file-sync"], head: "HEAD" })).toThrow(ProtocolError);
  });

  it("rejects a negative sequence number", () => {
    expect(() => parseEnvelope({ ...SAMPLES.presence, seq: -1 })).toThrow(ProtocolError);
  });

  it("rejects an unparseable timestamp", () => {
    expect(() => parseEnvelope({ ...SAMPLES.presence, ts: "yesterday" })).toThrow(ProtocolError);
  });

  it("validates on encode, so a malformed envelope fails locally", () => {
    const broken = { ...SAMPLES.presence, state: "maybe" } as unknown as Envelope;
    expect(() => encodeEnvelope(broken)).toThrow(ProtocolError);
  });
});

describe("workspace paths stay inside the canvas root", () => {
  const reject = (path: string) =>
    expect(() =>
      parseEnvelope({
        ...SAMPLES["file-sync"],
        files: [{ path, status: "add", bytes: 1, sha: SHA_B }],
      }),
    ).toThrow(ProtocolError);

  it("rejects absolute paths", () => reject("/etc/passwd"));
  it("rejects upward traversal", () => reject("../../.ssh/id_rsa"));
  it("rejects traversal in the middle", () => reject("src/../../secrets"));
  it("rejects backslashes", () => reject("src\\windows\\path"));
  it("rejects null bytes", () => reject("src/evil\0.ts"));

  it("accepts an ordinary nested path", () => {
    expect(() =>
      parseEnvelope({
        ...SAMPLES["file-sync"],
        files: [{ path: "src/components/form.tsx", status: "modify", bytes: 9, sha: SHA_B }],
      }),
    ).not.toThrow();
  });

  it("accepts a dotfile that is not traversal", () => {
    expect(() =>
      parseEnvelope({
        ...SAMPLES["file-sync"],
        files: [{ path: ".riddlerignore", status: "add", bytes: 9, sha: SHA_B }],
      }),
    ).not.toThrow();
  });
});

describe("limits", () => {
  it("rejects an oversized context bundle", () => {
    const context = "x".repeat(LIMITS.contextChars + 1);
    expect(() => parseEnvelope({ ...SAMPLES["context-bundle"], context })).toThrow(ProtocolError);
  });

  it("rejects an oversized bundle", () => {
    const bundle = "x".repeat(LIMITS.bundleBytes + 1);
    expect(() => parseEnvelope({ ...SAMPLES["file-sync"], bundle })).toThrow(ProtocolError);
  });

  it("rejects a hop limit of zero, which would make a job undeliverable", () => {
    expect(() => parseEnvelope({ ...SAMPLES.job, hopLimit: 0 })).toThrow(ProtocolError);
  });

  it("rejects a negative budget", () => {
    expect(() =>
      parseEnvelope({ ...SAMPLES.job, budget: { turns: -1 } }),
    ).toThrow(ProtocolError);
  });
});
