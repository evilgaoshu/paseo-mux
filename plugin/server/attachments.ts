import { STATE_DIR_NAME } from "../shared/persisted-names.js";
import { remoteHostOf } from "../shared/remote.js";
import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const ALLOWED_IMAGE_MIMES: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

/** Maximum decoded size per attached image (10 MiB). */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
/** Maximum number of images accepted in a single prompt. */
export const MAX_IMAGES_PER_PROMPT = 8;
/** Best-effort TTL for saved attachment files (24 hours). */
export const ATTACHMENT_TTL_MS = 24 * 60 * 60 * 1000;

export interface ImageAttachmentInput {
  data: string;
  mimeType: string;
}

export interface AttachmentStoreOptions {
  /** Explicit directory override (used by tests). */
  dir?: string;
  env?: Readonly<Record<string, string | undefined>>;
  home?: string;
  now?: () => number;
  ttlMs?: number;
  /** Override current process uid check (used by tests). */
  getuid?: () => number;
}

const ATTACHMENT_PATH_NEWLINE_RE = /[\r\n]/;

/** Typed error thrown when an attachment path contains CR or LF characters. */
export class InvalidAttachmentPathError extends Error {
  readonly code = "invalid_attachment_path" as const;

  constructor(message: string) {
    super(message);
    this.name = "InvalidAttachmentPathError";
  }
}

/** Reject attachment paths containing CR or LF so they cannot break out of inline tags or inject terminal input. */
export function assertSafeAttachmentPath(filePath: string, label = "Uploaded file"): void {
  if (ATTACHMENT_PATH_NEWLINE_RE.test(filePath)) {
    throw new InvalidAttachmentPathError(`${label} path must not contain CR or LF characters.`);
  }
}

function expandTilde(value: string, home: string): string {
  if (value === "~") return home;
  if (value.startsWith("~/")) return path.join(home, value.slice(2));
  return value;
}

/** Resolve `~/.local/state/paseo-mux/attachments` (respecting `XDG_STATE_HOME`). */
export function attachmentsDir(options: AttachmentStoreOptions = {}): string {
  if (options.dir) return options.dir;
  const env = options.env ?? process.env;
  const home = options.home ?? os.homedir();
  const configured = typeof env.XDG_STATE_HOME === "string" ? env.XDG_STATE_HOME.trim() : "";
  const xdgState = configured ? path.resolve(home, expandTilde(configured, home)) : path.join(home, ".local", "state");
  return path.join(xdgState, STATE_DIR_NAME, "attachments");
}

function decodeImagePart(part: ImageAttachmentInput): { ext: string; bytes: Buffer } {
  const mime = typeof part.mimeType === "string" ? part.mimeType.trim().toLowerCase() : "";
  const ext = ALLOWED_IMAGE_MIMES[mime];
  if (!ext) {
    throw new Error(`Unsupported image type "${part.mimeType || "unknown"}". Supported formats: PNG, JPEG, WEBP, GIF.`);
  }
  if (typeof part.data !== "string" || !part.data.trim()) {
    throw new Error("Attached image data is empty.");
  }
  const raw = part.data.trim().replace(/^data:image\/[a-z0-9.+-]+;base64,/i, "").replace(/\s+/g, "");
  if (!raw || !/^[A-Za-z0-9+/]*={0,2}$/.test(raw) || raw.length % 4 === 1) {
    throw new Error("Attached image data is not valid base64.");
  }
  // Quick upper-bound check before allocating the decoded buffer.
  const estimatedBytes = Math.floor((raw.length * 3) / 4);
  if (estimatedBytes > MAX_IMAGE_BYTES + 4) {
    throw new Error(`Attached image exceeds the ${Math.round(MAX_IMAGE_BYTES / (1024 * 1024))} MiB size limit.`);
  }
  const bytes = Buffer.from(raw, "base64");
  if (bytes.length === 0) {
    throw new Error("Attached image data is empty.");
  }
  if (bytes.length > MAX_IMAGE_BYTES) {
    throw new Error(`Attached image exceeds the ${Math.round(MAX_IMAGE_BYTES / (1024 * 1024))} MiB size limit.`);
  }
  return { ext, bytes };
}

async function verifyPrivateDir(dirPath: string, stat: Stats, getuid?: () => number): Promise<void> {
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Attachments path is not a regular directory: ${dirPath}`);
  }
  const currentUid = getuid ? getuid() : process.getuid?.();
  if (currentUid !== undefined && stat.uid !== currentUid) {
    throw new Error(`Attachments directory is owned by another user: ${dirPath}`);
  }
  if (process.platform !== "win32" && (stat.mode & 0o777) !== 0o700) {
    await fs.chmod(dirPath, 0o700);
    const updated = await fs.lstat(dirPath);
    if (updated.isSymbolicLink() || !updated.isDirectory()) {
      throw new Error(`Attachments path is not a regular directory: ${dirPath}`);
    }
    if (currentUid !== undefined && updated.uid !== currentUid) {
      throw new Error(`Attachments directory is owned by another user: ${dirPath}`);
    }
    if ((updated.mode & 0o777) !== 0o700) {
      throw new Error(`Attachments directory does not have private (0700) permissions: ${dirPath}`);
    }
  }
}

export async function ensurePrivateDir(dirPath: string, getuid?: () => number): Promise<void> {
  try {
    const stat = await fs.lstat(dirPath);
    await verifyPrivateDir(dirPath, stat, getuid);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
  }
  await fs.mkdir(dirPath, { recursive: true, mode: 0o700 });
  const stat = await fs.lstat(dirPath);
  await verifyPrivateDir(dirPath, stat, getuid);
}

async function pruneOldAttachments(dirPath: string, nowMs: number, ttlMs: number): Promise<void> {
  try {
    const entries = await fs.readdir(dirPath);
    for (const name of entries) {
      const full = path.join(dirPath, name);
      try {
        const stat = await fs.lstat(full);
        if (stat.isFile() && nowMs - stat.mtimeMs > ttlMs) {
          await fs.rm(full, { force: true });
        }
      } catch {
        // Ignore individual prune errors.
      }
    }
  } catch {
    // Best-effort pruning never fails a prompt.
  }
}

/**
 * Validate and persist base64 image attachments to `0600` files inside a `0700` directory.
 * Validates all parts before writing any file; rolls back written files if an I/O error occurs.
 */
export async function savePromptImages(
  images: readonly ImageAttachmentInput[],
  options: AttachmentStoreOptions = {},
): Promise<string[]> {
  if (images.length === 0) return [];
  if (images.length > MAX_IMAGES_PER_PROMPT) {
    throw new Error(`At most ${MAX_IMAGES_PER_PROMPT} images can be attached to a single prompt.`);
  }
  const decoded = images.map(decodeImagePart);
  const dirPath = attachmentsDir(options);
  await ensurePrivateDir(dirPath, options.getuid);

  const written: string[] = [];
  try {
    for (const { ext, bytes } of decoded) {
      const target = path.join(dirPath, `${randomUUID()}.${ext}`);
      await fs.writeFile(target, bytes, { flag: "wx", mode: 0o600 });
      written.push(target);
    }
  } catch (error) {
    await Promise.all(written.map((filePath) => fs.rm(filePath, { force: true }).catch(() => undefined)));
    throw error;
  }

  const nowMs = (options.now ?? Date.now)();
  const ttlMs = options.ttlMs ?? ATTACHMENT_TTL_MS;
  void pruneOldAttachments(dirPath, nowMs, ttlMs);
  return written;
}

/** Format prompt text combining saved image paths, uploaded file paths, and optional user text. */
export function formatPromptWithAttachments(
  userText: string,
  imagePaths: readonly string[],
  uploadedFilePaths: readonly string[] = [],
): string {
  const lines: string[] = [];
  for (const imagePath of imagePaths) {
    assertSafeAttachmentPath(imagePath, "Attached image");
    lines.push(`[Attached image: ${imagePath}]`);
  }
  for (const filePath of uploadedFilePaths) {
    assertSafeAttachmentPath(filePath, "Uploaded file");
    lines.push(`[Attached file: ${filePath}]`);
  }
  const trimmed = userText.trim();
  if (trimmed) lines.push(userText);
  return lines.join("\n");
}

/** Whether any of the pane or terminal ids is on another machine, where local attachment paths do not exist. */
export function isRemoteTarget(ids: ReadonlyArray<string | null | undefined>): boolean {
  return ids.some((id) => typeof id === "string" && remoteHostOf(id) !== null);
}
