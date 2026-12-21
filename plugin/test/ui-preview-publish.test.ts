import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
  COMMENT_MARKER_BEGIN,
  COMMENT_MARKER_END,
  classifyScreenshotGroup,
  collectValidatedScreenshots,
  computeCrc32,
  escapeHtml,
  extractSafePngsFromZip,
  findStickyComment,
  isSafePngFilename,
  isSameRepoPullRequest,
  isUiPath,
  listOpenPullRequestNumbers,
  publishToPreviewBranch,
  renderPreviewSection,
  resolveTargetPullRequest,
  shouldPublishPreview,
  upsertPullRequestComment,
  upsertStickyCommentBody,
  validatePngBuffer,
} from "../../.github/ui-preview/publish.mjs";

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function makePngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(computeCrc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function makeValidPng(
  width: number,
  height: number,
  opts: { bitDepth?: number; colorType?: number; paddingBytes?: number } = {},
): Buffer {
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = opts.bitDepth ?? 8;
  ihdrData[9] = opts.colorType ?? 6;
  ihdrData[10] = 0; // compression
  ihdrData[11] = 0; // filter
  ihdrData[12] = 0; // interlace

  const ihdr = makePngChunk("IHDR", ihdrData);
  const idatPayload = opts.paddingBytes ? Buffer.alloc(opts.paddingBytes, 0x41) : Buffer.from([0x78, 0x9c, 0x03, 0x00, 0x00, 0x00, 0x00, 0x01]);
  const idat = makePngChunk("IDAT", idatPayload);
  const iend = makePngChunk("IEND", Buffer.alloc(0));
  return Buffer.concat([PNG_SIG, ihdr, idat, iend]);
}

interface ZipSpecEntry {
  name: string;
  data: Buffer;
  method?: 0 | 8;
  unixMode?: number;
  corruptCrc?: boolean;
  overrideUncompressedSize?: number;
}

function makeZipBuffer(entries: ZipSpecEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const method = entry.method ?? 8;
    const compressed = method === 8 ? zlib.deflateRawSync(entry.data) : entry.data;
    const crc = entry.corruptCrc ? (computeCrc32(entry.data) ^ 0xdeadbeef) >>> 0 : computeCrc32(entry.data);
    const uncompressedSize = entry.overrideUncompressedSize ?? entry.data.length;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(compressed.length, 18);
    lfh.writeUInt32LE(uncompressedSize, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    localParts.push(lfh, nameBuf, compressed);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE((3 << 8) | 20, 4); // Unix
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(compressed.length, 20);
    cdh.writeUInt32LE(uncompressedSize, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    const unixMode = entry.unixMode ?? 0o100644;
    cdh.writeUInt32LE((unixMode << 16) >>> 0, 38);
    cdh.writeUInt32LE(offset, 42);

    cdParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + compressed.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function gitBare(bareRepo: string, args: string[]): string {
  return execFileSync("git", ["--git-dir", bareRepo, ...args], { encoding: "utf8" }).trim();
}

function branchCommitCount(bareRepo: string): number {
  return Number(gitBare(bareRepo, ["rev-list", "--count", "refs/heads/ui-previews"]));
}

function branchTip(bareRepo: string): string {
  return gitBare(bareRepo, ["rev-parse", "refs/heads/ui-previews"]);
}

function branchFiles(bareRepo: string): string[] {
  return gitBare(bareRepo, ["ls-tree", "-r", "--name-only", "refs/heads/ui-previews"]).split("\n").sort();
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("PNG header + IHDR validation", () => {
  it("accepts valid PNG buffers and parses width/height accurately", () => {
    const desktop = makeValidPng(1280, 800);
    expect(validatePngBuffer(desktop)).toEqual({
      ok: true,
      width: 1280,
      height: 800,
      bytes: desktop.length,
    });

    const mobile = makeValidPng(390, 844);
    expect(validatePngBuffer(mobile)).toEqual({
      ok: true,
      width: 390,
      height: 844,
      bytes: mobile.length,
    });
  });

  it("rejects fake .png files containing non-PNG bytes", () => {
    const html = Buffer.from("<html><body><script>alert(1)</script></body></html>", "utf8");
    const res = validatePngBuffer(html);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toContain("PNG magic header");
  });

  it("rejects empty and truncated PNG buffers", () => {
    const empty = validatePngBuffer(Buffer.alloc(0));
    expect(empty.ok).toBe(false);

    const truncated = validatePngBuffer(makeValidPng(100, 100).subarray(0, 24));
    expect(truncated.ok).toBe(false);
    if (!truncated.ok) expect(truncated.reason).toContain("truncated");
  });

  it("rejects PNG with invalid IHDR chunk type, length, dimensions, or CRC", () => {
    // Out-of-bounds width (0 and 8193)
    expect(validatePngBuffer(makeValidPng(0, 100)).ok).toBe(false);
    expect(validatePngBuffer(makeValidPng(8193, 100)).ok).toBe(false);
    expect(validatePngBuffer(makeValidPng(100, 0)).ok).toBe(false);
    expect(validatePngBuffer(makeValidPng(100, 9000)).ok).toBe(false);

    // Invalid bitDepth/colorType combo (colorType=2 does not allow bitDepth=1)
    expect(validatePngBuffer(makeValidPng(100, 100, { colorType: 2, bitDepth: 1 })).ok).toBe(false);

    // Corrupted IHDR CRC-32
    const badCrc = Buffer.from(makeValidPng(100, 100));
    badCrc[32] ^= 0xff;
    const crcRes = validatePngBuffer(badCrc);
    expect(crcRes.ok).toBe(false);
    if (!crcRes.ok) expect(crcRes.reason).toContain("CRC-32");

    // Wrong chunk type after PNG signature
    const wrongChunk = Buffer.concat([PNG_SIG, makePngChunk("tEXt", Buffer.alloc(13))]);
    const typeRes = validatePngBuffer(wrongChunk);
    expect(typeRes.ok).toBe(false);
    if (!typeRes.ok) expect(typeRes.reason).toContain("IHDR");
  });

  it("rejects oversized PNG buffers", () => {
    const big = makeValidPng(1280, 800, { paddingBytes: 2048 });
    const res = validatePngBuffer(big, { maxBytes: 1024 });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toContain("exceeds max file size");
  });
});

describe("filename allowlist & directory validation hardening", () => {
  it("enforces strict safe filename allowlist", () => {
    expect(isSafePngFilename("03-overview-1280.png")).toBe(true);
    expect(isSafePngFilename("06_mobile.390.png")).toBe(true);

    // Path traversal, slashes, hidden files, control chars, wrong extension, overlong
    expect(isSafePngFilename("../evil.png")).toBe(false);
    expect(isSafePngFilename("a..b.png")).toBe(false);
    expect(isSafePngFilename("sub/shot.png")).toBe(false);
    expect(isSafePngFilename("sub\\shot.png")).toBe(false);
    expect(isSafePngFilename(".hidden.png")).toBe(false);
    expect(isSafePngFilename("shot with space.png")).toBe(false);
    expect(isSafePngFilename("shot\n.png")).toBe(false);
    expect(isSafePngFilename("shot.svg")).toBe(false);
    expect(isSafePngFilename(`${"a".repeat(121)}.png`)).toBe(false);
  });

  it("rejects symlinks, subdirectories, fake PNGs, oversized files, and enforces count/total caps", () => {
    const dir = makeTempDir("ui-preview-dir-");
    const outsideDir = makeTempDir("ui-preview-outside-");

    // Valid desktop & mobile PNGs (out of order on disk)
    fs.writeFileSync(path.join(dir, "08-new-sheet-390.png"), makeValidPng(390, 844));
    fs.writeFileSync(path.join(dir, "03-overview-1280.png"), makeValidPng(1280, 800));
    // Retina 2x mobile screenshot (780px wide, named with -393)
    fs.writeFileSync(path.join(dir, "09-mobile-393.png"), makeValidPng(780, 1688));

    // Symlink to a valid PNG outside the dir
    const outsidePng = path.join(outsideDir, "secret.png");
    fs.writeFileSync(outsidePng, makeValidPng(100, 100));
    fs.symlinkSync(outsidePng, path.join(dir, "01-symlink.png"));

    // Subdirectory named like a PNG
    fs.mkdirSync(path.join(dir, "02-subdir.png"));

    // Fake PNG
    fs.writeFileSync(path.join(dir, "04-fake.png"), "not a real png file");

    // Bad filename
    fs.writeFileSync(path.join(dir, "bad..name.png"), makeValidPng(100, 100));

    // Oversized file (when maxBytes=512)
    fs.writeFileSync(path.join(dir, "05-oversized.png"), makeValidPng(1280, 800, { paddingBytes: 1024 }));

    const result = collectValidatedScreenshots(dir, { maxBytes: 512, maxCount: 2 });

    // Sorted deterministically: 03-overview-1280.png and 08-new-sheet-390.png accepted; 09-mobile-393.png capped
    expect(result.accepted.map((s) => s.name)).toEqual([
      "03-overview-1280.png",
      "08-new-sheet-390.png",
    ]);
    expect(result.accepted.map((s) => s.group)).toEqual(["desktop", "mobile"]);

    const rejectedByName = new Map(result.rejected.map((r) => [r.name, r.reason]));
    expect(rejectedByName.get("01-symlink.png")).toContain("symlink");
    expect(rejectedByName.get("02-subdir.png")).toContain("not a regular file");
    expect(rejectedByName.get("04-fake.png")).toContain("PNG magic header");
    expect(rejectedByName.get("05-oversized.png")).toContain("exceeds max file size");
    expect(rejectedByName.get("bad..name.png")).toContain("disallowed filename");
    expect(rejectedByName.get("09-mobile-393.png")).toContain("max screenshot count");

    // Verify retina mobile filename classification explicitly
    expect(classifyScreenshotGroup("09-mobile-393.png", 780)).toBe("mobile");
    expect(classifyScreenshotGroup("10-sheet-412.png", 824)).toBe("mobile");
    expect(classifyScreenshotGroup("custom-narrow.png", 390)).toBe("mobile");
    expect(classifyScreenshotGroup("custom-wide.png", 1280)).toBe("desktop");
  });

  it("enforces total byte budget across valid PNGs", () => {
    const dir = makeTempDir("ui-preview-budget-");
    const png1 = makeValidPng(100, 100, { paddingBytes: 200 });
    const png2 = makeValidPng(100, 100, { paddingBytes: 200 });
    fs.writeFileSync(path.join(dir, "01-a.png"), png1);
    fs.writeFileSync(path.join(dir, "02-b.png"), png2);

    const res = collectValidatedScreenshots(dir, {
      maxBytes: 1000,
      maxTotalBytes: png1.length + 10,
    });
    expect(res.accepted.map((s) => s.name)).toEqual(["01-a.png"]);
    expect(res.rejected).toEqual([
      { name: "02-b.png", reason: expect.stringContaining("total size budget") },
    ]);
  });
});

describe("safe pure-Node ZIP extraction", () => {
  it("extracts valid stored & deflated PNGs while rejecting symlinks, traversal, bad CRC, fake PNGs, and zip bombs", () => {
    const outDir = makeTempDir("ui-preview-zip-");
    const valid1 = makeValidPng(1280, 800);
    const valid2 = makeValidPng(390, 844);
    // Zip-bomb style entry: claims small uncompressed size in CD but inflates past maxBytes
    const hugeZeros = Buffer.alloc(4096, 0);

    const zipBuf = makeZipBuffer([
      { name: "02-mobile-390.png", data: valid2, method: 8 },
      { name: "01-desktop-1280.png", data: valid1, method: 0 },
      { name: "../escape.png", data: valid1, method: 8 },
      { name: "nested/shot.png", data: valid1, method: 8 },
      { name: "symlink.png", data: Buffer.from("/etc/passwd"), method: 0, unixMode: 0o120777 },
      { name: "bad-crc.png", data: valid1, method: 8, corruptCrc: true },
      { name: "fake.png", data: Buffer.from("not a png at all, definitely fake bytes"), method: 8 },
      { name: "bomb.png", data: hugeZeros, method: 8, overrideUncompressedSize: 100 },
    ]);

    const res = extractSafePngsFromZip(zipBuf, outDir, { maxBytes: 1024 });
    expect(res.extracted).toEqual(["01-desktop-1280.png", "02-mobile-390.png"]);

    const skippedMap = new Map(res.skipped.map((s) => [s.name, s.reason]));
    expect(skippedMap.get("../escape.png")).toContain("disallowed filename");
    expect(skippedMap.get("nested/shot.png")).toContain("disallowed filename");
    expect(skippedMap.get("symlink.png")).toContain("symlink");
    expect(skippedMap.get("bad-crc.png")).toContain("CRC-32");
    expect(skippedMap.get("fake.png")).toContain("PNG magic header");
    expect(skippedMap.get("bomb.png")).toContain("decompression failed");

    // Extracted files on disk pass full directory validation cleanly
    const collected = collectValidatedScreenshots(outDir);
    expect(collected.accepted.map((s) => s.name)).toEqual([
      "01-desktop-1280.png",
      "02-mobile-390.png",
    ]);
    expect(collected.rejected).toEqual([]);
  });
});

describe("UI PR file-path detection and label override", () => {
  it("matches all configured UI paths and rejects backend/docs-only paths", () => {
    expect(isUiPath("plugin/client/components/PaneSheet.tsx")).toBe(true);
    expect(isUiPath("plugin/index.client.tsx")).toBe(true);
    expect(isUiPath("plugin/shared/types.ts")).toBe(true);
    expect(isUiPath("plugin/test/frontend-e2e.integration.ts")).toBe(true);
    expect(isUiPath("plugin/test/e2e-frontend/README.md")).toBe(true);
    expect(isUiPath(".github/ui-preview/publish.mjs")).toBe(true);
    expect(isUiPath(".github/workflows/ui-preview-publish.yml")).toBe(true);

    expect(isUiPath("plugin/server/rpc.ts")).toBe(false);
    expect(isUiPath("plugin/index.server.ts")).toBe(false);
    expect(isUiPath("README.md")).toBe(false);
    expect(isUiPath(".github/workflows/ci.yml")).toBe(false);
  });

  it("publishes on UI file changes, skips non-UI PRs, and honors ui-preview label override", () => {
    const uiChange = shouldPublishPreview({
      changedFiles: ["plugin/server/rpc.ts", "plugin/client/MuxOverview.tsx"],
      labels: [],
    });
    expect(uiChange.shouldPublish).toBe(true);
    expect(uiChange.reason).toBe("ui-paths");
    expect(uiChange.matchedPaths).toEqual(["plugin/client/MuxOverview.tsx"]);

    const serverOnly = shouldPublishPreview({
      changedFiles: ["plugin/server/rpc.ts", "docs/ARCHITECTURE.md"],
      labels: [{ name: "bug" }],
    });
    expect(serverOnly.shouldPublish).toBe(false);

    const labelOverride = shouldPublishPreview({
      changedFiles: ["plugin/server/rpc.ts"],
      labels: [{ name: " UI-Preview " }],
    });
    expect(labelOverride.shouldPublish).toBe(true);
    expect(labelOverride.reason).toBe("label:ui-preview");
    expect(labelOverride.hasLabel).toBe(true);
  });
});

describe("same-repo vs fork PR guard", () => {
  it("allows open same-repo PRs (case-insensitive) and rejects forks, closed PRs, and deleted head repos", () => {
    const sameRepo = {
      number: 220,
      state: "open",
      head: { sha: "abcdef1234567890", repo: { full_name: "EvilGaoshu/paseo-mux", fork: false } },
      base: { repo: { full_name: "evilgaoshu/paseo-mux" } },
    };
    expect(isSameRepoPullRequest(sameRepo, "evilgaoshu/paseo-mux")).toEqual({ ok: true });

    const forkPr = {
      ...sameRepo,
      head: { sha: "abcdef1234567890", repo: { full_name: "attacker/paseo-mux", fork: true } },
    };
    const forkCheck = isSameRepoPullRequest(forkPr, "evilgaoshu/paseo-mux");
    expect(forkCheck.ok).toBe(false);
    if (!forkCheck.ok) expect(forkCheck.reason).toContain("fork");

    const mismatchedRepo = {
      ...sameRepo,
      head: { sha: "abcdef1234567890", repo: { full_name: "other-org/paseo-mux", fork: false } },
    };
    expect(isSameRepoPullRequest(mismatchedRepo, "evilgaoshu/paseo-mux").ok).toBe(false);

    const deletedHead = {
      ...sameRepo,
      head: { sha: "abcdef1234567890", repo: null },
    };
    expect(isSameRepoPullRequest(deletedHead, "evilgaoshu/paseo-mux").ok).toBe(false);

    const closedPr = { ...sameRepo, state: "closed" };
    expect(isSameRepoPullRequest(closedPr, "evilgaoshu/paseo-mux").ok).toBe(false);
  });

  it("falls back to commits/{sha}/pulls when workflow_run.pull_requests is empty", async () => {
    const headSha = "1111222233334444555566667777888899990000";
    const calls: string[] = [];
    const fakeGh = {
      requestJson: async (apiPath: string) => {
        calls.push(apiPath);
        return { status: 200, data: {}, headers: new Headers() };
      },
      paginate: async (apiPath: string) => {
        calls.push(apiPath);
        return [
          {
            number: 55,
            state: "open",
            head: { sha: headSha, repo: { full_name: "attacker/paseo-mux", fork: true } },
            base: { repo: { full_name: "evilgaoshu/paseo-mux" } },
          },
          {
            number: 56,
            state: "open",
            head: { sha: headSha, repo: { full_name: "evilgaoshu/paseo-mux", fork: false } },
            base: { repo: { full_name: "evilgaoshu/paseo-mux" } },
          },
        ];
      },
      downloadArtifactZip: async () => Buffer.alloc(0),
    };

    const res = await resolveTargetPullRequest({
      gh: fakeGh,
      repository: "evilgaoshu/paseo-mux",
      headSha,
      candidatePrNumbers: [],
    });
    expect(res.pr?.number).toBe(56);
    expect(calls).toEqual([`/repos/evilgaoshu/paseo-mux/commits/${headSha}/pulls`]);
  });
});

describe("sticky comment marker upsert and markdown/HTML escaping", () => {
  it("creates, updates in-place, and preserves surrounding text", () => {
    const created = upsertStickyCommentBody("", "FIRST");
    expect(created).toBe(`${COMMENT_MARKER_BEGIN}\nFIRST\n${COMMENT_MARKER_END}`);

    const updated = upsertStickyCommentBody(created, "SECOND");
    expect(updated).toBe(`${COMMENT_MARKER_BEGIN}\nSECOND\n${COMMENT_MARKER_END}`);

    const surrounded = `Maintainer note above.\n\n${created}\n\nMaintainer note below.`;
    const updatedSurrounded = upsertStickyCommentBody(surrounded, "THIRD");
    expect(updatedSurrounded).toBe(
      `Maintainer note above.\n\n${COMMENT_MARKER_BEGIN}\nTHIRD\n${COMMENT_MARKER_END}\n\nMaintainer note below.`,
    );

    const appended = upsertStickyCommentBody("Existing comment without markers.", "FOURTH");
    expect(appended).toBe(
      `Existing comment without markers.\n\n${COMMENT_MARKER_BEGIN}\nFOURTH\n${COMMENT_MARKER_END}`,
    );
  });

  it("creates when no sticky comment exists and patches in-place when one exists", async () => {
    const comments: Array<{ id: number; body: string }> = [
      { id: 10, body: "unrelated reviewer comment" },
    ];
    const requests: Array<{ method: string; path: string; body?: unknown }> = [];
    const fakeGh = {
      paginate: async () => comments,
      requestJson: async (apiPath: string, opts: { method?: string; body?: unknown } = {}) => {
        const method = opts.method ?? "GET";
        requests.push({ method, path: apiPath, body: opts.body });
        if (method === "POST") {
          const created = { id: 99, body: (opts.body as { body: string }).body };
          comments.push(created);
          return { status: 201, data: created, headers: new Headers() };
        }
        if (method === "PATCH") {
          const existing = comments.find((c) => c.id === 99)!;
          existing.body = (opts.body as { body: string }).body;
          return { status: 200, data: existing, headers: new Headers() };
        }
        return { status: 200, data: null, headers: new Headers() };
      },
      downloadArtifactZip: async () => Buffer.alloc(0),
    };

    const first = await upsertPullRequestComment({
      gh: fakeGh,
      repository: "evilgaoshu/paseo-mux",
      prNumber: 42,
      sectionContent: "RUN 1",
    });
    expect(first).toEqual({ action: "created", commentId: 99 });
    expect(findStickyComment(comments)?.id).toBe(99);

    const second = await upsertPullRequestComment({
      gh: fakeGh,
      repository: "evilgaoshu/paseo-mux",
      prNumber: 42,
      sectionContent: "RUN 2",
    });
    expect(second).toEqual({ action: "updated", commentId: 99 });
    expect(comments).toHaveLength(2); // still no duplicate comments!
    expect(comments[1].body).toContain("RUN 2");
    expect(comments[1].body).not.toContain("RUN 1");
    expect(requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      "POST /repos/evilgaoshu/paseo-mux/issues/42/comments",
      "PATCH /repos/evilgaoshu/paseo-mux/issues/comments/99",
    ]);
  });

  it("renders grouped Desktop and Mobile screenshots and escapes HTML payloads", () => {
    expect(escapeHtml(`<img src="x" onerror='alert(1)&'>`)).toBe(
      "&lt;img src=&quot;x&quot; onerror=&#39;alert(1)&amp;&#39;&gt;",
    );

    const section = renderPreviewSection({
      repository: "evilgaoshu/paseo-mux",
      prNumber: 215,
      headSha: "abcdef1234567890abcdef1234567890abcdef12",
      previewBranch: "ui-previews",
      runId: 123456789,
      runUrl: "https://github.com/evilgaoshu/paseo-mux/actions/runs/123456789",
      runConclusion: "success",
      screenshots: [
        { name: "03-overview-1280.png", width: 1280, height: 800, group: "desktop" },
        { name: "06-overview-390.png", width: 390, height: 844, group: "mobile" },
        { name: "07-pane-sheet-412.png", width: 412, height: 915, group: "mobile" },
      ],
      rejected: [
        { name: `<script>alert("xss")</script>.png`, reason: `disallowed <filename> & "quote"` },
      ],
    });

    expect(section).toContain("#### Desktop");
    expect(section).toContain("#### Mobile");
    expect(section).toContain("1 desktop, 2 mobile");
    // Branch-path URLs: the branch is force-pushed as one parentless commit per publish, so an
    // older commit SHA would stop resolving.
    expect(section).toContain("https://raw.githubusercontent.com/evilgaoshu/paseo-mux/ui-previews/pr-215/abcdef123456/03-overview-1280.png");
    expect(section).toContain("https://raw.githubusercontent.com/evilgaoshu/paseo-mux/ui-previews/pr-215/abcdef123456/06-overview-390.png");
    expect(section).toContain("1280&times;800");
    expect(section).toContain("390&times;844");
    expect(section).toContain("412&times;915");
    expect(section).not.toContain("<script>");
    expect(section).toContain("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;.png");
  });
});

// These cases run dozens of real `git` subprocesses; on macOS runners they take 3.5–5+ s, past vitest's
// default 5 s timeout (#540).
const REAL_GIT_TEST_TIMEOUT_MS = 20_000;

describe("orphan branch publishing and stale SHA pruning (real local bare git repo)", () => {
  it("creates orphan ui-previews branch, prunes older SHAs for the same PR, preserves other PRs, and retries on push race", async () => {
    const bareRepo = makeTempDir("ui-preview-bare-");
    execFileSync("git", ["init", "-q", "--bare", bareRepo]);

    const pngA = makeValidPng(1280, 800);
    const pngB = makeValidPng(390, 844);

    // 1. First publish creates orphan branch with PR #42 sha1
    const first = await publishToPreviewBranch({
      remoteUrl: bareRepo,
      previewBranch: "ui-previews",
      prNumber: 42,
      headSha: "111111111111aaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      screenshots: [{ name: "03-overview-1280.png", buffer: pngA }],
    });
    expect(first.assetDir).toBe("pr-42/111111111111");
    expect(first.attempts).toBe(1);

    // Confirm orphan branch has root commit (zero parents)
    const parents = execFileSync("git", ["--git-dir", bareRepo, "rev-list", "--parents", "-n", "1", first.commitSha], {
      encoding: "utf8",
    }).trim().split(" ");
    expect(parents).toHaveLength(1);

    // 2. Publish PR #99 concurrently so we verify it is preserved
    await publishToPreviewBranch({
      remoteUrl: bareRepo,
      previewBranch: "ui-previews",
      prNumber: 99,
      headSha: "999999999999bbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      screenshots: [{ name: "06-overview-390.png", buffer: pngB }],
    });

    // 3. Publish PR #42 sha2 AND simulate a concurrent push race on attempt 1!
    let injectedRace = false;
    const second = await publishToPreviewBranch({
      remoteUrl: bareRepo,
      previewBranch: "ui-previews",
      prNumber: 42,
      headSha: "222222222222cccccccccccccccccccccccccccc",
      screenshots: [{ name: "06-overview-390.png", buffer: pngB }],
      onBeforePush: async (attempt: number) => {
        if (attempt === 1 && !injectedRace) {
          injectedRace = true;
          // Push another PR commit to bareRepo before attempt 1 pushes, forcing a non-fast-forward rejection.
          await publishToPreviewBranch({
            remoteUrl: bareRepo,
            previewBranch: "ui-previews",
            prNumber: 100,
            headSha: "aaaaaaaabbbbcccccccccccccccccccccccccccc",
            screenshots: [{ name: "03-overview-1280.png", buffer: pngA }],
          });
        }
      },
    });
    expect(second.attempts).toBe(2);
    expect(second.assetDir).toBe("pr-42/222222222222");

    // Verify tree contents on ui-previews:
    // - pr-42/111111111111/ is pruned!
    // - pr-42/222222222222/06-overview-390.png exists!
    // - pr-99/999999999999/06-overview-390.png and pr-100/aaaaaaaabbbb/03-overview-1280.png are preserved!
    const treeFiles = execFileSync(
      "git",
      ["--git-dir", bareRepo, "ls-tree", "-r", "--name-only", "refs/heads/ui-previews"],
      { encoding: "utf8" },
    )
      .trim()
      .split("\n")
      .sort();

    expect(treeFiles).toEqual([
      "README.md",
      "pr-100/aaaaaaaabbbb/03-overview-1280.png",
      "pr-42/222222222222/06-overview-390.png",
      "pr-99/999999999999/06-overview-390.png",
    ]);
    expect(branchCommitCount(bareRepo)).toBe(1);
    expect(branchTip(bareRepo)).toBe(second.commitSha);
  }, REAL_GIT_TEST_TIMEOUT_MS);

  it("collapses existing history to one parentless commit and drops folders of PRs that are no longer open", async () => {
    const bareRepo = makeTempDir("ui-preview-bare-");
    execFileSync("git", ["init", "-q", "--bare", bareRepo]);
    const png = makeValidPng(1280, 800);
    const shot = (name: string) => [{ name, buffer: png }];

    // Seed the branch with several PRs. Each publish must leave exactly one commit behind.
    for (const [prNumber, headSha] of [
      [7, "777777777777aaaaaaaaaaaaaaaaaaaaaaaaaaaa"],
      [8, "888888888888aaaaaaaaaaaaaaaaaaaaaaaaaaaa"],
      [9, "999999999999aaaaaaaaaaaaaaaaaaaaaaaaaaaa"],
    ] as const) {
      await publishToPreviewBranch({
        remoteUrl: bareRepo,
        prNumber,
        headSha,
        screenshots: shot("03-overview-1280.png"),
      });
      expect(branchCommitCount(bareRepo)).toBe(1);
    }

    // Simulate the pre-fix branch: a tip with a parent (accumulated history).
    const work = makeTempDir("ui-preview-legacy-");
    execFileSync("git", ["clone", "-q", "--branch", "ui-previews", bareRepo, work]);
    execFileSync("git", ["-C", work, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "legacy"]);
    execFileSync("git", ["-C", work, "push", "-q", "origin", "ui-previews"]);
    expect(branchCommitCount(bareRepo)).toBe(2);

    // Open-PR list unavailable (null): keep every other folder, but still collapse history.
    await publishToPreviewBranch({
      remoteUrl: bareRepo,
      prNumber: 8,
      headSha: "888888888888bbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      screenshots: shot("06-overview-390.png"),
      openPrNumbers: null,
    });
    expect(branchCommitCount(bareRepo)).toBe(1);
    expect(branchFiles(bareRepo)).toEqual([
      "README.md",
      "pr-7/777777777777/03-overview-1280.png",
      "pr-8/888888888888/06-overview-390.png",
      "pr-9/999999999999/03-overview-1280.png",
    ]);

    // PR #7 closed: its folder goes; the publishing PR is kept even if missing from the list.
    const published = await publishToPreviewBranch({
      remoteUrl: bareRepo,
      prNumber: 8,
      headSha: "888888888888cccccccccccccccccccccccccccc",
      screenshots: shot("06-overview-390.png"),
      openPrNumbers: new Set([9]),
    });
    expect(branchCommitCount(bareRepo)).toBe(1);
    expect(branchTip(bareRepo)).toBe(published.commitSha);
    expect(branchFiles(bareRepo)).toEqual([
      "README.md",
      "pr-8/888888888888/06-overview-390.png",
      "pr-9/999999999999/03-overview-1280.png",
    ]);
  }, REAL_GIT_TEST_TIMEOUT_MS);
});

describe("open PR listing for closed-PR pruning", () => {
  const gh = (paginate: (apiPath: string) => Promise<unknown[]>) => ({
    paginate,
    requestJson: async () => ({ status: 200, data: null, headers: new Headers() }),
    downloadArtifactZip: async () => Buffer.alloc(0),
  });

  it("returns open PR numbers, and null (keep everything) on errors or malformed entries", async () => {
    const paths: string[] = [];
    const ok = await listOpenPullRequestNumbers({
      gh: gh(async (apiPath) => {
        paths.push(apiPath);
        return [{ number: 3, state: "open" }, { number: 5, state: "open" }];
      }),
      repository: "evilgaoshu/paseo-mux",
    });
    expect(ok).toEqual(new Set([3, 5]));
    expect(paths).toEqual(["/repos/evilgaoshu/paseo-mux/pulls?state=open"]);

    const failing = await listOpenPullRequestNumbers({
      gh: gh(async () => {
        throw new Error("GitHub API GET failed (502)");
      }),
      repository: "evilgaoshu/paseo-mux",
    });
    expect(failing).toBeNull();

    const malformed = await listOpenPullRequestNumbers({
      gh: gh(async () => [{ number: 3, state: "open" }, { state: "open" }]),
      repository: "evilgaoshu/paseo-mux",
    });
    expect(malformed).toBeNull();
  });
});

describe("Stage-2 workflow security invariants", () => {
  it("keeps top-level permissions empty, checks out default branch sparse .github/ui-preview with persist-credentials: false, and guards forks", () => {
    const workflowPath = path.resolve(
      process.cwd(),
      "..",
      ".github",
      "workflows",
      "ui-preview-publish.yml",
    );
    const raw = fs.readFileSync(workflowPath, "utf8");

    expect(raw).toMatch(/^permissions:\s*\{\s*\}\s*$/m);
    expect(raw).toContain("workflow_run:");
    expect(raw).toContain('workflows: ["CI"]');
    expect(raw).toMatch(/ref:\s*\$\{\{\s*github\.event\.repository\.default_branch\s*\}\}/);
    expect(raw).toContain("sparse-checkout:");
    expect(raw).toContain(".github/ui-preview");
    expect(raw).toContain("persist-credentials: false");
    expect(raw).toContain("head_repository.full_name == github.repository");
    expect(raw).toContain("head_repository.fork == false");
    // Never check out PR head SHA or branch in Stage 2
    expect(raw).not.toContain("head_sha");
    expect(raw).not.toContain("head_branch");
  });
});
