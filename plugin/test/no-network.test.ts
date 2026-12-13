import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// Hard constraint (AGENTS.md): the plugin makes no network requests of its own. It talks to local backends, CLIs,
// the Pi companion socket and files on disk. This test scans every source file that ships and runs on a user's
// machine for network APIs. `test/setup-no-network.ts` adds a runtime guard for the unit tests.
//
// Not covered: subprocesses (tmux, rex, agent CLIs, the Python hook script embedded as a string in
// `scripts/install-tmux-hooks.mjs`) and identifiers passed to `connect()` whose value is only known at run time.

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const SOURCE = /\.(?:[cm]?[jt]s|tsx|jsx)$/;
const DECLARATION = /\.d\.[cm]?ts$/;

const RUNTIME_ROOTS = ["index.server.ts", "index.client.tsx", "server", "shared", "client", "harness-extension"];

/** Scripts a user runs (setup guide, uninstall). They ship with the plugin and are scanned. */
const USER_SCRIPTS = ["scripts/install-tmux-hooks.mjs", "scripts/uninstall-hooks.mjs", "scripts/install-pi-companion.mjs"];

/** Development and CI scripts: never run on a user's machine by the plugin or the setup guide. Not scanned. */
const DEV_SCRIPTS: Record<string, string> = {
  "scripts/bench-agy-hook.mjs": "local micro-benchmark for agy hook POSIX sh fast-exit vs python3 latency",
  "scripts/capture-tui-fixtures.mjs": "records TUI fixtures; serves a throwaway 127.0.0.1 HTTP stub to the agent CLIs",
  "scripts/nightly-real-cli-check.mjs": "nightly CI canary",
  "scripts/read-compat.mjs": "CI helper that prints pinned upstream versions",
  "scripts/record-rex-fixtures.mjs": "records Rex golden fixtures",
  "scripts/sync-companion-source.mjs": "dev-time code generation",
  "scripts/typecheck-e2e-frontend.mjs": "dev/CI typecheck wrapper",
};

/** Modules whose only purpose is network I/O (or that can reach the network). Never allowed. */
const FORBIDDEN_MODULES = new Set([
  "http",
  "https",
  "http2",
  "tls",
  "dgram",
  "dns",
  "dns/promises",
  "undici",
  "node-fetch",
  "cross-fetch",
  "isomorphic-fetch",
  "axios",
  "got",
  "ws",
  "socket.io-client",
]);

/**
 * Files allowed to import `node:net`, each for local Unix-socket IPC only. Object literals they pass to
 * `connect`/`createConnection`/`listen` must name a `path` and no `port`/`host` (checked below). Keep this list
 * exact: an entry whose file no longer imports `node:net` fails the test.
 */
const NET_ALLOWED: Record<string, string> = {
  "server/herdr-core/rpc.ts": "herdr-core JSON-RPC over its local Unix socket",
  "server/herdr-core/observer.ts": "herdr-core event stream over its local Unix socket",
  "server/herdr-core/transport.ts": "type-only Socket import for the Unix-socket transport",
  "server/harness/pi/input.ts": "Pi input companion Unix socket (client side)",
  "harness-extension/pi.ts": "Pi input companion Unix socket (server side, inside Pi)",
  "server/hook-decision-server.ts": "synchronous hook approval decisions over local 0600 Unix domain socket",
};

const GLOBAL_NETWORK_CONSTRUCTORS = new Set(["WebSocket", "XMLHttpRequest", "EventSource"]);
const GLOBAL_OBJECTS = new Set(["globalThis", "window", "self", "global"]);
const SOCKET_CALLS = new Set(["connect", "createConnection", "listen"]);

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return walk(full);
    return SOURCE.test(entry.name) && !DECLARATION.test(entry.name) ? [full] : [];
  });
}

function scannedFiles(): string[] {
  const files = RUNTIME_ROOTS.flatMap((root) => {
    const full = join(ROOT, root);
    return SOURCE.test(root) ? [full] : walk(full);
  });
  return [...files, ...USER_SCRIPTS.map((file) => join(ROOT, file))];
}

function moduleName(specifier: string): string {
  return specifier.replace(/^node:/, "");
}

function scriptKind(file: string): ts.ScriptKind {
  if (file.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (/\.[cm]?js$/.test(file)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function bindingNames(name: ts.BindingName): string[] {
  if (ts.isIdentifier(name)) return [name.text];
  return name.elements.flatMap((element) => (ts.isOmittedExpression(element) ? [] : bindingNames(element.name)));
}

function declaresName(statements: readonly ts.Statement[], name: string): boolean {
  return statements.some((statement) => {
    if (ts.isVariableStatement(statement)) {
      return statement.declarationList.declarations.some((decl) => bindingNames(decl.name).includes(name));
    }
    if (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) return statement.name?.text === name;
    return false;
  });
}

/** True when `name` at `node` resolves to a local declaration (a parameter or a variable named `fetch`, say). */
function isShadowed(node: ts.Node, name: string): boolean {
  for (let current = node.parent; current; current = current.parent) {
    if (ts.isFunctionLike(current) && current.parameters.some((param) => bindingNames(param.name).includes(name))) {
      return true;
    }
    if ((ts.isBlock(current) || ts.isSourceFile(current) || ts.isModuleBlock(current)) && declaresName(current.statements, name)) {
      return true;
    }
    if (ts.isCatchClause(current) && current.variableDeclaration && bindingNames(current.variableDeclaration.name).includes(name)) {
      return true;
    }
  }
  return false;
}

function calleeName(expression: ts.Expression): string | null {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  return null;
}

function isGlobalReference(expression: ts.Expression, name: string): boolean {
  if (ts.isIdentifier(expression)) return expression.text === name && !isShadowed(expression, name);
  return (
    ts.isPropertyAccessExpression(expression) &&
    expression.name.text === name &&
    ts.isIdentifier(expression.expression) &&
    GLOBAL_OBJECTS.has(expression.expression.text)
  );
}

function objectHasProperty(literal: ts.ObjectLiteralExpression, name: string): boolean {
  return literal.properties.some((prop) => {
    const key = prop.name;
    if (!key) return false;
    return (ts.isIdentifier(key) || ts.isStringLiteral(key)) && key.text === name;
  });
}

interface NetworkFinding {
  line: number;
  what: string;
}

/** Network APIs used by one source file. `netAllowed` permits importing `node:net` for Unix-socket IPC. */
function findNetworkUses(fileName: string, text: string, netAllowed: boolean): NetworkFinding[] {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, scriptKind(fileName));
  const findings: NetworkFinding[] = [];
  const report = (node: ts.Node, what: string) => {
    findings.push({ line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, what });
  };
  const checkSpecifier = (node: ts.Node, specifier: string) => {
    const name = moduleName(specifier);
    if (FORBIDDEN_MODULES.has(name)) report(node, `imports ${specifier}`);
    else if (name === "net" && !netAllowed) report(node, `imports ${specifier} (not in NET_ALLOWED)`);
    else if (/^(?:https?|wss?):/i.test(specifier)) report(node, `imports from URL ${specifier}`);
  };

  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      checkSpecifier(node, node.moduleSpecifier.text);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const expr = node.moduleReference.expression;
      if (ts.isStringLiteral(expr)) checkSpecifier(node, expr.text);
    } else if (ts.isCallExpression(node)) {
      const [first] = node.arguments;
      const isImportCall = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === "require";
      if ((isImportCall || isRequire) && first && ts.isStringLiteralLike(first)) checkSpecifier(node, first.text);
      if (isGlobalReference(node.expression, "fetch")) report(node, "calls global fetch()");
      if (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "sendBeacon") {
        report(node, "calls navigator.sendBeacon()");
      }
      const callee = calleeName(node.expression);
      if (callee && SOCKET_CALLS.has(callee) && first) {
        if (ts.isNumericLiteral(first)) report(node, `${callee}() with a TCP port`);
        if (ts.isObjectLiteralExpression(first) && (objectHasProperty(first, "port") || objectHasProperty(first, "host"))) {
          report(node, `${callee}() with a host/port`);
        }
      }
    } else if (ts.isNewExpression(node)) {
      for (const name of GLOBAL_NETWORK_CONSTRUCTORS) {
        if (isGlobalReference(node.expression, name)) report(node, `new ${name}()`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return findings;
}

function importsNet(text: string, fileName: string): boolean {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, scriptKind(fileName));
  return source.statements.some(
    (statement) =>
      ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier) && moduleName(statement.moduleSpecifier.text) === "net",
  );
}

describe("no network requests of its own (AGENTS.md hard constraint)", () => {
  it("detects network APIs and ignores local names that shadow them", () => {
    const uses = (text: string, netAllowed = false) => findNetworkUses("sample.ts", text, netAllowed).map((f) => f.what);
    expect(uses(`await fetch("https://example.com");`)).toEqual(["calls global fetch()"]);
    expect(uses(`globalThis.fetch("/x");`)).toEqual(["calls global fetch()"]);
    expect(uses(`function run(fetch: () => void) { fetch(); }`)).toEqual([]);
    expect(uses(`const fetch = () => 1; fetch();`)).toEqual([]);
    expect(uses(`query.refetch();`)).toEqual([]);
    expect(uses(`import https from "node:https";`)).toEqual(["imports node:https"]);
    expect(uses(`import { request } from "http";`)).toEqual(["imports http"]);
    expect(uses(`const dns = await import("node:dns");`)).toEqual(["imports node:dns"]);
    expect(uses(`const ws = require("ws");`)).toEqual(["imports ws"]);
    expect(uses(`export { lookup } from "node:dns/promises";`)).toEqual(["imports node:dns/promises"]);
    expect(uses(`import net from "node:net";`)).toEqual(["imports node:net (not in NET_ALLOWED)"]);
    expect(uses(`import net from "node:net"; net.connect({ path: sock });`, true)).toEqual([]);
    expect(uses(`import net from "node:net"; net.connect({ host: "a", port: 443 });`, true)).toEqual([
      "connect() with a host/port",
    ]);
    expect(uses(`import net from "node:net"; net.createConnection(443, "a");`, true)).toEqual([
      "createConnection() with a TCP port",
    ]);
    expect(uses(`server.listen(0, "127.0.0.1");`)).toEqual(["listen() with a TCP port"]);
    expect(uses(`new WebSocket("wss://x");`)).toEqual(["new WebSocket()"]);
    expect(uses(`new window.XMLHttpRequest();`)).toEqual(["new XMLHttpRequest()"]);
    expect(uses(`navigator.sendBeacon("/x", body);`)).toEqual(["calls navigator.sendBeacon()"]);
  });

  it("no shipped source file uses a network API", () => {
    const files = scannedFiles();
    expect(files.length).toBeGreaterThan(100);
    const offenders = files.flatMap((file) => {
      const rel = relative(ROOT, file).split("\\").join("/");
      return findNetworkUses(rel, readFileSync(file, "utf8"), rel in NET_ALLOWED).map((f) => `${rel}:${f.line} ${f.what}`);
    });
    expect(offenders).toEqual([]);
  });

  it("every NET_ALLOWED entry still imports node:net", () => {
    const stale = Object.keys(NET_ALLOWED).filter((rel) => !importsNet(readFileSync(join(ROOT, rel), "utf8"), rel));
    expect(stale).toEqual([]);
  });

  it("every script under scripts/ is classified as a user script or a dev script", () => {
    const scripts = readdirSync(join(ROOT, "scripts"))
      .filter((name) => SOURCE.test(name))
      .map((name) => `scripts/${name}`);
    const unclassified = scripts.filter((rel) => !USER_SCRIPTS.includes(rel) && !(rel in DEV_SCRIPTS));
    expect(unclassified).toEqual([]);
    const missing = [...USER_SCRIPTS, ...Object.keys(DEV_SCRIPTS)].filter((rel) => !scripts.includes(rel));
    expect(missing).toEqual([]);
  });
});
