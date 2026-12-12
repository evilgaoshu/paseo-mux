import type { ProviderContent } from "@getpaseo/plugin/server/provider";
import { describe, expect, it } from "vitest";
import { findDisallowedControlChar } from "../server/backend/shell-quote.js";
import {
  isTextAttachment,
  MAX_ATTACHMENT_TEXT_CHARS,
  renderProviderContentAsText,
  sanitizeAttachmentText,
} from "../server/prompt-content.js";

describe("prompt-content structured attachment renderer", () => {
  it("renders forge_change_request with Paseo 0.21.1 parity across known, default, and unknown forges", () => {
    const gitlabMr: ProviderContent = {
      type: "forge_change_request",
      mimeType: "application/paseo-forge-change-request",
      forge: "gitlab",
      number: 17,
      title: "Support structured attachments",
      url: "https://gitlab.example.com/team/repo/-/merge_requests/17",
      projectPath: "team/repo",
      baseRefName: "main",
      headRefName: "feat/attachments",
      body: "Adds Paseo attachment rendering.",
    };
    expect(renderProviderContentAsText(gitlabMr)).toBe(
      [
        "GitLab MR !17: Support structured attachments",
        "https://gitlab.example.com/team/repo/-/merge_requests/17",
        "Project: team/repo",
        "Base: main",
        "Head: feat/attachments",
        "",
        "Adds Paseo attachment rendering.",
      ].join("\n"),
    );

    // Omitted forge defaults to GitHub per @getpaseo/protocol/messages; optional fields omitted when absent/null.
    const defaultForgePr: ProviderContent = {
      type: "forge_change_request",
      mimeType: "application/paseo-forge-change-request",
      number: 42,
      title: "Default forge PR",
      url: "https://github.com/org/repo/pull/42",
      baseRefName: null,
      headRefName: null,
      body: null,
    };
    expect(renderProviderContentAsText(defaultForgePr)).toBe(
      ["GitHub PR #42: Default forge PR", "https://github.com/org/repo/pull/42"].join("\n"),
    );

    const knownForges: Array<[string, string]> = [
      ["gitea", "Gitea PR #5: Title"],
      ["forgejo", "Forgejo PR #5: Title"],
      ["codeberg", "Codeberg PR #5: Title"],
      ["bitbucket", "bitbucket PR #5: Title"],
    ];
    for (const [forge, expectedHeader] of knownForges) {
      const rendered = renderProviderContentAsText({
        type: "forge_change_request",
        mimeType: "application/paseo-forge-change-request",
        forge,
        number: 5,
        title: "Title",
        url: `https://${forge}.example/org/repo/pulls/5`,
      });
      expect(rendered).toBe(`${expectedHeader}\nhttps://${forge}.example/org/repo/pulls/5`);
    }
  });

  it("renders legacy github_pr attachments", () => {
    const pr: ProviderContent = {
      type: "github_pr",
      mimeType: "application/github-pr",
      number: 194,
      title: "Handle structured ProviderContent",
      url: "https://github.com/evilgaoshu/paseo-mux/pull/194",
      baseRefName: "main",
      headRefName: "fix/issue-194",
      body: "Body line 1\nBody line 2",
    };
    expect(renderProviderContentAsText(pr)).toBe(
      [
        "GitHub PR #194: Handle structured ProviderContent",
        "https://github.com/evilgaoshu/paseo-mux/pull/194",
        "Base: main",
        "Head: fix/issue-194",
        "",
        "Body line 1",
        "Body line 2",
      ].join("\n"),
    );
  });

  it("renders forge_issue and legacy github_issue attachments", () => {
    const forgeIssue: ProviderContent = {
      type: "forge_issue",
      mimeType: "application/paseo-forge-issue",
      forge: "gitlab",
      number: 88,
      title: "Attachment rejected",
      url: "https://gitlab.example.com/group/proj/-/issues/88",
      projectPath: "group/proj",
      body: "Repro steps here.",
    };
    expect(renderProviderContentAsText(forgeIssue)).toBe(
      [
        "GitLab Issue #88: Attachment rejected",
        "https://gitlab.example.com/group/proj/-/issues/88",
        "Project: group/proj",
        "",
        "Repro steps here.",
      ].join("\n"),
    );

    const ghIssue: ProviderContent = {
      type: "github_issue",
      mimeType: "application/github-issue",
      number: 194,
      title: "Support structured attachments",
      url: "https://github.com/evilgaoshu/paseo-mux/issues/194",
      body: null,
    };
    expect(renderProviderContentAsText(ghIssue)).toBe(
      ["GitHub Issue #194: Support structured attachments", "https://github.com/evilgaoshu/paseo-mux/issues/194"].join(
        "\n",
      ),
    );
  });

  it("renders review attachments with hunks, padded line numbers, markers, and target indicator", () => {
    const review: ProviderContent = {
      type: "review",
      mimeType: "application/paseo-review",
      cwd: "/repo/paseo-mux",
      mode: "base",
      baseRef: "origin/main",
      comments: [
        {
          filePath: "plugin/server/prompt.ts",
          side: "new",
          lineNumber: 356,
          body: "Keep plain user text unsanitized.",
          context: {
            hunkHeader: "@@ -354,4 +354,6 @@",
            targetLine: {
              oldLineNumber: null,
              newLineNumber: 356,
              type: "add",
              content: "if (part.type === \"text\" && !isTextAttachment(part)) {",
            },
            lines: [
              { oldLineNumber: 8, newLineNumber: 8, type: "context", content: "for (const part of content) {" },
              { oldLineNumber: 9, newLineNumber: null, type: "remove", content: "if (part.type === \"text\") {" },
              {
                oldLineNumber: null,
                newLineNumber: 356,
                type: "add",
                content: "if (part.type === \"text\" && !isTextAttachment(part)) {",
              },
            ],
          },
        },
        {
          filePath: "plugin/server/prompt-content.ts",
          side: "old",
          lineNumber: 12,
          body: "Document the cap.",
          context: {
            hunkHeader: "@@ -10,2 +10,2 @@",
            targetLine: {
              oldLineNumber: 12,
              newLineNumber: 12,
              type: "context",
              content: "export const MAX = 10;",
            },
            lines: [{ oldLineNumber: 12, newLineNumber: 12, type: "context", content: "export const MAX = 10;" }],
          },
        },
      ],
    };

    expect(renderProviderContentAsText(review)).toBe(
      [
        "Paseo review attachment (base)",
        "CWD: /repo/paseo-mux",
        "Base: origin/main",
        "",
        "Comment 1: plugin/server/prompt.ts:new:356",
        "Keep plain user text unsanitized.",
        "@@ -354,4 +354,6 @@",
        "   8  8  for (const part of content) {",
        "   9  - -if (part.type === \"text\") {",
        ">  - 356 +if (part.type === \"text\" && !isTextAttachment(part)) {",
        "",
        "Comment 2: plugin/server/prompt-content.ts:old:12",
        "Document the cap.",
        "@@ -10,2 +10,2 @@",
        "> 12 12  export const MAX = 10;",
      ].join("\n"),
    );

    // Without baseRef, the Base: line is omitted.
    const noBaseReview: ProviderContent = {
      type: "review",
      mimeType: "application/paseo-review",
      cwd: "/repo",
      mode: "uncommitted",
      baseRef: null,
      comments: [],
    };
    expect(renderProviderContentAsText(noBaseReview)).toBe("Paseo review attachment (uncommitted)\nCWD: /repo");
  });

  it("distinguishes ProviderTextAttachment from plain user text and renders attached text", () => {
    const plain: ProviderContent = { type: "text", text: "Hello\x1b[31m" };
    const withMime: ProviderContent = {
      type: "text",
      mimeType: "text/plain",
      title: "Handoff",
      contextKind: "chat_history",
      text: "Prior turn\x1b[32m ok\x1b[0m",
    };
    const withExternal: ProviderContent = {
      type: "text",
      mimeType: "text/plain",
      title: null,
      text: "LIN-123 details\x0cpage 2",
      externalResource: {
        provider: "linear",
        providerLabel: "Linear",
        resourceType: "issue",
        id: "uuid-1",
        identifier: "LIN-123",
        title: "Fix bug",
        url: "https://linear.app/team/issue/LIN-123",
      },
    };

    expect(isTextAttachment(plain)).toBe(false);
    expect(isTextAttachment(withMime)).toBe(true);
    expect(isTextAttachment(withExternal)).toBe(true);

    expect(renderProviderContentAsText(plain)).toBeNull();
    expect(renderProviderContentAsText(withMime)).toBe("Prior turn ok");
    expect(renderProviderContentAsText(withExternal)).toBe("LIN-123 details\uFFFDpage 2");
  });

  it("returns null for image, uploaded_file, and unknown part types", () => {
    expect(renderProviderContentAsText({ type: "image", data: "AA==", mimeType: "image/png" })).toBeNull();
    expect(
      renderProviderContentAsText({
        type: "uploaded_file",
        id: "u1",
        fileName: "a.txt",
        mimeType: "text/plain",
        size: 1,
        path: "/tmp/a.txt",
      }),
    ).toBeNull();
    expect(renderProviderContentAsText({ type: "audio", data: "..." } as unknown as ProviderContent)).toBeNull();
  });

  it("sanitizes ANSI escapes, CRLF/CR, and C0/DEL control characters while keeping tabs and newlines", () => {
    const dirty =
      "\x1b]0;Window Title\x07\x1b[31mRed\x1b[0m\x1b[200~pasted\x1b[201~\r\n\tindented\rline2\x00\x03\x08\x0b\x0c\x1b\x7f";
    const cleaned = sanitizeAttachmentText(dirty);
    expect(cleaned).toBe("Redpasted\n\tindented\nline2\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD");
    expect(findDisallowedControlChar(cleaned)).toBeNull();

    // Every C0/DEL character passes findDisallowedControlChar after sanitization.
    let allC0AndDel = "";
    for (let cp = 0; cp <= 0x1f; cp += 1) {
      allC0AndDel += String.fromCharCode(cp);
    }
    allC0AndDel += "\x7f";
    expect(findDisallowedControlChar(sanitizeAttachmentText(allC0AndDel))).toBeNull();
  });

  it("caps oversized rendered attachments safely without splitting UTF-16 surrogate pairs", () => {
    expect(MAX_ATTACHMENT_TEXT_CHARS).toBe(128 * 1024);

    const atCap = "a".repeat(80);
    const exact = renderProviderContentAsText(
      { type: "text", mimeType: "text/plain", text: atCap },
      { maxChars: 80 },
    );
    expect(exact).toBe(atCap);

    const overCap = "a".repeat(120);
    const truncated = renderProviderContentAsText(
      { type: "text", mimeType: "text/plain", text: overCap },
      { maxChars: 80 },
    );
    expect(truncated).not.toBeNull();
    expect(truncated!.length).toBeLessThanOrEqual(80);
    expect(truncated!.endsWith("\n... [attachment truncated]")).toBe(true);
    expect(findDisallowedControlChar(truncated!)).toBeNull();

    // Place a 2-unit emoji ("🚀") so the budget cut lands squarely between its high and low surrogates.
    // TRUNCATION_NOTICE is 26 chars; maxChars=30 leaves budget=4 -> "abc" + high surrogate at index 3.
    const surrogateEdge = renderProviderContentAsText(
      { type: "text", mimeType: "text/plain", text: "abc🚀defghijklmnopqrstuvwxyz0123456789" },
      { maxChars: 30 },
    );
    expect(surrogateEdge).toBe("abc\n... [attachment truncated]");
    expect(surrogateEdge!.includes("\uD83D")).toBe(false);
  });
});
