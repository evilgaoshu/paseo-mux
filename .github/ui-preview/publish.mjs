#!/usr/bin/env node
/**
 * Stage-2 trusted UI preview publisher for paseo-mux.
 *
 * Security model:
 * - Runs ONLY from the repository default branch (`main`) via `workflow_run`
 *   (or `workflow_dispatch`), never executing PR code with write permissions.
 * - Restricts publishing to open, same-repo (non-fork) pull requests whose
 *   changed files touch UI paths or that carry the `ui-preview` label.
 * - Treats the downloaded `e2e-frontend-screenshots` artifact as completely
 *   untrusted input: safe pure-Node ZIP extraction (rejecting symlinks, path
 *   traversal, nested directories, zip bombs, and bad CRCs) followed by strict
 *   `lstat` + PNG magic/IHDR/CRC/dimension/size/count validation.
 * - Publishes validated PNGs to the dedicated orphan branch `ui-previews` under
 *   `pr-<number>/<short-sha>/`, pruning stale older SHA folders for that PR and the
 *   `pr-<n>/` folders of PRs that are no longer open. Every publish force-pushes ONE
 *   parentless commit, so the branch never accumulates history.
 * - Maintains ONE sticky PR comment delimited by HTML markers.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

export const DEFAULT_ARTIFACT_NAME = "e2e-frontend-screenshots";
export const DEFAULT_PREVIEW_BRANCH = "ui-previews";
export const COMMENT_MARKER_BEGIN = "<!-- paseo-mux-ui-preview:begin -->";
export const COMMENT_MARKER_END = "<!-- paseo-mux-ui-preview:end -->";
export const UI_PREVIEW_LABEL = "ui-preview";

export const MAX_PNG_BYTES = 5 * 1024 * 1024; // 5 MiB per file
export const MAX_TOTAL_BYTES = 30 * 1024 * 1024; // 30 MiB total across all PNGs
export const MAX_ARTIFACT_ZIP_BYTES = 35 * 1024 * 1024; // 35 MiB archive download cap
export const MAX_PNG_COUNT = 20;
export const MAX_ZIP_ENTRIES = 200;
export const MIN_PNG_DIMENSION = 1;
export const MAX_PNG_DIMENSION = 8192;
export const MAX_PUSH_RETRIES = 4;

export const SAFE_PNG_FILENAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}\.png$/;
const SAFE_REPO_RE = /^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/;
const SAFE_SHA_RE = /^[0-9a-fA-F]{7,40}$/;
const SAFE_BRANCH_RE = /^[a-zA-Z0-9._/-]{1,80}$/;
const POSITIVE_INT_RE = /^[1-9]\d*$/;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const IHDR_TYPE = Buffer.from("IHDR", "ascii");

/** @type {Record<number, readonly number[]>} */
const VALID_BIT_DEPTHS_BY_COLOR_TYPE = {
  0: [1, 2, 4, 8, 16], // Grayscale
  2: [8, 16], // Truecolour
  3: [1, 2, 4, 8], // Indexed-colour
  4: [8, 16], // Grayscale with alpha
  6: [8, 16], // Truecolour with alpha
};

export const UI_PATH_PREFIXES = [
  "plugin/client/",
  "plugin/shared/",
  "plugin/test/frontend-e2e",
  "plugin/test/e2e-frontend/",
  ".github/ui-preview/",
];

export const UI_EXACT_PATHS = [
  "plugin/index.client.tsx",
  ".github/workflows/ui-preview-publish.yml",
];

/** @type {Uint32Array | null} */
let crc32Table = null;

/**
 * Compute IEEE 802.3 CRC-32 (used by both PNG chunks and ZIP entries).
 * @param {Buffer | Uint8Array} buf
 * @returns {number}
 */
export function computeCrc32(buf) {
  if (!crc32Table) {
    crc32Table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) {
        c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      crc32Table[i] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = crc32Table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Strict filename allowlist for untrusted screenshot files.
 * Rejects path separators, `..`, leading dots, control chars, non-`.png`, and overlong names.
 * @param {string} name
 * @returns {boolean}
 */
export function isSafePngFilename(name) {
  if (typeof name !== "string") return false;
  if (name.includes("..") || name.includes("/") || name.includes("\\")) return false;
  return SAFE_PNG_FILENAME_RE.test(name);
}

/**
 * Validate a PNG buffer's magic signature, IHDR chunk, dimensions, bit depth/color type,
 * CRC-32, and byte size bounds.
 *
 * @param {Buffer} buf
 * @param {{ maxBytes?: number; minDim?: number; maxDim?: number }} [opts]
 * @returns {{ ok: true; width: number; height: number; bytes: number } | { ok: false; reason: string }}
 */
export function validatePngBuffer(buf, opts = {}) {
  const maxBytes = opts.maxBytes ?? MAX_PNG_BYTES;
  const minDim = opts.minDim ?? MIN_PNG_DIMENSION;
  const maxDim = opts.maxDim ?? MAX_PNG_DIMENSION;

  if (!Buffer.isBuffer(buf)) {
    return { ok: false, reason: "input is not a Buffer" };
  }
  if (buf.length === 0) {
    return { ok: false, reason: "empty file" };
  }
  if (buf.length > maxBytes) {
    return { ok: false, reason: `exceeds max file size (${buf.length} > ${maxBytes} bytes)` };
  }
  // Check PNG magic header before minimum-IHDR length so short non-PNG files report magic mismatch.
  if (buf.length >= 8 && !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return { ok: false, reason: "invalid PNG magic header" };
  }
  // Minimum valid PNG header + IHDR chunk: 8 (sig) + 4 (len) + 4 (type) + 13 (data) + 4 (crc) = 33
  if (buf.length < 33) {
    return { ok: false, reason: `truncated PNG (${buf.length} < 33 bytes)` };
  }
  const ihdrLen = buf.readUInt32BE(8);
  if (ihdrLen !== 13) {
    return { ok: false, reason: `invalid IHDR chunk length (${ihdrLen} !== 13)` };
  }
  if (!buf.subarray(12, 16).equals(IHDR_TYPE)) {
    return { ok: false, reason: "missing IHDR chunk after PNG signature" };
  }

  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (width < minDim || width > maxDim || height < minDim || height > maxDim) {
    return {
      ok: false,
      reason: `IHDR dimensions out of bounds (${width}x${height}; allowed ${minDim}..${maxDim})`,
    };
  }

  const bitDepth = buf[24];
  const colorType = buf[25];
  const compression = buf[26];
  const filter = buf[27];
  const interlace = buf[28];

  const allowedDepths = VALID_BIT_DEPTHS_BY_COLOR_TYPE[colorType];
  if (!allowedDepths?.includes(bitDepth)) {
    return {
      ok: false,
      reason: `invalid PNG colorType/bitDepth (${colorType}/${bitDepth})`,
    };
  }
  if (compression !== 0 || filter !== 0 || (interlace !== 0 && interlace !== 1)) {
    return {
      ok: false,
      reason: `invalid IHDR flags (compression=${compression}, filter=${filter}, interlace=${interlace})`,
    };
  }

  const expectedCrc = buf.readUInt32BE(29);
  const actualCrc = computeCrc32(buf.subarray(12, 29));
  if (actualCrc !== expectedCrc) {
    return { ok: false, reason: "invalid IHDR CRC-32 checksum" };
  }

  return { ok: true, width, height, bytes: buf.length };
}

/**
 * Classify a screenshot into `mobile` or `desktop`.
 * Checks explicit viewport tokens in the filename first (handling retina DPR=2 captures),
 * then falls back to parsed PNG IHDR width.
 *
 * @param {string} filename
 * @param {number} width
 * @returns {"desktop" | "mobile"}
 */
export function classifyScreenshotGroup(filename, width) {
  if (/(?:^|[-_])(390|393|412|mobile)(?:[-_.]|$)/i.test(filename)) {
    return "mobile";
  }
  if (/(?:^|[-_])(1280|1440|desktop)(?:[-_.]|$)/i.test(filename)) {
    return "desktop";
  }
  return width < 768 ? "mobile" : "desktop";
}

/**
 * @typedef {{
 *   name: string;
 *   fullPath: string;
 *   width: number;
 *   height: number;
 *   bytes: number;
 *   buffer: Buffer;
 *   group: "desktop" | "mobile";
 * }} ValidatedScreenshot
 */

/**
 * @typedef {{ name: string; reason: string }} RejectedEntry
 */

/**
 * Scan a directory of untrusted screenshot candidates, validating each file
 * via `lstat`, `O_NOFOLLOW`, filename allowlist, PNG header/IHDR/CRC, per-file
 * size cap, total size cap, and max count cap in deterministic ASCII order.
 *
 * @param {string} dir
 * @param {{
 *   maxBytes?: number;
 *   maxTotalBytes?: number;
 *   maxCount?: number;
 *   minDim?: number;
 *   maxDim?: number;
 * }} [opts]
 * @returns {{ accepted: ValidatedScreenshot[]; rejected: RejectedEntry[]; totalBytes: number }}
 */
export function collectValidatedScreenshots(dir, opts = {}) {
  const maxBytes = opts.maxBytes ?? MAX_PNG_BYTES;
  const maxTotalBytes = opts.maxTotalBytes ?? MAX_TOTAL_BYTES;
  const maxCount = opts.maxCount ?? MAX_PNG_COUNT;
  const minDim = opts.minDim ?? MIN_PNG_DIMENSION;
  const maxDim = opts.maxDim ?? MAX_PNG_DIMENSION;

  const resolvedDir = path.resolve(dir);
  const rawNames = fs.readdirSync(resolvedDir);
  // Deterministic codepoint sort (independent of host locale).
  rawNames.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  /** @type {ValidatedScreenshot[]} */
  const accepted = [];
  /** @type {RejectedEntry[]} */
  const rejected = [];
  let totalBytes = 0;

  for (const name of rawNames) {
    if (!isSafePngFilename(name)) {
      rejected.push({ name, reason: "disallowed filename" });
      continue;
    }

    const fullPath = path.join(resolvedDir, name);
    if (path.dirname(fullPath) !== resolvedDir) {
      rejected.push({ name, reason: "path escapes target directory" });
      continue;
    }

    /** @type {fs.Stats} */
    let st;
    try {
      st = fs.lstatSync(fullPath);
    } catch (err) {
      rejected.push({
        name,
        reason: `lstat failed: ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }

    if (st.isSymbolicLink()) {
      rejected.push({ name, reason: "symlink not allowed" });
      continue;
    }
    if (!st.isFile()) {
      rejected.push({ name, reason: "not a regular file" });
      continue;
    }
    if (st.size === 0) {
      rejected.push({ name, reason: "empty file" });
      continue;
    }
    if (st.size > maxBytes) {
      rejected.push({
        name,
        reason: `exceeds max file size (${st.size} > ${maxBytes} bytes)`,
      });
      continue;
    }

    /** @type {Buffer} */
    let buf;
    let fd = -1;
    try {
      const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
      fd = fs.openSync(fullPath, openFlags);
      const fst = fs.fstatSync(fd);
      if (!fst.isFile()) {
        rejected.push({ name, reason: "not a regular file on open" });
        continue;
      }
      if (fst.size > maxBytes) {
        rejected.push({
          name,
          reason: `exceeds max file size (${fst.size} > ${maxBytes} bytes)`,
        });
        continue;
      }
      // Read up to maxBytes + 1 to detect concurrent file growth.
      const readBuf = Buffer.allocUnsafe(Math.min(fst.size + 1, maxBytes + 1));
      let offset = 0;
      while (offset < readBuf.length) {
        const n = fs.readSync(fd, readBuf, offset, readBuf.length - offset, offset);
        if (n <= 0) break;
        offset += n;
      }
      if (offset > maxBytes) {
        rejected.push({
          name,
          reason: `exceeds max file size (>${maxBytes} bytes on read)`,
        });
        continue;
      }
      buf = readBuf.subarray(0, offset);
    } catch (err) {
      rejected.push({
        name,
        reason: `read failed: ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    } finally {
      if (fd !== -1) {
        fs.closeSync(fd);
      }
    }

    const validation = validatePngBuffer(buf, { maxBytes, minDim, maxDim });
    if (!validation.ok) {
      rejected.push({ name, reason: validation.reason });
      continue;
    }

    if (accepted.length >= maxCount) {
      rejected.push({ name, reason: `exceeds max screenshot count (${maxCount})` });
      continue;
    }
    if (totalBytes + buf.length > maxTotalBytes) {
      rejected.push({
        name,
        reason: `exceeds total size budget (${totalBytes + buf.length} > ${maxTotalBytes} bytes)`,
      });
      continue;
    }

    totalBytes += buf.length;
    accepted.push({
      name,
      fullPath,
      width: validation.width,
      height: validation.height,
      bytes: buf.length,
      buffer: buf,
      group: classifyScreenshotGroup(name, validation.width),
    });
  }

  return { accepted, rejected, totalBytes };
}

/**
 * Safely extract flat PNG files from an untrusted GitHub Actions artifact ZIP buffer
 * into `targetDir` using pure Node (`node:zlib`) with zero external dependencies.
 *
 * Defenses:
 * - Parses Central Directory (never trusting local header streaming flags).
 * - Rejects encrypted entries, ZIP64, unsupported compression methods, symlinks,
 *   directories, path traversal, slashes, and filenames outside `SAFE_PNG_FILENAME_RE`.
 * - Enforces entry count cap, per-file size cap, total uncompressed byte cap,
 *   `inflateRawSync({ maxOutputLength })` zip-bomb protection, and CRC-32 checks.
 * - Writes exclusively with `{ flag: "wx", mode: 0o600 }` so duplicates or symlinks fail.
 *
 * @param {Buffer} zipBuffer
 * @param {string} targetDir
 * @param {{
 *   maxBytes?: number;
 *   maxTotalBytes?: number;
 *   maxCount?: number;
 *   maxEntries?: number;
 * }} [opts]
 * @returns {{ extracted: string[]; skipped: RejectedEntry[] }}
 */
export function extractSafePngsFromZip(zipBuffer, targetDir, opts = {}) {
  const maxBytes = opts.maxBytes ?? MAX_PNG_BYTES;
  const maxTotalBytes = opts.maxTotalBytes ?? MAX_TOTAL_BYTES;
  const maxCount = opts.maxCount ?? MAX_PNG_COUNT;
  const maxEntries = opts.maxEntries ?? MAX_ZIP_ENTRIES;

  if (!Buffer.isBuffer(zipBuffer) || zipBuffer.length < 22) {
    throw new Error("Invalid ZIP archive: buffer too small");
  }

  // Locate End of Central Directory (EOCD) signature 0x06054b50 from the end.
  const minEocdOffset = Math.max(0, zipBuffer.length - 65557);
  let eocdOffset = -1;
  for (let i = zipBuffer.length - 22; i >= minEocdOffset; i--) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
      const commentLen = zipBuffer.readUInt16LE(i + 20);
      if (i + 22 + commentLen === zipBuffer.length) {
        eocdOffset = i;
        break;
      }
    }
  }
  if (eocdOffset === -1) {
    throw new Error("Invalid ZIP archive: missing End of Central Directory");
  }

  const entryCount = zipBuffer.readUInt16LE(eocdOffset + 10);
  const cdSize = zipBuffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBuffer.readUInt32LE(eocdOffset + 16);

  if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error("Unsupported ZIP64 archive");
  }
  if (entryCount > maxEntries) {
    throw new Error(`ZIP archive has too many entries (${entryCount} > ${maxEntries})`);
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new Error("Invalid ZIP archive: Central Directory out of bounds");
  }

  const resolvedTargetDir = path.resolve(targetDir);
  /** @type {string[]} */
  const extracted = [];
  /** @type {RejectedEntry[]} */
  const skipped = [];
  /** @type {Set<string>} */
  const seenNames = new Set();
  let totalUncompressed = 0;

  /**
   * @type {Array<{
   *   rawName: string;
   *   versionMadeBy: number;
   *   flags: number;
   *   method: number;
   *   expectedCrc: number;
   *   compressedSize: number;
   *   uncompressedSize: number;
   *   externalAttr: number;
   *   localHeaderOffset: number;
   * }>}
   */
  const cdEntries = [];

  let pos = cdOffset;
  for (let i = 0; i < entryCount; i++) {
    if (pos + 46 > cdOffset + cdSize) {
      throw new Error("Invalid ZIP archive: truncated Central Directory header");
    }
    if (zipBuffer.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error("Invalid ZIP archive: bad Central Directory signature");
    }

    const versionMadeBy = zipBuffer.readUInt16LE(pos + 4);
    const flags = zipBuffer.readUInt16LE(pos + 8);
    const method = zipBuffer.readUInt16LE(pos + 10);
    const expectedCrc = zipBuffer.readUInt32LE(pos + 16);
    const compressedSize = zipBuffer.readUInt32LE(pos + 20);
    const uncompressedSize = zipBuffer.readUInt32LE(pos + 24);
    const nameLen = zipBuffer.readUInt16LE(pos + 28);
    const extraLen = zipBuffer.readUInt16LE(pos + 30);
    const commentLen = zipBuffer.readUInt16LE(pos + 32);
    const externalAttr = zipBuffer.readUInt32LE(pos + 38);
    const localHeaderOffset = zipBuffer.readUInt32LE(pos + 42);

    const nextPos = pos + 46 + nameLen + extraLen + commentLen;
    if (nextPos > cdOffset + cdSize) {
      throw new Error("Invalid ZIP archive: Central Directory entry out of bounds");
    }

    const rawName = zipBuffer.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    pos = nextPos;
    cdEntries.push({
      rawName,
      versionMadeBy,
      flags,
      method,
      expectedCrc,
      compressedSize,
      uncompressedSize,
      externalAttr,
      localHeaderOffset,
    });
  }

  // Sort Central Directory entries deterministically by codepoint before enforcing count/size caps.
  cdEntries.sort((a, b) => (a.rawName < b.rawName ? -1 : a.rawName > b.rawName ? 1 : 0));

  for (const entry of cdEntries) {
    const {
      rawName,
      versionMadeBy,
      flags,
      method,
      expectedCrc,
      compressedSize,
      uncompressedSize,
      externalAttr,
      localHeaderOffset,
    } = entry;

    // Check Unix symlink/directory file type bits when created on Unix (versionMadeBy >> 8 === 3)
    // or whenever Unix mode bits are populated in upper 16 bits of externalAttr.
    const unixType = (externalAttr >>> 16) & 0o170000;
    const isUnixAttr = (versionMadeBy >>> 8) === 3 || unixType !== 0;
    if (isUnixAttr && unixType === 0o120000) {
      skipped.push({ name: rawName, reason: "symlink entry rejected" });
      continue;
    }
    if (rawName.endsWith("/") || (isUnixAttr && unixType === 0o040000)) {
      skipped.push({ name: rawName, reason: "directory entry rejected" });
      continue;
    }
    if ((flags & 0x1) !== 0) {
      skipped.push({ name: rawName, reason: "encrypted entry rejected" });
      continue;
    }
    if (!isSafePngFilename(rawName)) {
      skipped.push({ name: rawName, reason: "disallowed filename in archive" });
      continue;
    }
    if (seenNames.has(rawName)) {
      skipped.push({ name: rawName, reason: "duplicate entry in archive" });
      continue;
    }
    if (method !== 0 && method !== 8) {
      skipped.push({ name: rawName, reason: `unsupported ZIP compression method (${method})` });
      continue;
    }
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff) {
      skipped.push({ name: rawName, reason: "ZIP64 entry rejected" });
      continue;
    }
    if (uncompressedSize === 0 || uncompressedSize > maxBytes) {
      skipped.push({
        name: rawName,
        reason: `uncompressed size out of bounds (${uncompressedSize} bytes)`,
      });
      continue;
    }
    if (extracted.length >= maxCount) {
      skipped.push({ name: rawName, reason: `exceeds max screenshot count (${maxCount})` });
      continue;
    }
    if (totalUncompressed + uncompressedSize > maxTotalBytes) {
      skipped.push({
        name: rawName,
        reason: `exceeds total size budget (${totalUncompressed + uncompressedSize} > ${maxTotalBytes} bytes)`,
      });
      continue;
    }

    if (localHeaderOffset + 30 > zipBuffer.length) {
      skipped.push({ name: rawName, reason: "local file header out of bounds" });
      continue;
    }
    if (zipBuffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      skipped.push({ name: rawName, reason: "invalid local file header signature" });
      continue;
    }

    const localNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    if (dataStart + compressedSize > zipBuffer.length) {
      skipped.push({ name: rawName, reason: "compressed data out of bounds" });
      continue;
    }

    const compressedSlice = zipBuffer.subarray(dataStart, dataStart + compressedSize);
    /** @type {Buffer} */
    let data;
    try {
      if (method === 0) {
        data = Buffer.from(compressedSlice);
      } else {
        data = zlib.inflateRawSync(compressedSlice, { maxOutputLength: maxBytes });
      }
    } catch (err) {
      skipped.push({
        name: rawName,
        reason: `decompression failed: ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }

    if (data.length !== uncompressedSize || data.length > maxBytes) {
      skipped.push({
        name: rawName,
        reason: `decompressed size mismatch (got ${data.length}, expected ${uncompressedSize})`,
      });
      continue;
    }
    if (computeCrc32(data) !== expectedCrc) {
      skipped.push({ name: rawName, reason: "ZIP entry CRC-32 mismatch" });
      continue;
    }

    const pngCheck = validatePngBuffer(data, { maxBytes });
    if (!pngCheck.ok) {
      skipped.push({ name: rawName, reason: pngCheck.reason });
      continue;
    }

    const destPath = path.join(resolvedTargetDir, rawName);
    if (path.dirname(destPath) !== resolvedTargetDir) {
      skipped.push({ name: rawName, reason: "extracted path escapes target directory" });
      continue;
    }

    fs.writeFileSync(destPath, data, { flag: "wx", mode: 0o600 });
    seenNames.add(rawName);
    totalUncompressed += data.length;
    extracted.push(rawName);
  }

  return { extracted, skipped };
}

/**
 * Determine whether a repository-relative file path belongs to the UI preview scope.
 * @param {string} filePath
 * @returns {boolean}
 */
export function isUiPath(filePath) {
  if (typeof filePath !== "string" || filePath.length === 0) return false;
  const normalized = filePath.replace(/^\.\//, "");
  if (UI_EXACT_PATHS.includes(normalized)) return true;
  return UI_PATH_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

/**
 * Decide whether a PR should receive UI preview screenshots based on its changed files
 * and labels (`ui-preview` label overrides path filtering).
 *
 * @param {{
 *   changedFiles: readonly string[];
 *   labels?: readonly (string | { name?: string | null })[];
 * }} params
 * @returns {{
 *   shouldPublish: boolean;
 *   reason: string;
 *   matchedPaths: string[];
 *   hasLabel: boolean;
 * }}
 */
export function shouldPublishPreview({ changedFiles, labels = [] }) {
  const hasLabel = labels.some((entry) => {
    const labelName = typeof entry === "string" ? entry : entry?.name;
    return typeof labelName === "string" && labelName.trim().toLowerCase() === UI_PREVIEW_LABEL;
  });

  const matchedPaths = changedFiles.filter((filePath) => isUiPath(filePath));

  if (hasLabel) {
    return {
      shouldPublish: true,
      reason: `label:${UI_PREVIEW_LABEL}`,
      matchedPaths,
      hasLabel: true,
    };
  }
  if (matchedPaths.length > 0) {
    return {
      shouldPublish: true,
      reason: "ui-paths",
      matchedPaths,
      hasLabel: false,
    };
  }
  return {
    shouldPublish: false,
    reason: "no-ui-changes-or-label",
    matchedPaths: [],
    hasLabel: false,
  };
}

/**
 * @typedef {{
 *   number?: number;
 *   state?: string;
 *   head?: {
 *     sha?: string;
 *     repo?: { full_name?: string | null; fork?: boolean | null } | null;
 *   } | null;
 *   base?: {
 *     repo?: { full_name?: string | null } | null;
 *   } | null;
 *   labels?: readonly { name?: string | null }[];
 * }} PullRequestLike
 */

/**
 * Verify that a PR originates from the same repository and is NOT a fork.
 * Fork PRs (or PRs with deleted head repos) are strictly rejected for token and branch safety.
 *
 * @param {PullRequestLike | null | undefined} pr
 * @param {string} expectedRepoFullName
 * @param {{ requireOpen?: boolean }} [opts]
 * @returns {{ ok: true } | { ok: false; reason: string }}
 */
export function isSameRepoPullRequest(pr, expectedRepoFullName, opts = {}) {
  const requireOpen = opts.requireOpen ?? true;
  if (!pr || typeof pr !== "object") {
    return { ok: false, reason: "missing pull request object" };
  }
  if (!SAFE_REPO_RE.test(expectedRepoFullName)) {
    return { ok: false, reason: "invalid expected repository name" };
  }
  if (requireOpen && pr.state !== "open") {
    return { ok: false, reason: `pull request state is "${pr.state ?? "unknown"}", not open` };
  }
  const headRepo = pr.head?.repo;
  if (!headRepo || typeof headRepo.full_name !== "string") {
    return { ok: false, reason: "pull request head repository is missing or deleted" };
  }
  if (headRepo.fork !== false) {
    return { ok: false, reason: "fork pull requests are skipped for branch/token safety" };
  }
  const expectedLower = expectedRepoFullName.toLowerCase();
  if (headRepo.full_name.toLowerCase() !== expectedLower) {
    return {
      ok: false,
      reason: `head repository "${headRepo.full_name}" does not match "${expectedRepoFullName}"`,
    };
  }
  const baseRepo = pr.base?.repo;
  if (baseRepo && typeof baseRepo.full_name === "string") {
    if (baseRepo.full_name.toLowerCase() !== expectedLower) {
      return {
        ok: false,
        reason: `base repository "${baseRepo.full_name}" does not match "${expectedRepoFullName}"`,
      };
    }
  }
  return { ok: true };
}

/**
 * Escape HTML special characters before interpolating any string into HTML/Markdown.
 * @param {string} input
 * @returns {string}
 */
export function escapeHtml(input) {
  return String(input)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Convert a screenshot filename like `03-overview-1280.png` into a human-friendly label.
 * @param {string} filename
 * @returns {string}
 */
export function formatScreenshotLabel(filename) {
  return filename
    .replace(/\.png$/i, "")
    .replace(/^\d+[-_]+/, "")
    .replace(/[-_]+/g, " ")
    .trim();
}

/**
 * Render the Markdown/HTML preview section (without outer markers) grouping Desktop and Mobile
 * screenshots cleanly, with strict HTML escaping on all dynamic strings.
 *
 * @param {{
 *   repository: string;
 *   prNumber: number;
 *   headSha: string;
 *   previewBranch: string;
 *   runId: number | string;
 *   runUrl: string;
 *   runConclusion?: string | null;
 *   screenshots: readonly Pick<ValidatedScreenshot, "name" | "width" | "height" | "group">[];
 *   rejected?: readonly RejectedEntry[];
 * }} params
 * @returns {string}
 */
export function renderPreviewSection({
  repository,
  prNumber,
  headSha,
  previewBranch,
  runId,
  runUrl,
  runConclusion,
  screenshots,
  rejected = [],
}) {
  const shortSha = headSha.slice(0, 12).toLowerCase();
  const [owner, repo] = repository.split("/");
  const commitUrl = `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commit/${encodeURIComponent(headSha)}`;
  const assetDir = `pr-${prNumber}/${shortSha}`;

  // Branch-path URLs, not commit-SHA URLs: every publish force-pushes a new parentless commit,
  // so earlier commits become unreachable. `assetDir` already pins the PR head SHA.
  const branchPath = previewBranch.split("/").map(encodeURIComponent).join("/");

  /**
   * @param {string} filename
   */
  const buildImageUrl = (filename) =>
    `https://raw.githubusercontent.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${branchPath}/${assetDir}/${encodeURIComponent(filename)}`;

  const desktop = screenshots.filter((s) => s.group === "desktop");
  const mobile = screenshots.filter((s) => s.group === "mobile");

  const conclusionBadge = runConclusion ? ` (${escapeHtml(runConclusion)})` : "";
  const safeRunUrl = escapeHtml(runUrl);
  const safeRunId = escapeHtml(String(runId));
  const safeShortSha = escapeHtml(shortSha);
  const safeCommitUrl = escapeHtml(commitUrl);
  const safeBranch = escapeHtml(previewBranch);

  /** @type {string[]} */
  const lines = [
    "### UI Preview Screenshots",
    "",
    `Commit <a href="${safeCommitUrl}"><code>${safeShortSha}</code></a> · CI run <a href="${safeRunUrl}">#${safeRunId}</a>${conclusionBadge} · ${desktop.length} desktop, ${mobile.length} mobile`,
  ];

  if (desktop.length > 0) {
    lines.push("", "#### Desktop", "");
    for (const shot of desktop) {
      const url = escapeHtml(buildImageUrl(shot.name));
      const safeName = escapeHtml(shot.name);
      const safeLabel = escapeHtml(formatScreenshotLabel(shot.name) || shot.name);
      const dims = `${shot.width}&times;${shot.height}`;
      lines.push(
        `<details open>`,
        `<summary><strong>${safeLabel}</strong> (<code>${safeName}</code>, ${dims})</summary>`,
        "",
        `<a href="${url}"><img src="${url}" alt="${safeName}" width="640" /></a>`,
        "",
        `</details>`,
        "",
      );
    }
  }

  if (mobile.length > 0) {
    lines.push("", "#### Mobile", "");
    const cols = Math.min(mobile.length, 3);
    lines.push("<table>");
    for (let i = 0; i < mobile.length; i += cols) {
      const row = mobile.slice(i, i + cols);
      lines.push("<tr>");
      for (const shot of row) {
        const url = escapeHtml(buildImageUrl(shot.name));
        const safeName = escapeHtml(shot.name);
        const safeLabel = escapeHtml(formatScreenshotLabel(shot.name) || shot.name);
        const dims = `${shot.width}&times;${shot.height}`;
        lines.push(
          `<td align="center" valign="top">`,
          `<strong>${safeLabel}</strong><br /><code>${safeName}</code> (${dims})<br /><a href="${url}"><img src="${url}" alt="${safeName}" width="240" /></a>`,
          `</td>`,
        );
      }
      lines.push("</tr>");
    }
    lines.push("</table>", "");
  }

  if (rejected.length > 0) {
    lines.push(
      `<details><summary>Skipped ${rejected.length} invalid or capped artifact file(s)</summary>`,
      "",
    );
    for (const entry of rejected) {
      lines.push(`- <code>${escapeHtml(entry.name)}</code>: ${escapeHtml(entry.reason)}`);
    }
    lines.push("", "</details>", "");
  }

  lines.push(
    `<sub>Published from trusted <code>main</code> workflow to orphan branch <code>${safeBranch}</code> (<code>${escapeHtml(assetDir)}</code>). Fork PRs are skipped for token/branch safety.</sub>`,
  );

  return lines.join("\n").trim();
}

/**
 * Insert or replace the sticky preview block bounded by `COMMENT_MARKER_BEGIN` and
 * `COMMENT_MARKER_END`, preserving any surrounding text.
 *
 * @param {string | null | undefined} existingBody
 * @param {string} sectionContent
 * @returns {string}
 */
export function upsertStickyCommentBody(existingBody, sectionContent) {
  const block = `${COMMENT_MARKER_BEGIN}\n${sectionContent}\n${COMMENT_MARKER_END}`;
  if (!existingBody || existingBody.trim().length === 0) {
    return block;
  }

  const beginIdx = existingBody.indexOf(COMMENT_MARKER_BEGIN);
  const endIdx =
    beginIdx !== -1 ? existingBody.indexOf(COMMENT_MARKER_END, beginIdx + COMMENT_MARKER_BEGIN.length) : -1;

  if (beginIdx !== -1 && endIdx !== -1) {
    const before = existingBody.slice(0, beginIdx);
    const after = existingBody.slice(endIdx + COMMENT_MARKER_END.length);
    return `${before}${block}${after}`;
  }

  return `${existingBody.trimEnd()}\n\n${block}`;
}

/**
 * Find the first existing PR comment containing valid sticky preview markers.
 * @template {{ id: number; body?: string | null }} T
 * @param {readonly T[]} comments
 * @returns {T | null}
 */
export function findStickyComment(comments) {
  for (const comment of comments) {
    const body = comment?.body;
    if (typeof body !== "string") continue;
    const beginIdx = body.indexOf(COMMENT_MARKER_BEGIN);
    if (beginIdx === -1) continue;
    const endIdx = body.indexOf(COMMENT_MARKER_END, beginIdx + COMMENT_MARKER_BEGIN.length);
    if (endIdx !== -1) {
      return comment;
    }
  }
  return null;
}

/**
 * Redact sensitive token strings before logging errors.
 * @param {string} text
 * @param {readonly string[]} secrets
 * @returns {string}
 */
function redactSecrets(text, secrets) {
  let out = text;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  return out;
}

/**
 * Run a git command safely without exposing credentials in argv or `.git/config`.
 * @param {readonly string[]} args
 * @param {{ cwd: string; env?: Record<string, string | undefined>; secrets?: readonly string[] }} opts
 * @returns {string}
 */
function runGit(args, { cwd, env = {}, secrets = [] }) {
  try {
    return execFileSync("git", args, {
      cwd,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        ...env,
      },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (err) {
    const e = /** @type {{ message?: string; stdout?: string; stderr?: string; status?: number }} */ (err);
    const detail = redactSecrets(`${e.stderr ?? ""}\n${e.stdout ?? ""}\n${e.message ?? ""}`, secrets).trim();
    const wrapped = new Error(`git ${args[0] ?? ""} failed (exit ${e.status ?? "?"}): ${detail}`);
    throw wrapped;
  }
}

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Publish validated screenshots to the orphan `ui-previews` branch at `pr-<prNumber>/<shortSha>/`.
 *
 * Starts from the branch's current tree, prunes older SHA folders under `pr-<prNumber>/` and the
 * `pr-<n>/` folders of PRs missing from `openPrNumbers` (all other folders are kept when it is
 * `null`), then force-pushes the result as ONE parentless commit with `--force-with-lease`
 * against the tip it read, so the branch never accumulates history. A lost lease (another
 * publish won the race) is retried from the new tip.
 *
 * @param {{
 *   remoteUrl: string;
 *   previewBranch?: string;
 *   prNumber: number;
 *   headSha: string;
 *   screenshots: readonly Pick<ValidatedScreenshot, "name" | "buffer">[];
 *   openPrNumbers?: ReadonlySet<number> | null;
 *   token?: string;
 *   maxRetries?: number;
 *   onBeforePush?: (attempt: number) => void | Promise<void>;
 * }} params
 * @returns {Promise<{ commitSha: string; assetDir: string; attempts: number }>}
 */
export async function publishToPreviewBranch({
  remoteUrl,
  previewBranch = DEFAULT_PREVIEW_BRANCH,
  prNumber,
  headSha,
  screenshots,
  openPrNumbers = null,
  token,
  maxRetries = MAX_PUSH_RETRIES,
  onBeforePush,
}) {
  if (!Number.isInteger(prNumber) || prNumber <= 0) {
    throw new Error(`Invalid PR number: ${prNumber}`);
  }
  if (!SAFE_SHA_RE.test(headSha)) {
    throw new Error(`Invalid head SHA: ${headSha}`);
  }
  if (
    !SAFE_BRANCH_RE.test(previewBranch) ||
    previewBranch.includes("..") ||
    previewBranch.startsWith("/") ||
    previewBranch.endsWith("/") ||
    previewBranch.includes("@{")
  ) {
    throw new Error(`Invalid preview branch name: ${previewBranch}`);
  }
  if (screenshots.length === 0) {
    throw new Error("Cannot publish empty screenshot list");
  }

  const shortSha = headSha.slice(0, 12).toLowerCase();
  const assetDir = `pr-${prNumber}/${shortSha}`;

  /** @type {Record<string, string | undefined>} */
  const gitAuthEnv = {};
  /** @type {string[]} */
  const secrets = [];
  if (token) {
    const basic = Buffer.from(`x-access-token:${token}`, "utf8").toString("base64");
    gitAuthEnv.GIT_CONFIG_COUNT = "1";
    gitAuthEnv.GIT_CONFIG_KEY_0 = "http.https://github.com/.extraheader";
    gitAuthEnv.GIT_CONFIG_VALUE_0 = `AUTHORIZATION: basic ${basic}`;
    secrets.push(token, basic);
  }

  /** @type {unknown} */
  let lastError = null;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-mux-ui-preview-git-"));
    try {
      runGit(["init", "-q", "-b", previewBranch], { cwd: workDir, env: gitAuthEnv, secrets });
      runGit(["config", "user.name", "github-actions[bot]"], { cwd: workDir });
      runGit(["config", "user.email", "41898282+github-actions[bot]@users.noreply.github.com"], {
        cwd: workDir,
      });

      let fetchedRemote = false;
      try {
        runGit(
          ["fetch", "--depth=1", remoteUrl, `refs/heads/${previewBranch}:refs/remotes/origin/${previewBranch}`],
          { cwd: workDir, env: gitAuthEnv, secrets },
        );
        fetchedRemote = true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (
          msg.includes("couldn't find remote ref") ||
          msg.includes("Could not find remote ref") ||
          msg.includes("does not appear to be a git repository") === false
        ) {
          // Verify whether the remote branch truly does not exist yet via ls-remote.
          const lsOut = runGit(["ls-remote", "--heads", remoteUrl, `refs/heads/${previewBranch}`], {
            cwd: workDir,
            env: gitAuthEnv,
            secrets,
          });
          if (lsOut.length > 0) {
            throw err;
          }
          fetchedRemote = false;
        } else {
          throw err;
        }
      }

      // Tip this publish starts from; the push lease expects it (empty = branch must not exist).
      let leaseSha = "";
      if (fetchedRemote) {
        leaseSha = runGit(["rev-parse", `refs/remotes/origin/${previewBranch}`], { cwd: workDir });
        runGit(["checkout", "-q", "-B", previewBranch, leaseSha], { cwd: workDir });
      } else {
        runGit(["checkout", "-q", "--orphan", previewBranch], { cwd: workDir });
      }

      // Drop folders of PRs that are no longer open. Without a trusted open-PR list, keep them.
      if (openPrNumbers) {
        for (const entry of fs.readdirSync(workDir)) {
          const match = /^pr-([1-9]\d*)$/.exec(entry);
          if (match && Number(match[1]) !== prNumber && !openPrNumbers.has(Number(match[1]))) {
            fs.rmSync(path.join(workDir, entry), { recursive: true, force: true });
          }
        }
      }

      // Prune stale older SHA folders for this PR.
      const prDir = path.join(workDir, `pr-${prNumber}`);
      fs.rmSync(prDir, { recursive: true, force: true });
      const targetDir = path.join(prDir, shortSha);
      fs.mkdirSync(targetDir, { recursive: true });

      for (const shot of screenshots) {
        if (!isSafePngFilename(shot.name)) {
          throw new Error(`Refusing to write unsafe screenshot filename: ${shot.name}`);
        }
        fs.writeFileSync(path.join(targetDir, shot.name), shot.buffer, { flag: "wx", mode: 0o644 });
      }

      const branchReadmePath = path.join(workDir, "README.md");
      if (!fs.existsSync(branchReadmePath)) {
        fs.writeFileSync(
          branchReadmePath,
          "# UI Previews\n\nAuto-generated orphan branch storing Playwright E2E preview screenshots for pull requests.\n",
          "utf8",
        );
      }

      runGit(["add", "-A"], { cwd: workDir });
      const tree = runGit(["write-tree"], { cwd: workDir });
      if (fetchedRemote) {
        const tipTree = runGit(["rev-parse", `${leaseSha}^{tree}`], { cwd: workDir });
        // Read the raw commit: `rev-list --parents` hides parents of a shallow (`--depth=1`) tip.
        const tipIsRoot = !/^parent /m.test(runGit(["cat-file", "commit", leaseSha], { cwd: workDir }));
        if (tree === tipTree && tipIsRoot) {
          return { commitSha: leaseSha, assetDir, attempts: attempt };
        }
      }

      // No `-p`: the new commit replaces the branch instead of extending its history.
      const commitSha = runGit(
        ["commit-tree", tree, "-m", `chore(ui-preview): publish screenshots for PR #${prNumber} (${shortSha})`],
        { cwd: workDir },
      );

      if (onBeforePush) {
        await onBeforePush(attempt);
      }

      runGit(
        [
          "push",
          `--force-with-lease=refs/heads/${previewBranch}:${leaseSha}`,
          remoteUrl,
          `${commitSha}:refs/heads/${previewBranch}`,
        ],
        { cwd: workDir, env: gitAuthEnv, secrets },
      );

      return { commitSha, assetDir, attempts: attempt };
    } catch (err) {
      lastError = err;
      const msg = err instanceof Error ? err.message : String(err);
      const isRace =
        msg.includes("non-fast-forward") ||
        msg.includes("fetch first") ||
        msg.includes("[rejected]") ||
        msg.includes("stale info") ||
        msg.includes("cannot lock ref");
      if (isRace && attempt < maxRetries) {
        const backoffMs = 250 * attempt + Math.floor(Math.random() * 150);
        console.warn(
          `[ui-preview] push race on attempt ${attempt}/${maxRetries}, retrying in ${backoffMs}ms...`,
        );
        await sleep(backoffMs);
        continue;
      }
      throw err;
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  }

  throw lastError instanceof Error ? lastError : new Error("Failed to publish preview branch");
}

/**
 * Minimal GitHub REST API client using Node built-in `fetch`.
 * @param {{ token: string; apiBaseUrl?: string }} opts
 */
export function createGitHubClient({ token, apiBaseUrl = "https://api.github.com" }) {
  /**
   * @param {string} apiPath
   * @param {{ method?: string; body?: unknown; headers?: Record<string, string> }} [reqOpts]
   * @returns {Promise<{ status: number; data: any; headers: Headers }>}
   */
  async function requestJson(apiPath, reqOpts = {}) {
    const url = apiPath.startsWith("https://") ? apiPath : `${apiBaseUrl}${apiPath}`;
    const res = await fetch(url, {
      method: reqOpts.method ?? "GET",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "paseo-mux-ui-preview",
        ...(reqOpts.body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(reqOpts.headers ?? {}),
      },
      body: reqOpts.body !== undefined ? JSON.stringify(reqOpts.body) : undefined,
    });

    const text = await res.text();
    let data = null;
    if (text.length > 0) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }
    if (!res.ok) {
      const msg = typeof data === "object" && data && "message" in data ? data.message : text;
      throw new Error(`GitHub API ${reqOpts.method ?? "GET"} ${apiPath} failed (${res.status}): ${msg}`);
    }
    return { status: res.status, data, headers: res.headers };
  }

  /**
   * Fetch all pages of a GitHub REST list endpoint following `Link: <...>; rel="next"`.
   * @param {string} apiPath
   * @param {number} [maxPages]
   * @returns {Promise<any[]>}
   */
  async function paginate(apiPath, maxPages = 30) {
    /** @type {any[]} */
    const items = [];
    /** @type {string | null} */
    let nextUrl = apiPath.includes("?") ? `${apiPath}&per_page=100` : `${apiPath}?per_page=100`;
    let page = 0;

    while (nextUrl && page < maxPages) {
      page += 1;
      const { data, headers } = await requestJson(nextUrl);
      if (Array.isArray(data)) {
        items.push(...data);
      }
      const link = headers.get("link") ?? "";
      const match = /<([^>]+)>;\s*rel="next"/.exec(link);
      nextUrl = match ? match[1] : null;
    }
    return items;
  }

  /**
   * Download an Actions artifact ZIP safely with streaming byte cap and without leaking
   * the GitHub Authorization header across redirects to blob storage.
   *
   * @param {string} downloadUrl
   * @param {number} [maxZipBytes]
   * @returns {Promise<Buffer>}
   */
  async function downloadArtifactZip(downloadUrl, maxZipBytes = MAX_ARTIFACT_ZIP_BYTES) {
    const initial = await fetch(downloadUrl, {
      method: "GET",
      redirect: "manual",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "paseo-mux-ui-preview",
      },
    });

    /** @type {Response} */
    let finalRes = initial;
    if (initial.status >= 300 && initial.status < 400) {
      const location = initial.headers.get("location");
      if (!location?.startsWith("https://")) {
        throw new Error(`Refusing non-HTTPS artifact redirect (${initial.status})`);
      }
      // Deliberately omit Authorization header on the redirected signed blob URL.
      finalRes = await fetch(location, {
        method: "GET",
        redirect: "follow",
        headers: { "User-Agent": "paseo-mux-ui-preview" },
      });
    }

    if (!finalRes.ok) {
      throw new Error(`Artifact download failed (${finalRes.status})`);
    }
    const contentLength = Number(finalRes.headers.get("content-length") ?? "0");
    if (Number.isFinite(contentLength) && contentLength > maxZipBytes) {
      throw new Error(`Artifact download exceeds max cap (${contentLength} > ${maxZipBytes} bytes)`);
    }

    const reader = finalRes.body?.getReader();
    if (!reader) {
      const ab = await finalRes.arrayBuffer();
      if (ab.byteLength > maxZipBytes) {
        throw new Error(`Artifact download exceeds max cap (${ab.byteLength} > ${maxZipBytes} bytes)`);
      }
      return Buffer.from(ab);
    }

    /** @type {Buffer[]} */
    const chunks = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxZipBytes) {
        await reader.cancel();
        throw new Error(`Artifact download exceeded max cap (>${maxZipBytes} bytes)`);
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks, total);
  }

  return { requestJson, paginate, downloadArtifactZip };
}

/**
 * Resolve the target open, same-repo pull request for a CI workflow run.
 * Uses GitHub's trusted `workflow_run.pull_requests` first, and falls back to
 * `GET /repos/{owner}/{repo}/commits/{head_sha}/pulls` when `pull_requests` is empty.
 *
 * @param {{
 *   gh: ReturnType<typeof createGitHubClient>;
 *   repository: string;
 *   headSha: string;
 *   candidatePrNumbers?: readonly number[];
 *   explicitPrNumber?: number | null;
 * }} params
 * @returns {Promise<{ pr: PullRequestLike | null; skipReason?: string }>}
 */
export async function resolveTargetPullRequest({
  gh,
  repository,
  headSha,
  candidatePrNumbers = [],
  explicitPrNumber = null,
}) {
  if (explicitPrNumber !== null) {
    const { data: pr } = await gh.requestJson(`/repos/${repository}/pulls/${explicitPrNumber}`);
    const check = isSameRepoPullRequest(pr, repository, { requireOpen: true });
    if (!check.ok) {
      return { pr: null, skipReason: `PR #${explicitPrNumber} rejected: ${check.reason}` };
    }
    return { pr };
  }

  // Try candidate PR numbers from the trusted workflow_run payload first.
  const uniqueCandidates = [...new Set(candidatePrNumbers)].filter(
    (n) => Number.isInteger(n) && n > 0,
  );
  for (const num of uniqueCandidates) {
    const { data: pr } = await gh.requestJson(`/repos/${repository}/pulls/${num}`);
    const check = isSameRepoPullRequest(pr, repository, { requireOpen: true });
    if (check.ok && pr.head?.sha === headSha) {
      return { pr };
    }
  }

  // Fallback: query PRs associated with headSha (handles empty workflow_run.pull_requests).
  const pulls = await gh.paginate(`/repos/${repository}/commits/${encodeURIComponent(headSha)}/pulls`);
  const matching = pulls
    .filter((pr) => {
      const check = isSameRepoPullRequest(pr, repository, { requireOpen: true });
      return check.ok && pr.head?.sha === headSha;
    })
    .sort((a, b) => (a.number ?? 0) - (b.number ?? 0));

  if (matching.length === 0) {
    return {
      pr: null,
      skipReason: `No open same-repo PR found matching head SHA ${headSha.slice(0, 12)}`,
    };
  }
  return { pr: matching[0] };
}

/**
 * Upsert the sticky preview comment on the PR via GitHub Issues Comments API.
 *
 * @param {{
 *   gh: ReturnType<typeof createGitHubClient>;
 *   repository: string;
 *   prNumber: number;
 *   sectionContent: string;
 * }} params
 * @returns {Promise<{ action: "created" | "updated"; commentId: number }>}
 */
export async function upsertPullRequestComment({ gh, repository, prNumber, sectionContent }) {
  const comments = await gh.paginate(`/repos/${repository}/issues/${prNumber}/comments`);
  const existing = findStickyComment(comments);
  const body = upsertStickyCommentBody(existing?.body ?? "", sectionContent);

  if (existing) {
    const { data } = await gh.requestJson(`/repos/${repository}/issues/comments/${existing.id}`, {
      method: "PATCH",
      body: { body },
    });
    return { action: "updated", commentId: data.id };
  }

  const { data } = await gh.requestJson(`/repos/${repository}/issues/${prNumber}/comments`, {
    method: "POST",
    body: { body },
  });
  return { action: "created", commentId: data.id };
}

/**
 * List the numbers of all open PRs, or `null` when the list cannot be trusted (request error,
 * malformed entry). Callers treat `null` as "keep every other PR's folder" (fail safe).
 *
 * @param {{ gh: ReturnType<typeof createGitHubClient>; repository: string }} params
 * @returns {Promise<Set<number> | null>}
 */
export async function listOpenPullRequestNumbers({ gh, repository }) {
  try {
    const pulls = await gh.paginate(`/repos/${repository}/pulls?state=open`);
    /** @type {Set<number>} */
    const numbers = new Set();
    for (const pr of pulls) {
      if (pr?.state !== "open" || !Number.isInteger(pr?.number) || pr.number <= 0) {
        return null;
      }
      numbers.add(pr.number);
    }
    return numbers;
  } catch (err) {
    console.warn(
      `[ui-preview] Listing open PRs failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

/**
 * Parse a strictly positive integer from a string input, or null if empty.
 * @param {string | undefined} raw
 * @param {string} fieldName
 * @returns {number | null}
 */
function parseOptionalPositiveInt(raw, fieldName) {
  const trimmed = (raw ?? "").trim();
  if (trimmed.length === 0) return null;
  if (!POSITIVE_INT_RE.test(trimmed)) {
    throw new Error(`Invalid ${fieldName}: expected positive integer, got "${trimmed}"`);
  }
  return Number.parseInt(trimmed, 10);
}

/**
 * Local dry-run CLI mode for inspecting screenshot validation and Markdown rendering.
 * @param {readonly string[]} argv
 * @returns {boolean}
 */
function maybeRunLocalDryRun(argv) {
  if (!argv.includes("--dry-run")) return false;
  /** @param {string} flag */
  const getArg = (flag) => {
    const idx = argv.indexOf(flag);
    return idx !== -1 ? argv[idx + 1] : undefined;
  };
  const inputDir = getArg("--input-dir");
  if (!inputDir) {
    throw new Error("--dry-run requires --input-dir <path>");
  }
  const repository = getArg("--repo") ?? "evilgaoshu/paseo-mux";
  const prNumber = parseOptionalPositiveInt(getArg("--pr") ?? "1", "--pr") ?? 1;
  const headSha = getArg("--sha") ?? "000000000000";
  const runId = getArg("--run-id") ?? "0";
  const previewBranch = getArg("--branch") ?? DEFAULT_PREVIEW_BRANCH;

  const { accepted, rejected, totalBytes } = collectValidatedScreenshots(inputDir);
  console.error(
    `[ui-preview] dry-run: ${accepted.length} accepted (${totalBytes} bytes), ${rejected.length} rejected`,
  );
  for (const r of rejected) {
    console.error(`[ui-preview] rejected ${r.name}: ${r.reason}`);
  }
  const section = renderPreviewSection({
    repository,
    prNumber,
    headSha,
    previewBranch,
    runId,
    runUrl: `https://github.com/${repository}/actions/runs/${runId}`,
    runConclusion: "success",
    screenshots: accepted,
    rejected,
  });
  console.log(upsertStickyCommentBody("", section));
  return true;
}

/**
 * Main GitHub Actions Stage-2 entrypoint.
 */
async function main() {
  if (maybeRunLocalDryRun(process.argv.slice(2))) {
    return;
  }

  const token = process.env.GITHUB_TOKEN?.trim() ?? "";
  const repository = process.env.GITHUB_REPOSITORY?.trim() ?? "";
  const eventName = process.env.GITHUB_EVENT_NAME?.trim() ?? "";
  const eventPath = process.env.GITHUB_EVENT_PATH?.trim() ?? "";
  const previewBranch = process.env.PREVIEW_BRANCH?.trim() || DEFAULT_PREVIEW_BRANCH;
  const artifactName = process.env.ARTIFACT_NAME?.trim() || DEFAULT_ARTIFACT_NAME;

  if (!token) throw new Error("GITHUB_TOKEN is required");
  if (!SAFE_REPO_RE.test(repository)) {
    throw new Error(`Invalid GITHUB_REPOSITORY: "${repository}"`);
  }

  const gh = createGitHubClient({ token });
  /** @type {any} */
  const eventPayload = eventPath && fs.existsSync(eventPath)
    ? JSON.parse(fs.readFileSync(eventPath, "utf8"))
    : {};

  /** @type {number} */
  let runId;
  /** @type {string} */
  let headSha;
  /** @type {string} */
  let runUrl;
  /** @type {string | null} */
  let runConclusion = null;
  /** @type {number[]} */
  let candidatePrNumbers = [];
  /** @type {number | null} */
  let explicitPrNumber = null;

  if (eventName === "workflow_dispatch") {
    const parsedRunId = parseOptionalPositiveInt(process.env.INPUT_RUN_ID, "INPUT_RUN_ID");
    if (parsedRunId === null) {
      throw new Error("workflow_dispatch requires INPUT_RUN_ID");
    }
    explicitPrNumber = parseOptionalPositiveInt(process.env.INPUT_PR_NUMBER, "INPUT_PR_NUMBER");
    const { data: run } = await gh.requestJson(`/repos/${repository}/actions/runs/${parsedRunId}`);
    if (
      run.head_repository?.fork !== false ||
      String(run.head_repository?.full_name ?? "").toLowerCase() !== repository.toLowerCase()
    ) {
      console.log("[ui-preview] Skipping: workflow run head_repository is a fork or different repo.");
      return;
    }
    runId = run.id;
    headSha = String(run.head_sha ?? "");
    runUrl = String(run.html_url ?? `https://github.com/${repository}/actions/runs/${runId}`);
    runConclusion = run.conclusion ?? null;
    candidatePrNumbers = Array.isArray(run.pull_requests)
      ? run.pull_requests.map((/** @type {{ number?: number }} */ p) => p?.number).filter(Number.isInteger)
      : [];
  } else if (eventName === "workflow_run") {
    const run = eventPayload.workflow_run;
    if (!run || typeof run !== "object") {
      throw new Error("Missing workflow_run payload");
    }
    if (run.event !== "pull_request") {
      console.log(`[ui-preview] Skipping: triggering workflow_run event is "${run.event}", not pull_request.`);
      return;
    }
    if (run.conclusion === "cancelled" || run.conclusion === "skipped") {
      console.log(`[ui-preview] Skipping: workflow_run conclusion is "${run.conclusion}".`);
      return;
    }
    if (
      run.head_repository?.fork !== false ||
      String(run.head_repository?.full_name ?? "").toLowerCase() !== repository.toLowerCase()
    ) {
      console.log("[ui-preview] Skipping: fork pull requests are not published for branch/token safety.");
      return;
    }
    runId = Number(run.id);
    headSha = String(run.head_sha ?? "");
    runUrl = String(run.html_url ?? `https://github.com/${repository}/actions/runs/${runId}`);
    runConclusion = run.conclusion ?? null;
    candidatePrNumbers = Array.isArray(run.pull_requests)
      ? run.pull_requests.map((/** @type {{ number?: number }} */ p) => p?.number).filter(Number.isInteger)
      : [];
  } else {
    throw new Error(`Unsupported GITHUB_EVENT_NAME: "${eventName}"`);
  }

  if (!SAFE_SHA_RE.test(headSha)) {
    throw new Error(`Invalid workflow run head_sha: "${headSha}"`);
  }

  const resolved = await resolveTargetPullRequest({
    gh,
    repository,
    headSha,
    candidatePrNumbers,
    explicitPrNumber,
  });
  const pr = resolved.pr;
  if (!pr?.number) {
    console.log(`[ui-preview] Skipping: ${resolved.skipReason ?? "no matching PR"}`);
    return;
  }

  const prNumber = pr.number;
  console.log(`[ui-preview] Evaluating PR #${prNumber} (sha ${headSha.slice(0, 12)}, run #${runId})`);

  const prFiles = await gh.paginate(`/repos/${repository}/pulls/${prNumber}/files`);
  const changedFiles = prFiles
    .map((f) => f?.filename)
    .filter((f) => typeof f === "string");

  const filterDecision = shouldPublishPreview({
    changedFiles,
    labels: pr.labels ?? [],
  });
  if (!filterDecision.shouldPublish) {
    console.log(
      `[ui-preview] Skipping PR #${prNumber}: no UI paths touched (${changedFiles.length} files) and no "${UI_PREVIEW_LABEL}" label.`,
    );
    return;
  }
  console.log(
    `[ui-preview] PR #${prNumber} matched preview filter (${filterDecision.reason}; ${filterDecision.matchedPaths.length} UI path(s)).`,
  );

  // Locate the uploaded screenshot artifact on the triggering CI run.
  const { data: artifactsResp } = await gh.requestJson(
    `/repos/${repository}/actions/runs/${runId}/artifacts?name=${encodeURIComponent(artifactName)}&per_page=100`,
  );
  const artifacts = Array.isArray(artifactsResp?.artifacts)
    ? artifactsResp.artifacts.filter(
        (/** @type {{ name?: string; expired?: boolean }} */ a) =>
          a?.name === artifactName && a?.expired === false,
      )
    : [];

  if (artifacts.length === 0) {
    console.log(
      `[ui-preview] Skipping PR #${prNumber}: artifact "${artifactName}" not found or expired on run #${runId}.`,
    );
    return;
  }

  // Pick newest artifact if multiple run attempts exist.
  artifacts.sort(
    (/** @type {{ id?: number }} */ a, /** @type {{ id?: number }} */ b) =>
      Number(b.id ?? 0) - Number(a.id ?? 0),
  );
  const artifact = artifacts[0];
  if (Number(artifact.size_in_bytes ?? 0) > MAX_ARTIFACT_ZIP_BYTES) {
    throw new Error(
      `Artifact "${artifactName}" exceeds max zip cap (${artifact.size_in_bytes} > ${MAX_ARTIFACT_ZIP_BYTES} bytes)`,
    );
  }

  const zipBuffer = await gh.downloadArtifactZip(artifact.archive_download_url);
  const extractDir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-mux-ui-preview-shots-"));
  try {
    const zipResult = extractSafePngsFromZip(zipBuffer, extractDir);
    const validated = collectValidatedScreenshots(extractDir);
    const allRejected = [...zipResult.skipped, ...validated.rejected];

    for (const r of allRejected) {
      console.warn(`[ui-preview] Rejected artifact entry "${r.name}": ${r.reason}`);
    }

    if (validated.accepted.length === 0) {
      console.log(
        `[ui-preview] Skipping PR #${prNumber}: zero valid PNG screenshots after validation (${allRejected.length} rejected).`,
      );
      return;
    }

    const openPrNumbers = await listOpenPullRequestNumbers({ gh, repository });
    if (openPrNumbers === null) {
      console.warn("[ui-preview] Could not list open PRs; keeping every other PR's folder this time.");
    }

    const remoteUrl = `https://github.com/${repository}.git`;
    const published = await publishToPreviewBranch({
      remoteUrl,
      previewBranch,
      prNumber,
      headSha,
      screenshots: validated.accepted,
      openPrNumbers,
      token,
    });
    console.log(
      `[ui-preview] Published ${validated.accepted.length} screenshot(s) (${validated.totalBytes} bytes) to ${previewBranch}@${published.commitSha.slice(0, 12)} (${published.assetDir}) in ${published.attempts} attempt(s).`,
    );

    const section = renderPreviewSection({
      repository,
      prNumber,
      headSha,
      previewBranch,
      runId,
      runUrl,
      runConclusion,
      screenshots: validated.accepted,
      rejected: allRejected,
    });

    const commentResult = await upsertPullRequestComment({
      gh,
      repository,
      prNumber,
      sectionContent: section,
    });
    console.log(
      `[ui-preview] ${commentResult.action === "created" ? "Created" : "Updated"} sticky PR comment #${commentResult.commentId} on PR #${prNumber}.`,
    );
  } finally {
    fs.rmSync(extractDir, { recursive: true, force: true });
  }
}

const isEntrypoint =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  main().catch((err) => {
    console.error(`[ui-preview] Fatal error: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
