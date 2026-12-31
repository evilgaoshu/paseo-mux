import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { describe, expect, it } from "vitest";
import {
  MUX_BIND_OPTION,
  MUX_METADATA_KEY,
  MUX_METADATA_VERSION,
  muxAgentMetadataSchema,
  type MuxAgentMetadata,
} from "../shared/contracts.js";
import { MUX_BIND_OPTION as MODEL_MUX_BIND_OPTION } from "../shared/model.js";

describe("external plugin contracts", () => {
  it("locks down the metadata key, schema version, and MUX_BIND_OPTION re-export", () => {
    expect(MUX_METADATA_KEY).toBe("mux");
    expect(MUX_METADATA_VERSION).toBe(1);
    expect(MUX_BIND_OPTION).toBe("muxBind");
    expect(MUX_BIND_OPTION).toBe(MODEL_MUX_BIND_OPTION);
  });

  it("locks down the exact agent.metadata.mux field set, enum values, and sessionRef shape", () => {
    expect(Object.keys(muxAgentMetadataSchema.shape)).toEqual([
      "version",
      "backend",
      "terminalId",
      "paneId",
      "workspaceId",
      "harness",
      "outcome",
      "sessionRef",
      "canConfigureModel",
      "canConfigureThinking",
      "terminalOverlay",
      "backgroundShellCount",
      "backgroundTaskCount",
      "goalStatus",
    ]);
    expect(muxAgentMetadataSchema.shape.version.value).toBe(1);
    expect(muxAgentMetadataSchema.shape.backend.options).toEqual(["herdr-core", "rex", "tmux"]);
    expect(muxAgentMetadataSchema.shape.outcome.options).toEqual(["active", "readonly"]);
    expect(Object.keys(muxAgentMetadataSchema.shape.sessionRef.unwrap().shape)).toEqual(["kind", "value"]);
    expect(muxAgentMetadataSchema.shape.canConfigureModel.isOptional()).toBe(true);
    expect(muxAgentMetadataSchema.shape.canConfigureThinking.isOptional()).toBe(true);
    expect(muxAgentMetadataSchema.shape.terminalOverlay.isOptional()).toBe(true);
    expect(muxAgentMetadataSchema.shape.terminalOverlay.unwrap().options).toEqual(["closed", "open", "unknown"]);
    expect(muxAgentMetadataSchema.shape.backgroundShellCount.isOptional()).toBe(true);
    expect(muxAgentMetadataSchema.shape.backgroundShellCount.isNullable()).toBe(true);
    expect(muxAgentMetadataSchema.shape.backgroundTaskCount.isOptional()).toBe(true);
    expect(muxAgentMetadataSchema.shape.backgroundTaskCount.isNullable()).toBe(true);
  });

  it("accepts valid active and readonly payloads (including nullable and optional fields) and fits JsonValue", () => {
    const active = {
      version: 1,
      backend: "herdr-core",
      terminalId: "hc:t1",
      paneId: "p1",
      workspaceId: "ws1",
      harness: "claude",
      outcome: "active",
      sessionRef: { kind: "claude-session-id", value: "sess-123" },
      canConfigureModel: false,
      terminalOverlay: "open",
    } as const satisfies MuxAgentMetadata;
    const activeLivePi = {
      version: 1,
      backend: "tmux",
      terminalId: "tmux:%2",
      paneId: "tmux:%2",
      workspaceId: "tmux:ws:$0",
      harness: "pi",
      outcome: "active",
      sessionRef: { kind: "path", value: "/tmp/pi.jsonl" },
      canConfigureModel: true,
    } as const satisfies MuxAgentMetadata;
    // Older-server payload omitting optional `canConfigureModel` still parses cleanly.
    const readonlyNullable = {
      version: 1,
      backend: "tmux",
      terminalId: "tmux:%1",
      paneId: null,
      workspaceId: null,
      harness: "generic",
      outcome: "readonly",
      sessionRef: null,
    } as const satisfies MuxAgentMetadata;
    const rexActive = {
      version: 1,
      backend: "rex",
      terminalId: "rex:pane-9",
      paneId: "pane-9",
      workspaceId: "rex-ws",
      harness: "codex",
      outcome: "active",
      sessionRef: { kind: "codex-thread-id", value: "thr-9" },
      canConfigureModel: false,
      terminalOverlay: "open",
    } as const satisfies MuxAgentMetadata;

    const jsonCheck: JsonValue = active;
    const jsonCheckLivePi: JsonValue = activeLivePi;
    const jsonCheckLegacy: JsonValue = readonlyNullable;
    expect(jsonCheck).toEqual(active);
    expect(jsonCheckLivePi).toEqual(activeLivePi);
    expect(jsonCheckLegacy).toEqual(readonlyNullable);
    expect(muxAgentMetadataSchema.parse(active)).toEqual(active);
    expect(muxAgentMetadataSchema.parse(activeLivePi)).toEqual(activeLivePi);
    expect(muxAgentMetadataSchema.parse(readonlyNullable)).toEqual(readonlyNullable);
    expect(muxAgentMetadataSchema.parse(rexActive)).toEqual(rexActive);
  });

  it("rejects mismatched version, unknown backend/outcome, missing fields, or malformed sessionRef", () => {
    const base: MuxAgentMetadata = {
      version: 1,
      backend: "tmux",
      terminalId: "tmux:%1",
      paneId: "%1",
      workspaceId: "main",
      harness: "claude",
      outcome: "active",
      sessionRef: { kind: "claude-session-id", value: "abc" },
    };

    expect(muxAgentMetadataSchema.safeParse({ ...base, version: 2 }).success).toBe(false);
    expect(muxAgentMetadataSchema.safeParse({ ...base, version: "1" }).success).toBe(false);
    expect(muxAgentMetadataSchema.safeParse({ ...base, backend: "screen" }).success).toBe(false);
    expect(muxAgentMetadataSchema.safeParse({ ...base, outcome: "frozen" }).success).toBe(false);
    expect(muxAgentMetadataSchema.safeParse({ ...base, sessionRef: { kind: "k" } }).success).toBe(false);
    expect(muxAgentMetadataSchema.safeParse({ ...base, sessionRef: "abc" }).success).toBe(false);
    expect(muxAgentMetadataSchema.safeParse({ ...base, canConfigureModel: "yes" }).success).toBe(false);
    expect(muxAgentMetadataSchema.safeParse({ ...base, canConfigureModel: null }).success).toBe(false);
    expect(muxAgentMetadataSchema.safeParse({ ...base, canConfigureThinking: "yes" }).success).toBe(false);
    expect(muxAgentMetadataSchema.safeParse({ ...base, canConfigureThinking: null }).success).toBe(false);
    expect(muxAgentMetadataSchema.safeParse({ ...base, terminalOverlay: "maybe" }).success).toBe(false);
    expect(muxAgentMetadataSchema.safeParse({ ...base, terminalOverlay: null }).success).toBe(false);
    const { terminalId: _missing, ...withoutTerminalId } = base;
    expect(muxAgentMetadataSchema.safeParse(withoutTerminalId).success).toBe(false);
  });
});
