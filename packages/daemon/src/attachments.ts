/**
 * Files attached to messages, the way an email carries one.
 *
 * 🔴 This is NOT file sync, and the distinction is the whole design. A sync moves the
 * channel's folder as a git packfile and both sides end up holding the same tree, versioned,
 * able to conflict. An attachment is a one-way copy of one file the sender happened to have:
 * it does not join the folder, it is never committed, and it cannot conflict.
 *
 * Mike asked for this on 2026-12-06 — *"like email or slack"* — because the only way to get
 * a PDF to a peer was "move it into the shared folder and run sync", which is two steps and
 * a concept you have to know. It also put the file in their repo, which is rarely what
 * anybody meant.
 *
 * 🔴 A PEER CHOOSES THE FILENAME, SO THE RECEIVER NEVER TRUSTS IT. That is the oldest bug in
 * file transfer. The schema refuses separators, traversal and control characters; this file
 * then takes its own basename, strips anything left, and refuses to leave the inbox
 * directory. Two layers, because the first one is a regular expression.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, extname, join, resolve, sep } from "node:path";

import { LIMITS } from "@riddler/protocol";

export interface OutgoingAttachment {
  filename: string;
  mediaType: string;
  bytes: number;
  sha256: string;
  content: string;
}

export class AttachmentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AttachmentError";
  }
}

/** Reads a local file into the shape an `attachment` envelope wants. */
export async function readAttachment(path: string): Promise<OutgoingAttachment> {
  let info;
  try {
    info = await stat(path);
  } catch {
    throw new AttachmentError(`no such file: ${path}`);
  }
  if (info.isDirectory()) {
    throw new AttachmentError(`${path} is a directory. Attach a file, or sync the folder instead`);
  }
  if (info.size > LIMITS.attachmentBytes) {
    const mb = (n: number) => `${(n / (1024 * 1024)).toFixed(1)} MB`;
    throw new AttachmentError(
      `${path} is ${mb(info.size)}, over the ${mb(LIMITS.attachmentBytes)} attachment limit. ` +
        `Put it in the channel's folder and run \`riddler sync\` instead — that path streams a packfile.`,
    );
  }

  const body = await readFile(path);
  const name = safeName(basename(path));
  return {
    filename: name,
    mediaType: mediaTypeFor(name),
    bytes: body.byteLength,
    sha256: createHash("sha256").update(body).digest("hex"),
    content: body.toString("base64"),
  };
}

export interface SavedAttachment {
  path: string;
  bytes: number;
  /** False when the sender's hash did not match what arrived. */
  intact: boolean;
}

/**
 * Writes an inbound attachment into the room's inbox.
 *
 * Never overwrites: a second `report.pdf` becomes `report (2).pdf`, because silently
 * replacing a file a peer sent earlier loses data with no trace.
 */
export async function saveAttachment(
  inboxDir: string,
  from: string,
  attachment: { filename: string; content: string; sha256: string },
): Promise<SavedAttachment> {
  const dir = join(inboxDir, safeName(from));
  await mkdir(dir, { recursive: true });

  const body = Buffer.from(attachment.content, "base64");
  const actual = createHash("sha256").update(body).digest("hex");

  const target = await freePath(dir, safeName(attachment.filename));
  // 🔴 Belt and braces: after sanitising, prove the resolved path is still inside the
  // inbox. A traversal that survived both the schema and `safeName` stops here.
  if (!resolve(target).startsWith(resolve(dir) + sep)) {
    throw new AttachmentError("refusing to write an attachment outside the inbox");
  }

  await writeFile(target, body, { mode: 0o600 });
  return { path: target, bytes: body.byteLength, intact: actual === attachment.sha256 };
}

/**
 * Reduces anything to a single harmless filename component.
 *
 * Takes the basename, drops separators, control characters and leading dots, and falls back
 * to a fixed name rather than ever returning something empty.
 */
export function safeName(name: string): string {
  const base = basename(name).replace(/[/\\]/g, "").replace(/[\u0000-\u001f\u007f]/g, "");
  const trimmed = base.replace(/^\.+/, "").trim();
  return trimmed.length === 0 ? "attachment" : trimmed.slice(0, 200);
}

async function freePath(dir: string, name: string): Promise<string> {
  const first = join(dir, name);
  try {
    await stat(first);
  } catch {
    return first;
  }
  const ext = extname(name);
  const stem = ext.length > 0 ? name.slice(0, -ext.length) : name;
  for (let n = 2; n < 1000; n++) {
    const candidate = join(dir, `${stem} (${n})${ext}`);
    try {
      await stat(candidate);
    } catch {
      return candidate;
    }
  }
  return join(dir, `${stem} (${Date.now()})${ext}`);
}

/**
 * A media type from the extension.
 *
 * Advisory only — the receiver stores the bytes either way and never executes them — so a
 * short table beats a dependency. Anything unknown is a byte stream, which is honest.
 */
function mediaTypeFor(name: string): string {
  const types: Record<string, string> = {
    ".pdf": "application/pdf",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
    ".txt": "text/plain",
    ".md": "text/markdown",
    ".csv": "text/csv",
    ".json": "application/json",
    ".xml": "application/xml",
    ".html": "text/html",
    ".zip": "application/zip",
    ".gz": "application/gzip",
    ".tar": "application/x-tar",
    ".doc": "application/msword",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".xls": "application/vnd.ms-excel",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ".ppt": "application/vnd.ms-powerpoint",
    ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  };
  return types[extname(name).toLowerCase()] ?? "application/octet-stream";
}
