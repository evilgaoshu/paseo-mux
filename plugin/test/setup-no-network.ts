import dgram from "node:dgram";
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import { afterEach } from "vitest";

// Runtime half of the "no network requests of its own" guard (static half: `test/no-network.test.ts`). Unit tests
// only: the e2e and smoke configs need loopback TCP for the daemon and Playwright. Unix-socket connections (herdr-core,
// Pi companion, test fakes) stay allowed. Subprocesses are not covered: their sockets never pass through this process.
//
// Every blocked call throws and is also recorded, because plugin code often swallows errors: `afterEach` fails the
// test that made the call even when the thrown error was caught.

// Kept on globalThis so the guard's own test can drain it even if it imports this module as a separate instance.
const VIOLATIONS = Symbol.for("paseo-mux.no-network.violations");
const store = globalThis as typeof globalThis & { [VIOLATIONS]?: string[] };
store[VIOLATIONS] ??= [];
const violations: string[] = store[VIOLATIONS];

function block(what: string): never {
  const error = new Error(`[no-network] ${what} is not allowed: the plugin makes no network requests of its own (AGENTS.md).`);
  violations.push(error.stack ?? error.message);
  throw error;
}

/** `Socket#connect` receives `(path)`, `(port, host)`, `(options)` or, from `net.connect`, one normalized args array. */
function isUnixSocketTarget(args: unknown[]): boolean {
  const normalized = Array.isArray(args[0]) ? (args[0] as unknown[]) : args;
  const [first] = normalized;
  if (typeof first === "string") return !/^\d+$/.test(first);
  if (first && typeof first === "object") {
    const options = first as { path?: unknown; port?: unknown };
    return typeof options.path === "string" && options.path.length > 0 && options.port === undefined;
  }
  return false;
}

const originalConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guardedConnect(this: net.Socket, ...args: unknown[]) {
  if (!isUnixSocketTarget(args)) block("a TCP connection (net/tls Socket#connect)");
  return (originalConnect as (...a: unknown[]) => net.Socket).apply(this, args);
} as typeof net.Socket.prototype.connect;

for (const [name, mod] of [
  ["http", http],
  ["https", https],
] as const) {
  mod.request = (() => block(`${name}.request()`)) as typeof mod.request;
  mod.get = (() => block(`${name}.get()`)) as typeof mod.get;
}

dns.lookup = (() => block("dns.lookup()")) as unknown as typeof dns.lookup;
dns.resolve = (() => block("dns.resolve()")) as unknown as typeof dns.resolve;
dns.promises.lookup = (async () => block("dns.promises.lookup()")) as typeof dns.promises.lookup;
dns.promises.resolve = (async () => block("dns.promises.resolve()")) as unknown as typeof dns.promises.resolve;
dgram.createSocket = (() => block("dgram.createSocket()")) as typeof dgram.createSocket;

// Make named ESM imports (`import { request } from "node:http"`) see the patched functions.
syncBuiltinESMExports();

if (typeof globalThis.fetch === "function") {
  globalThis.fetch = (async () => block("fetch()")) as typeof globalThis.fetch;
}

afterEach(() => {
  if (violations.length === 0) return;
  const report = violations.splice(0).join("\n\n");
  throw new Error(`This test made a network request:\n\n${report}`);
});

/** For the guard's own tests: clears and returns what was recorded so far. */
export function drainNoNetworkViolations(): string[] {
  return (store[VIOLATIONS] ?? []).splice(0);
}

export { isUnixSocketTarget };
