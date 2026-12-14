import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { runFrontendTypecheck } from "../../scripts/typecheck-e2e-frontend.mjs";

const PLUGIN_DIR = fileURLToPath(new URL("..", import.meta.url));

function loadProgramFiles(configName: string): { fileNames: string[]; programFiles: string[] } {
  const configPath = join(PLUGIN_DIR, configName);
  const read = ts.readConfigFile(configPath, ts.sys.readFile);
  if (read.error) {
    throw new Error(ts.flattenDiagnosticMessageText(read.error.messageText, "\n"));
  }
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, PLUGIN_DIR, undefined, configPath);
  if (parsed.errors.length > 0) {
    throw new Error(parsed.errors.map((err) => ts.flattenDiagnosticMessageText(err.messageText, "\n")).join("\n"));
  }
  const program = ts.createProgram({ rootNames: parsed.fileNames, options: parsed.options });
  return {
    fileNames: parsed.fileNames,
    programFiles: program.getSourceFiles().map((sf) => sf.fileName),
  };
}

describe("typecheck playwright boundary (#192)", () => {
  it("tsconfig.json excludes frontend E2E tests and pulls in neither playwright nor DOM lib types", () => {
    const { fileNames, programFiles } = loadProgramFiles("tsconfig.json");
    expect(fileNames.some((file) => file.endsWith("frontend-e2e.integration.ts"))).toBe(false);
    expect(fileNames.some((file) => file.includes("/test/e2e-frontend/"))).toBe(false);

    const playwrightFiles = programFiles.filter((file) => /\/node_modules\/playwright(?:-core)?\//.test(file));
    expect(playwrightFiles).toEqual([]);

    const domLibFiles = programFiles.filter((file) => /\/lib\.dom(?:\.iterable)?\.d\.ts$/.test(file));
    expect(domLibFiles).toEqual([]);
  }, 60_000);

  it("tsconfig.e2e-frontend.json includes frontend E2E tests with DOM libs", () => {
    const { fileNames, programFiles } = loadProgramFiles("tsconfig.e2e-frontend.json");
    expect(fileNames.some((file) => file.endsWith("test/frontend-e2e.integration.ts"))).toBe(true);
    expect(programFiles.some((file) => /\/lib\.dom\.d\.ts$/.test(file))).toBe(true);
    expect(programFiles.some((file) => /\/lib\.dom\.iterable\.d\.ts$/.test(file))).toBe(true);
  }, 60_000);

  it("typecheck-e2e-frontend.mjs runs tsc and propagates exit status when playwright is installed", () => {
    let ran = 0;
    const messages: string[] = [];
    const ok = runFrontendTypecheck({
      resolvePlaywright: () => "/fake/playwright/index.js",
      runTsc: () => {
        ran += 1;
        return 0;
      },
      env: {},
      stderr: (msg) => messages.push(msg),
    });
    expect(ok).toBe(0);
    expect(ran).toBe(1);
    expect(messages).toEqual([]);

    const failed = runFrontendTypecheck({
      resolvePlaywright: () => "/fake/playwright/index.js",
      runTsc: () => 2,
      env: {},
      stderr: (msg) => messages.push(msg),
    });
    expect(failed).toBe(2);
  });

  it("typecheck-e2e-frontend.mjs skips with notice locally when playwright is absent", () => {
    let ran = 0;
    const messages: string[] = [];
    const code = runFrontendTypecheck({
      resolvePlaywright: () => {
        throw new Error("Cannot find module 'playwright'");
      },
      runTsc: () => {
        ran += 1;
        return 0;
      },
      env: {},
      stderr: (msg) => messages.push(msg),
    });
    expect(code).toBe(0);
    expect(ran).toBe(0);
    expect(messages.join("")).toMatch(/skipping tsconfig\.e2e-frontend\.json.*playwright is not installed/i);
  });

  it("typecheck-e2e-frontend.mjs fails fast when playwright is absent under CI=true or PASEO_MUX_E2E_REQUIRED=1", () => {
    for (const env of [{ CI: "true" }, { PASEO_MUX_E2E_REQUIRED: "1" }]) {
      let ran = 0;
      const messages: string[] = [];
      const code = runFrontendTypecheck({
        resolvePlaywright: () => {
          throw new Error("Cannot find module 'playwright'");
        },
        runTsc: () => {
          ran += 1;
          return 0;
        },
        env,
        stderr: (msg) => messages.push(msg),
      });
      expect(code).toBe(1);
      expect(ran).toBe(0);
      expect(messages.join("")).toMatch(/playwright is not installed.*requires tsconfig\.e2e-frontend\.json/i);
    }
  });
});
