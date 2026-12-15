import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  discoverMarkdownCommands,
  extractBodyDescription,
  formatCommandText,
  normalizeCommandName,
  parseMarkdownFrontmatter,
  readMarkdownHead,
} from "../server/harness/kit/markdown-commands.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(prefix = "paseo-mux-kit-md-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("kit/markdown-commands", () => {
  it("contains zero harness names anywhere in source (code, strings, or comments)", async () => {
    const kitPath = fileURLToPath(new URL("../server/harness/kit/markdown-commands.ts", import.meta.url));
    const source = await readFile(kitPath, "utf8");
    const forbidden = /(?:^|[^a-z0-9])(?:pi|agy)(?:$|[^a-z0-9])|claude|codex|antigravity/i;
    expect(source).not.toMatch(forbidden);
  });

  describe("parseMarkdownFrontmatter", () => {
    it("supports strict-line, line-trimmed, and prefix-scan fence modes", () => {
      const emptyFm = "---\n---\nBody line";
      expect(parseMarkdownFrontmatter(emptyFm, { fenceMode: "strict-line" })).toEqual({
        body: emptyFm,
        bodyStartLine: 0,
      });
      expect(parseMarkdownFrontmatter(emptyFm, { fenceMode: "prefix-scan" })).toEqual({
        body: emptyFm,
        bodyStartLine: 0,
      });
      expect(parseMarkdownFrontmatter(emptyFm, { fenceMode: "line-trimmed", readDisableSlashCommand: true })).toEqual({
        disableSlashCommand: false,
        body: "Body line",
        bodyStartLine: 2,
      });

      const trailingFence = "---\r\nname: demo\r\n---extra\r\nAfter";
      expect(parseMarkdownFrontmatter(trailingFence, { fenceMode: "prefix-scan" })).toEqual({
        name: "demo",
        body: "After",
        bodyStartLine: 3,
      });
      expect(parseMarkdownFrontmatter(trailingFence, { fenceMode: "strict-line" }).name).toBeUndefined();
      expect(parseMarkdownFrontmatter(trailingFence, { fenceMode: "line-trimmed" }).name).toBeUndefined();
    });

    it("supports trimLines, blockScalars, strictQuotes, emptyOverwrites, argumentHint precedence, and disableSlashCommand", () => {
      const doc = [
        "---",
        "name: outer",
        "nested:",
        "  name: inner",
        "description: |-",
        "  line one",
        "",
        "  line two",
        "argument-hint: <first>",
        "argument_hint: <second>",
        "disable-slash-command: yes",
        "---",
        "Body",
      ].join("\n");

      expect(
        parseMarkdownFrontmatter(doc, {
          trimLines: true,
          blockScalars: "none",
          argumentHintKeys: ["argument-hint", "argument_hint"],
          argumentHintPrecedence: "last-line",
        }),
      ).toEqual({
        name: "inner",
        description: "|-",
        argumentHint: "<second>",
        body: "Body",
        bodyStartLine: 12,
      });

      expect(
        parseMarkdownFrontmatter(doc, {
          blockScalars: "stop-on-blank",
          argumentHintKeys: ["argument-hint", "argument_hint"],
          argumentHintPrecedence: "key-priority",
          readDisableSlashCommand: true,
        }),
      ).toEqual({
        name: "outer",
        description: "line one",
        argumentHint: "<first>",
        disableSlashCommand: true,
        body: "Body",
        bodyStartLine: 12,
      });

      expect(
        parseMarkdownFrontmatter(doc, {
          blockScalars: "allow-blank",
          readDisableSlashCommand: true,
        }),
      ).toEqual({
        name: "outer",
        description: "line one  line two",
        argumentHint: "<first>",
        disableSlashCommand: true,
        body: "Body",
        bodyStartLine: 12,
      });

      expect(parseMarkdownFrontmatter("---\ndescription: \"\n---\n", { strictQuotes: true }).description).toBe("\"");
      expect(parseMarkdownFrontmatter("---\ndescription: \"\n---\n", { strictQuotes: false }).description).toBeUndefined();

      expect(
        parseMarkdownFrontmatter("---\ndescription: keep\ndescription: \"\"\n---\n", { emptyOverwrites: false }).description,
      ).toBe("keep");
      expect(
        parseMarkdownFrontmatter("---\ndescription: keep\ndescription: \"\"\n---\n", { emptyOverwrites: true }).description,
      ).toBeUndefined();
    });
  });

  describe("extractBodyDescription, formatCommandText, and normalizeCommandName", () => {
    it("extracts body description with heading, hr, and code-fence policies", () => {
      const body = "\n---\n###\n## Title line\n```sh\necho hi\n";
      expect(extractBodyDescription(body, { headings: "strip", skipHorizontalRule: true })).toBe("Title line");
      expect(extractBodyDescription(body, { headings: "skip", skipHorizontalRule: true, skipCodeFence: true })).toBe("echo hi");
      expect(extractBodyDescription(body, { headings: "skip", skipHorizontalRule: false })).toBe("---");
    });

    it("formats and truncates text accurately", () => {
      expect(formatCommandText("hello   world", { maxChars: 20, collapseWhitespace: true })).toBe("hello world");
      expect(formatCommandText("abcdef", { maxChars: 4 })).toBe("abcd");
      expect(formatCommandText("abc   def", { maxChars: 5, ellipsis: "…", collapseWhitespace: true, trimBeforeEllipsis: true })).toBe("abc…");
      expect(formatCommandText("abc def", { maxChars: 5, ellipsis: "…", trimBeforeEllipsis: false })).toBe("abc …");
    });

    it("normalizes and validates command names", () => {
      expect(normalizeCommandName("  ///foo:bar_1  ")).toBe("foo:bar_1");
      expect(normalizeCommandName("a/b")).toBeNull();
      expect(normalizeCommandName("a/b", /^[A-Za-z0-9/]+$/)).toBe("a/b");
      expect(normalizeCommandName(undefined)).toBeNull();
    });
  });

  describe("readMarkdownHead", () => {
    it("reads regular and empty files, enforces byte head caps and maxFileBytes UTF-16 char slicing", async () => {
      const dir = await makeTempDir();
      const emptyPath = join(dir, "empty.md");
      const regularPath = join(dir, "regular.md");
      const utf8Path = join(dir, "utf8.md");

      await writeFile(emptyPath, "");
      await writeFile(regularPath, "0123456789abcdef");
      // Each CJK char is 3 bytes in UTF-8, 1 code unit in UTF-16.
      await writeFile(utf8Path, "你好世界测试内容");

      expect(await readMarkdownHead(emptyPath)).toBe("");
      expect(await readMarkdownHead(join(dir, "missing.md"))).toBeNull();
      expect(await readMarkdownHead(regularPath, { maxReadBytes: 6 })).toBe("012345");

      // maxFileBytes mode: rejects if file > maxFileBytes; otherwise slices by UTF-16 chars.
      expect(await readMarkdownHead(utf8Path, { maxReadBytes: 4, maxFileBytes: 10 })).toBeNull();
      expect(await readMarkdownHead(utf8Path, { maxReadBytes: 4, maxFileBytes: 64 })).toBe("你好世界");
    });

    it("rejects symlinks, directories, and non-regular files (FIFO) without blocking", async () => {
      const dir = await makeTempDir();
      const target = join(dir, "real.md");
      const link = join(dir, "link.md");
      const subDir = join(dir, "sub");
      await writeFile(target, "secret");
      await symlink(target, link);
      await mkdir(subDir);

      expect(await readMarkdownHead(link)).toBeNull();
      expect(await readMarkdownHead(subDir)).toBeNull();

      if (process.platform !== "win32") {
        const fifo = join(dir, "pipe.md");
        await execFileAsync("mkfifo", [fifo]);
        expect(await readMarkdownHead(fifo)).toBeNull();
      }
    });
  });

  describe("discoverMarkdownCommands", () => {
    it("supports flat-md with case-insensitive extension, merge policies, and scope-aware formatting", async () => {
      const dir = await makeTempDir();
      const rootA = join(dir, "a");
      const rootB = join(dir, "b");
      await mkdir(rootA, { recursive: true });
      await mkdir(rootB, { recursive: true });

      await writeFile(join(rootA, "BUILD.MD"), "---\ndescription: Root A build\n---\n");
      await writeFile(join(rootA, "builtin.md"), "---\ndescription: Should not replace\n---\n");
      await writeFile(join(rootB, "build.md"), "---\ndescription: Root B build\n---\n");
      await writeFile(join(rootB, "builtin.md"), "---\ndescription: Still blocked\n---\n");

      const commands = await discoverMarkdownCommands({
        builtins: [{ name: "builtin", description: "Core", kind: "command" }],
        roots: [
          {
            dir: rootA,
            layout: "flat-md",
            kind: "command",
            merge: "keep-existing",
            fallbackDescription: ({ name }) => `Fallback ${name}`,
          },
          {
            dir: rootB,
            layout: "flat-md",
            kind: "command",
            merge: "overwrite-non-builtin",
            fallbackDescription: ({ name }) => `Fallback ${name}`,
          },
        ],
        caseInsensitiveExtension: true,
        dedupCase: "insensitive",
      });

      expect(commands).toEqual([
        { name: "builtin", description: "Core", kind: "command" },
        { name: "build", description: "Root B build", kind: "command", effect: "turn" },
      ]);
    });
  });
});
