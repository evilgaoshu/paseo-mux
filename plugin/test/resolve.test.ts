import { describe, expect, it } from "vitest";
import { adapterAcceptsKind, createResolver } from "../server/harness/resolve.js";
import { makeFakeAdapter } from "./fake-harness.js";

describe("createResolver", () => {
  it("selects the adapter that claims the kind", () => {
    const first = makeFakeAdapter(undefined, { id: "a", nativeKinds: ["claude"] });
    const second = makeFakeAdapter(undefined, { id: "b", nativeKinds: ["fake"] });
    expect(createResolver([first, second]).select("fake")).toBe(second);
  });

  it.each([null, undefined, "", "claude", "opencode"])("selects nothing for unclaimed kind %j", (kind) => {
    expect(createResolver([makeFakeAdapter(undefined, { nativeKinds: ["fake"] })]).select(kind)).toBeNull();
  });

  it("throws on overlapping kinds", () => {
    const first = makeFakeAdapter(undefined, { id: "a", nativeKinds: ["claude", "fake"] });
    const second = makeFakeAdapter(undefined, { id: "b", nativeKinds: ["fake"] });
    expect(() => createResolver([first, second])).toThrow(/claim agent kind "fake"/);
  });

  it("finds adapters by persistence id", () => {
    const adapter = makeFakeAdapter(undefined, { id: "fake" });
    const resolver = createResolver([adapter]);
    expect(resolver.byId("fake")).toBe(adapter);
    expect(resolver.byId("missing")).toBeUndefined();
  });
});

describe("adapterAcceptsKind", () => {
  it("an adapter accepts only its own kinds", () => {
    const specific = makeFakeAdapter(undefined, { nativeKinds: ["fake"] });
    expect(adapterAcceptsKind(specific, "fake")).toBe(true);
    expect(adapterAcceptsKind(specific, "other")).toBe(false);
    expect(adapterAcceptsKind(specific, null)).toBe(false);
    expect(adapterAcceptsKind(undefined, "fake")).toBe(false);
  });
});
