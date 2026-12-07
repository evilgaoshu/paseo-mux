import { describe, expect, it, vi } from "vitest";
import { BackendError } from "../server/backend/types.js";
import { resolveTarget } from "../server/herdr/target.js";

const base = { XDG_CONFIG_HOME: "/cfg" };
const none = { herdrSocketPath: "", herdrSession: "" };
const errno = (code: string) => Object.assign(new Error(code), { code });

describe("resolveTarget", () => {
  it("setting path wins over everything and never auto-starts", () => {
    const t = resolveTarget({ herdrSocketPath: "/x.sock", herdrSession: "paseo" }, { ...base, HERDR_SOCKET_PATH: "/e.sock", HERDR_SESSION: "env" });
    expect(t).toMatchObject({ socketPath: "/x.sock", source: "settingPath", herdrSession: null, autoStart: false });
    expect(t.autoStartDisabledReason).toMatch(/settings/);
  });
  it("env path beats session setting", () => {
    const t = resolveTarget({ ...none, herdrSession: "paseo" }, { ...base, HERDR_SOCKET_PATH: "/cfg/herdr/sessions/foo/herdr.sock" });
    expect(t).toMatchObject({ socketPath: "/cfg/herdr/sessions/foo/herdr.sock", source: "envPath", herdrSession: "foo", autoStart: false });
    expect(t.autoStartDisabledReason).toMatch(/HERDR_SOCKET_PATH/);
  });
  it("session setting auto-starts and beats HERDR_SESSION", () => {
    const t = resolveTarget({ ...none, herdrSession: "paseo" }, { ...base, HERDR_SESSION: "env" });
    expect(t).toEqual({ socketPath: "/cfg/herdr/sessions/paseo/herdr.sock", herdrSession: "paseo", source: "settingSession", autoStart: true, autoStartDisabledReason: null });
  });
  it("session setting named default is the default session and connect-only", () => {
    const t = resolveTarget({ ...none, herdrSession: "default" }, { ...base, HERDR_SESSION: "env" });
    expect(t).toMatchObject({ socketPath: "/cfg/herdr/herdr.sock", herdrSession: null, source: "settingSession", autoStart: false });
    expect(t.autoStartDisabledReason).toMatch(/default/);
  });
  it("env session is connect-only", () => {
    const t = resolveTarget(none, { ...base, HERDR_SESSION: "env" });
    expect(t).toMatchObject({ socketPath: "/cfg/herdr/sessions/env/herdr.sock", herdrSession: "env", source: "envSession", autoStart: false });
    expect(t.autoStartDisabledReason).toMatch(/HERDR_SESSION/);
  });
  it("falls back to the default session", () => {
    expect(resolveTarget(none, base)).toMatchObject({ socketPath: "/cfg/herdr/herdr.sock", herdrSession: null, source: "default", autoStart: false });
  });
});
