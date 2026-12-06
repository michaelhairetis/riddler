/**
 * Attachments, and specifically the part where a peer chooses a filename that becomes a path
 * on your disk.
 */

import { createHash } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { rmSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";

import { AttachmentError, readAttachment, safeName, saveAttachment } from "./attachments.js";

const temps: string[] = [];
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

async function workspace() {
  const dir = await mkdtemp(join(tmpdir(), "riddler-attach-"));
  temps.push(dir);
  return dir;
}

describe("reading a file to attach", () => {
  it("carries the bytes, the name and a checksum", async () => {
    const dir = await workspace();
    const path = join(dir, "quarterly.pdf");
    await writeFile(path, "%PDF-1.4 not really a pdf");

    const attachment = await readAttachment(path);

    expect(attachment.filename).toBe("quarterly.pdf");
    expect(attachment.mediaType).toBe("application/pdf");
    expect(attachment.bytes).toBe(25);
    expect(attachment.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(Buffer.from(attachment.content, "base64").toString()).toBe("%PDF-1.4 not really a pdf");
  });

  it("🔴 survives bytes that are not text", async () => {
    // The whole point of an attachment over a message. base64 in, base64 out, nothing
    // interpreted as a string on the way.
    const dir = await workspace();
    const path = join(dir, "logo.png");
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe]);
    await writeFile(path, bytes);

    const attachment = await readAttachment(path);
    expect(Buffer.from(attachment.content, "base64").equals(bytes)).toBe(true);
  });

  it("points at sync rather than failing blankly when the file is too big", async () => {
    const dir = await workspace();
    const path = join(dir, "huge.bin");
    // Sparse, so the test costs no disk: 40 MB apparent, past the 32 MB cap.
    const handle = await (await import("node:fs/promises")).open(path, "w");
    await handle.truncate(40 * 1024 * 1024);
    await handle.close();

    await expect(readAttachment(path)).rejects.toThrow(/riddler sync/);
  });

  it("refuses a directory with a useful sentence", async () => {
    const dir = await workspace();
    await expect(readAttachment(dir)).rejects.toThrow(AttachmentError);
    await expect(readAttachment(dir)).rejects.toThrow(/directory/);
  });

  it("says which file is missing", async () => {
    await expect(readAttachment("/nowhere/at/all.txt")).rejects.toThrow(/no such file/);
  });
});

describe("saving what a peer sent", () => {
  const attachment = (filename: string, body: string) => ({
    filename,
    content: Buffer.from(body).toString("base64"),
    sha256: createHash("sha256").update(Buffer.from(body)).digest("hex"),
  });

  it("writes it under the sender's name and reports the path", async () => {
    const inbox = join(await workspace(), "inbox");
    const saved = await saveAttachment(inbox, "rick", attachment("report.pdf", "hello"));

    expect(saved.path).toBe(join(inbox, "rick", "report.pdf"));
    expect(saved.intact).toBe(true);
    expect(await readFile(saved.path, "utf8")).toBe("hello");
  });

  it("never overwrites an earlier file of the same name", async () => {
    const inbox = join(await workspace(), "inbox");
    const first = await saveAttachment(inbox, "rick", attachment("report.pdf", "version one"));
    const second = await saveAttachment(inbox, "rick", attachment("report.pdf", "version two"));

    expect(basename(second.path)).toBe("report (2).pdf");
    expect(await readFile(first.path, "utf8")).toBe("version one");
    expect(await readFile(second.path, "utf8")).toBe("version two");
  });

  it("reports a checksum mismatch rather than hiding it, and still keeps the file", async () => {
    const inbox = join(await workspace(), "inbox");
    const bad = { ...attachment("report.pdf", "hello"), sha256: "0".repeat(64) };

    const saved = await saveAttachment(inbox, "rick", bad);

    expect(saved.intact).toBe(false);
    expect(await readFile(saved.path, "utf8")).toBe("hello");
  });

  /**
   * 🔴 The oldest bug in file transfer: the sender picks the filename, and the receiver
   * writes it to disk. The schema rejects separators and traversal before this is reached,
   * but a second layer costs nothing and this is where the write actually happens.
   */
  it("🔴 cannot be made to write outside the inbox", async () => {
    const root = await workspace();
    const inbox = join(root, "inbox");

    for (const nasty of [
      "../../../etc/passwd",
      "..\\..\\windows\\system32\\drivers\\etc\\hosts",
      "/etc/passwd",
      "....//....//escape.txt",
      ".ssh/authorized_keys",
    ]) {
      const saved = await saveAttachment(inbox, "attacker", attachment(nasty, "owned"));
      expect(saved.path.startsWith(join(inbox, "attacker"))).toBe(true);
      expect(dirname(saved.path)).toBe(join(inbox, "attacker"));
    }
  });

  it("🔴 cannot be made to escape through the SENDER's name either", async () => {
    // `from` is a peer id, which is directory-unique but still not ours to trust as a path.
    const root = await workspace();
    const inbox = join(root, "inbox");

    const saved = await saveAttachment(inbox, "../../escape", attachment("note.txt", "hi"));
    expect(saved.path.startsWith(inbox)).toBe(true);
  });
});

describe("safeName", () => {
  it("reduces anything to one harmless component", () => {
    expect(safeName("../../etc/passwd")).toBe("passwd");
    expect(safeName("/absolute/path.txt")).toBe("path.txt");
    expect(safeName(".hidden")).toBe("hidden");
    expect(safeName("..")).toBe("attachment");
    expect(safeName("")).toBe("attachment");
    expect(safeName("ok name.pdf")).toBe("ok name.pdf");
  });

  it("strips control characters, which a terminal would otherwise interpret", () => {
    expect(safeName("report\u0000.pdf")).toBe("report.pdf");
    expect(safeName("spoof\u001b[2K.pdf")).toBe("spoof[2K.pdf");
  });
});
