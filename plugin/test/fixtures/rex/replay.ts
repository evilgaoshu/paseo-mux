import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_FIXTURES_DIR,
  loadRexFixtureSet,
  type RexFixtureCase,
  type RexFixtureMeta,
} from "../../../../scripts/record-rex-fixtures.mjs";
import { REX_BLOCK_EVENT_ARGV_MAX_BYTES, type RexExecFn } from "../../../server/rex/transport.js";

export type { RexFixtureCase, RexFixtureMeta };

export interface RexFixtureBundle {
  dir: string;
  meta: RexFixtureMeta;
  cases: RexFixtureCase[];
  byId: Map<string, RexFixtureCase>;
}

/**
 * Synchronous check for whether genuine recorded `rex` golden fixtures (`meta.json`) exist on disk.
 * Used to gate real-fixture replay tests without fabricating fake golden outputs.
 */
export function hasRecordedRexFixtures(dir: string = DEFAULT_FIXTURES_DIR): boolean {
  return existsSync(join(dir, "meta.json"));
}

/**
 * Load a recorded `rex` fixture bundle (`meta.json` + all referenced `cases/*.json`).
 * Returns `null` when `meta.json` is absent.
 */
export async function loadRexFixtureBundle(dir: string = DEFAULT_FIXTURES_DIR): Promise<RexFixtureBundle | null> {
  const loaded = await loadRexFixtureSet(dir);
  if (!loaded) return null;
  return {
    dir: loaded.dir,
    meta: loaded.meta,
    cases: loaded.cases,
    byId: new Map(loaded.cases.map((c) => [c.id, c])),
  };
}

function sameArgv(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function matchFixtureCase(
  bundle: RexFixtureBundle,
  args: readonly string[],
  stdin: string | undefined,
): RexFixtureCase | null {
  const stdinBytes = stdin !== undefined ? Buffer.byteLength(stdin, "utf8") : 0;

  // 1. Exact argv match (disambiguating `api call ... block.event -` small vs large stdin payloads).
  const exactMatches = bundle.cases.filter((c) => sameArgv(c.argv, args));
  if (exactMatches.length === 1) {
    return exactMatches[0]!;
  }
  if (exactMatches.length > 1) {
    const isLarge = stdinBytes > REX_BLOCK_EVENT_ARGV_MAX_BYTES;
    const largeCase = exactMatches.find((c) => c.id === "api-call-block-event-stdin-large");
    const smallCase = exactMatches.find((c) => c.id === "api-call-block-event-stdin-probe");
    if (isLarge && largeCase) return largeCase;
    if (smallCase) return smallCase;
    return exactMatches[0]!;
  }

  // 2. Semantic fallback for dynamic parameters (e.g. caller cwd/label/payload/command args).
  const rest = args[0] === "--autostart=false" ? args.slice(1) : [...args];
  if (rest[0] === "version" && rest[1] === "--json") {
    return bundle.byId.get("version-json") ?? null;
  }
  if (rest[0] === "new") {
    return bundle.byId.get("workspace-create") ?? null;
  }
  if (rest[0] === "window" && rest[1] === "new") {
    return bundle.byId.get("tab-create") ?? null;
  }
  if (rest[0] === "run") {
    return bundle.byId.get("run-command") ?? null;
  }
  if (rest[0] === "api" && rest[1] === "call" && rest.includes("block.event")) {
    if (rest.at(-1) === "-") {
      if (stdinBytes > REX_BLOCK_EVENT_ARGV_MAX_BYTES && bundle.byId.has("api-call-block-event-stdin-large")) {
        return bundle.byId.get("api-call-block-event-stdin-large")!;
      }
      return bundle.byId.get("api-call-block-event-stdin-probe") ?? null;
    }
    return bundle.byId.get("api-call-block-event-argv") ?? null;
  }
  if (rest[0] === "block" && rest[1] === "call") {
    const bIdx = rest.indexOf("-b");
    const method = bIdx !== -1 ? rest[bIdx + 2] : undefined;
    if (
      method === "format" ||
      method === "blob_read" ||
      method === "modes" ||
      method === "input_mode" ||
      method === "size"
    ) {
      // Older recorded fixture bundles do not contain these newer terminal block methods; replay the bundle's
      // recorded `method_not_found` error so RexClient exercises its backward-compatible fallback path cleanly.
      return bundle.byId.get("error-unknown-api-method") ?? null;
    }
  }
  if (rest[0] === "block" && rest[1] === "close") {
    return bundle.byId.get("block-close") ?? null;
  }
  if (rest[0] === "window" && rest[1] === "close") {
    return bundle.byId.get("window-close") ?? null;
  }
  if (rest[0] === "kill") {
    return bundle.byId.get("workspace-close") ?? null;
  }

  return null;
}

export interface FixtureExecRexHandle {
  execRex: RexExecFn;
  matchedCaseIds: Set<string>;
  unmatchedCalls: Array<{ args: string[]; stdinBytes: number }>;
  calls: Array<{ args: string[]; stdinBytes: number; matchedId: string | null }>;
}

/**
 * Create a `RexExecFn` backed purely by a recorded `RexFixtureBundle`.
 * Non-zero recorded exit codes reject with a Node `execFile`-compatible error object (`code`, `stderr`, `stdout`).
 */
export function createFixtureExecRex(bundle: RexFixtureBundle): FixtureExecRexHandle {
  const matchedCaseIds = new Set<string>();
  const unmatchedCalls: Array<{ args: string[]; stdinBytes: number }> = [];
  const calls: Array<{ args: string[]; stdinBytes: number; matchedId: string | null }> = [];

  const execRex: RexExecFn = async (args, options) => {
    const stdinBytes = options?.stdin !== undefined ? Buffer.byteLength(options.stdin, "utf8") : 0;
    const match = matchFixtureCase(bundle, args, options?.stdin);
    calls.push({ args: [...args], stdinBytes, matchedId: match?.id ?? null });
    if (!match) {
      unmatchedCalls.push({ args: [...args], stdinBytes });
      throw new Error(`No recorded Rex fixture matched argv: ${JSON.stringify(args)}`);
    }
    matchedCaseIds.add(match.id);
    if (match.exitCode !== 0) {
      const err = Object.assign(
        new Error(`Recorded rex fixture '${match.id}' exited with code ${String(match.exitCode)}: ${match.stderr || match.stdout}`),
        {
          code: match.exitCode ?? 1,
          status: match.exitCode ?? 1,
          stderr: match.stderr,
          stdout: match.stdout,
        },
      );
      throw err;
    }
    return { stdout: match.stdout, stderr: match.stderr };
  };

  return { execRex, matchedCaseIds, unmatchedCalls, calls };
}
