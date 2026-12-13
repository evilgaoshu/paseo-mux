import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { drainNoNetworkViolations, isUnixSocketTarget } from "./setup-no-network.js";

// The runtime guard from `test/setup-no-network.ts` (registered in vitest.config.ts) must block outbound network
// calls in unit tests and leave Unix-socket IPC alone.

afterEach(() => {
  drainNoNetworkViolations();
});

describe("unit-test runtime network guard", () => {
  it("classifies Socket#connect targets", () => {
    expect(isUnixSocketTarget(["/tmp/x.sock"])).toBe(true);
    expect(isUnixSocketTarget([{ path: "/tmp/x.sock" }])).toBe(true);
    expect(isUnixSocketTarget([[{ path: "/tmp/x.sock" }, null]])).toBe(true);
    expect(isUnixSocketTarget([443, "example.com"])).toBe(false);
    expect(isUnixSocketTarget(["443"])).toBe(false);
    expect(isUnixSocketTarget([{ host: "example.com", port: 443 }])).toBe(false);
    expect(isUnixSocketTarget([{ path: "", port: 1 }])).toBe(false);
  });

  it("blocks TCP connections and records them even when the error is swallowed", () => {
    expect(() => net.connect({ host: "127.0.0.1", port: 9 })).toThrow(/no-network/);
    expect(() => net.createConnection(9, "127.0.0.1")).toThrow(/no-network/);
    try {
      net.connect(9);
    } catch {
      // Plugin code often swallows errors; afterEach in the setup file still fails the test.
    }
    expect(drainNoNetworkViolations()).toHaveLength(3);
  });

  it("blocks http(s), fetch and DNS", async () => {
    expect(() => http.get("http://example.com")).toThrow(/no-network/);
    expect(() => https.request("https://example.com")).toThrow(/no-network/);
    expect(() => dns.lookup("example.com", () => undefined)).toThrow(/no-network/);
    await expect(dns.promises.lookup("example.com")).rejects.toThrow(/no-network/);
    await expect(fetch("https://example.com")).rejects.toThrow(/no-network/);
    expect(drainNoNetworkViolations()).toHaveLength(5);
  });

  it("allows Unix-socket connections", async () => {
    const socket = net.connect({ path: "/nonexistent/paseo-mux-no-network-test.sock" });
    const error = await new Promise<NodeJS.ErrnoException>((resolve) => socket.once("error", resolve));
    expect(error.code).toBe("ENOENT");
    expect(drainNoNetworkViolations()).toEqual([]);
  });
});
