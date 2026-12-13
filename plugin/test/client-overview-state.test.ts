import { beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_OVERVIEW_STATE,
  effectiveOverviewSort,
  getOverviewState,
  reconcileOverviewState,
  resetOverviewState,
  sanitizeOverviewState,
  setOverviewState,
  type OverviewPersistedState,
} from "../client/overview-state.js";
import {
  BACKEND_FILTERS,
  COMPACT_DEFAULT_OVERVIEW_SORT,
  DEFAULT_OVERVIEW_SORT,
  defaultOverviewSort,
  defaultSortDirection,
  LOCAL_HOST,
  OVERVIEW_GROUP_OPTIONS,
  PANE_FILTERS,
} from "../client/view.js";

beforeEach(() => {
  resetOverviewState();
});

describe("overview session persistence store", () => {
  it("returns default state before any updates and isolates state per hostId", () => {
    expect(getOverviewState()).toEqual(DEFAULT_OVERVIEW_STATE);
    expect(getOverviewState(null)).toBe(DEFAULT_OVERVIEW_STATE);
    expect(getOverviewState("srv_a")).toBe(DEFAULT_OVERVIEW_STATE);

    const updatedDefault = setOverviewState(undefined, {
      filter: "blocked",
      search: "deploy",
      sort: { by: "activity", dir: "desc" },
    });
    expect(updatedDefault).toEqual({
      filter: "blocked",
      hostFilter: "all",
      backendFilter: "all",
      search: "deploy",
      sort: { by: "activity", dir: "desc" },
      sortExplicit: true,
    });
    // `undefined` and `null` share the `__default__` bucket.
    expect(getOverviewState(null)).toBe(updatedDefault);
    expect(getOverviewState(undefined)).toBe(updatedDefault);

    // Other hosts remain unaffected and independent.
    expect(getOverviewState("srv_a")).toBe(DEFAULT_OVERVIEW_STATE);
    const updatedA = setOverviewState("srv_a", { hostFilter: "homelab", backendFilter: "herdr-core" });
    const updatedB = setOverviewState("srv_b", { filter: "working", backendFilter: "tmux", sort: { by: "host", dir: "desc" } });

    expect(getOverviewState("srv_a")).toBe(updatedA);
    expect(getOverviewState("srv_b")).toBe(updatedB);
    expect(getOverviewState(null)).toBe(updatedDefault);
  });

  it("merges partial patches without clobbering unspecified fields and keeps reference stability on no-op writes", () => {
    const first = setOverviewState("srv_a", { filter: "finished", search: "mux" });
    const second = setOverviewState("srv_a", { backendFilter: "rex", filter: undefined });
    expect(second).toEqual({
      filter: "finished",
      hostFilter: "all",
      backendFilter: "rex",
      search: "mux",
      sort: DEFAULT_OVERVIEW_SORT,
    });
    expect(second).not.toBe(first);

    // Writing identical values preserves reference stability.
    const same = setOverviewState("srv_a", { backendFilter: "rex", search: "mux" });
    expect(same).toBe(second);
  });

  it("resets a single host, default host, or all hosts cleanly", () => {
    setOverviewState(null, { filter: "blocked" });
    setOverviewState("srv_a", { filter: "working" });
    setOverviewState("srv_b", { filter: "idle" });

    resetOverviewState("srv_a");
    expect(getOverviewState("srv_a")).toBe(DEFAULT_OVERVIEW_STATE);
    expect(getOverviewState("srv_b").filter).toBe("idle");
    expect(getOverviewState(null).filter).toBe("blocked");

    resetOverviewState(null);
    expect(getOverviewState(null)).toBe(DEFAULT_OVERVIEW_STATE);
    expect(getOverviewState("srv_b").filter).toBe("idle");

    resetOverviewState();
    expect(getOverviewState("srv_b")).toBe(DEFAULT_OVERVIEW_STATE);
  });
});

describe("sanitizeOverviewState", () => {
  it("falls back to defaults for non-object and malformed inputs", () => {
    for (const raw of [null, undefined, "blocked", 42, true, []]) {
      expect(sanitizeOverviewState(raw)).toEqual(DEFAULT_OVERVIEW_STATE);
    }

    expect(
      sanitizeOverviewState({
        filter: "not-a-filter",
        hostFilter: "   ",
        backendFilter: "not-a-backend",
        search: 999,
        sort: "activity",
      }),
    ).toEqual(DEFAULT_OVERVIEW_STATE);
  });

  it("accepts every valid filter, backend, host string, search string, and sort dimension", () => {
    for (const { id: filter } of PANE_FILTERS) {
      expect(sanitizeOverviewState({ filter }).filter).toBe(filter);
    }
    for (const { id: backend } of BACKEND_FILTERS) {
      expect(sanitizeOverviewState({ backendFilter: backend }).backendFilter).toBe(backend);
    }
    expect(sanitizeOverviewState({ backendFilter: "all" }).backendFilter).toBe("all");
    expect(sanitizeOverviewState({ hostFilter: LOCAL_HOST }).hostFilter).toBe(LOCAL_HOST);
    expect(sanitizeOverviewState({ hostFilter: "homelab" }).hostFilter).toBe("homelab");
    expect(sanitizeOverviewState({ search: "  deploy fix  " }).search).toBe("  deploy fix  ");

    for (const option of OVERVIEW_GROUP_OPTIONS) {
      expect(sanitizeOverviewState({ sort: { by: option.id, dir: "asc" } }).sort).toEqual({ by: option.id, dir: "asc" });
      expect(sanitizeOverviewState({ sort: { by: option.id, dir: "desc" } }).sort).toEqual({ by: option.id, dir: "desc" });
      // Missing or invalid direction falls back to defaultSortDirection(by).
      expect(sanitizeOverviewState({ sort: { by: option.id } }).sort).toEqual({
        by: option.id,
        dir: defaultSortDirection(option.id),
      });
      expect(sanitizeOverviewState({ sort: { by: option.id, dir: "sideways" } }).sort).toEqual({
        by: option.id,
        dir: defaultSortDirection(option.id),
      });
    }
  });

  it("falls back to DEFAULT_OVERVIEW_SORT when sort.by is invalid and sanitizes invalid setOverviewState patches", () => {
    expect(sanitizeOverviewState({ sort: { by: "unknown-group", dir: "desc" } }).sort).toEqual(DEFAULT_OVERVIEW_SORT);
    expect(sanitizeOverviewState({ sort: null }).sort).toEqual(DEFAULT_OVERVIEW_SORT);
    expect(sanitizeOverviewState({ sort: [] }).sort).toEqual(DEFAULT_OVERVIEW_SORT);

    const sanitized = setOverviewState("srv_bad", {
      filter: "bogus" as unknown as OverviewPersistedState["filter"],
      hostFilter: "" as unknown as OverviewPersistedState["hostFilter"],
      backendFilter: "ssh" as unknown as OverviewPersistedState["backendFilter"],
      search: 123 as unknown as string,
      sort: { by: "activity", dir: "invalid" as unknown as "asc" },
    });
    expect(sanitized).toEqual({
      filter: "all",
      hostFilter: "all",
      backendFilter: "all",
      search: "",
      sort: { by: "activity", dir: "desc" },
      sortExplicit: true,
    });
  });

  it("uses status default on compact, project default on wide, and preserves explicit user choice across layout switches", () => {
    expect(defaultOverviewSort(true)).toEqual(COMPACT_DEFAULT_OVERVIEW_SORT);
    expect(defaultOverviewSort(false)).toEqual(DEFAULT_OVERVIEW_SORT);

    // Unset state adapts to layout: status on compact, project on wide.
    expect(effectiveOverviewSort(getOverviewState("srv_a"), true)).toEqual({ by: "status", dir: "asc" });
    expect(effectiveOverviewSort(getOverviewState("srv_a"), false)).toEqual({ by: "project", dir: "asc" });

    // Non-sort mutations (filter/search/idleExpanded) do not lock sortExplicit.
    setOverviewState("srv_a", { filter: "working", search: "api", idleExpanded: true });
    expect(getOverviewState("srv_a").sortExplicit).toBeUndefined();
    expect(getOverviewState("srv_a").idleExpanded).toBe(true);
    expect(effectiveOverviewSort(getOverviewState("srv_a"), true)).toEqual({ by: "status", dir: "asc" });
    expect(effectiveOverviewSort(getOverviewState("srv_a"), false)).toEqual({ by: "project", dir: "asc" });

    // Explicitly selecting Project (even though it equals DEFAULT_OVERVIEW_SORT) wins on compact and wide.
    const explicitProject = setOverviewState("srv_a", { sort: { by: "project", dir: "asc" } });
    expect(explicitProject.sortExplicit).toBe(true);
    expect(effectiveOverviewSort(explicitProject, true)).toEqual({ by: "project", dir: "asc" });
    expect(effectiveOverviewSort(explicitProject, false)).toEqual({ by: "project", dir: "asc" });

    // Explicitly selecting Status wins on wide too.
    const explicitStatus = setOverviewState("srv_b", { sort: { by: "status", dir: "asc" } });
    expect(explicitStatus.sortExplicit).toBe(true);
    expect(effectiveOverviewSort(explicitStatus, false)).toEqual({ by: "status", dir: "asc" });
    expect(effectiveOverviewSort(explicitStatus, true)).toEqual({ by: "status", dir: "asc" });

    // Invalid sort patch never locks sortExplicit.
    const invalid = setOverviewState("srv_c", { sort: { by: "bogus" as unknown as "status", dir: "asc" } });
    expect(invalid.sortExplicit).toBeUndefined();
    expect(effectiveOverviewSort(invalid, true)).toEqual({ by: "status", dir: "asc" });
  });
});

describe("reconcileOverviewState", () => {
  const base: OverviewPersistedState = {
    filter: "working",
    hostFilter: "homelab",
    backendFilter: "herdr-core",
    search: "api",
    sort: { by: "activity", dir: "desc" },
  };

  it("returns the exact same object reference when selected host and backend are still available", () => {
    expect(reconcileOverviewState(base, [LOCAL_HOST, "homelab"], ["herdr-core", "tmux"])).toBe(base);
    expect(reconcileOverviewState(DEFAULT_OVERVIEW_STATE, [], [])).toBe(DEFAULT_OVERVIEW_STATE);
  });

  it("resets only hostFilter when the host disappears", () => {
    const reconciled = reconcileOverviewState(base, [LOCAL_HOST, "sgcc"], ["herdr-core", "tmux"]);
    expect(reconciled).not.toBe(base);
    expect(reconciled).toEqual({
      ...base,
      hostFilter: "all",
    });
  });

  it("resets only backendFilter when the backend disappears", () => {
    const reconciled = reconcileOverviewState(base, [LOCAL_HOST, "homelab"], ["rex", "tmux"]);
    expect(reconciled).not.toBe(base);
    expect(reconciled).toEqual({
      ...base,
      backendFilter: "all",
    });
  });

  it("resets both hostFilter and backendFilter when both disappear, preserving filter, search and sort", () => {
    const reconciled = reconcileOverviewState(base, [LOCAL_HOST], ["tmux"]);
    expect(reconciled).toEqual({
      filter: "working",
      hostFilter: "all",
      backendFilter: "all",
      search: "api",
      sort: { by: "activity", dir: "desc" },
    });
  });
});
