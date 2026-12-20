// PR CI runs these shards as parallel jobs (`PASEO_MUX_E2E_DAEMON_SHARD`); without it every file runs, as in
// macOS CI, the nightly and local runs. Shards are balanced by duration; hook-approval alone takes the longest.
// Every file starts its own sandbox and daemon in `beforeAll`, so a shard can run on its own.
export const E2E_DAEMON_SHARDS = {
  "hook-approval": ["test/daemon-e2e-hook-approval.integration.ts"],
  "pi-core-catalog": [
    "test/daemon-e2e-pi-zero-turn.integration.ts",
    "test/daemon-e2e-steer-race.integration.ts",
    "test/daemon-e2e.integration.ts",
    "test/daemon-e2e-catalog.integration.ts",
  ],
  "lifecycle-backends": [
    "test/daemon-e2e-lifecycle.integration.ts",
    "test/daemon-e2e-rex.integration.ts",
    "test/daemon-e2e-herdr-core.integration.ts",
    "test/daemon-e2e-subagents.integration.ts",
  ],
} as const satisfies Record<string, readonly string[]>;

export function e2eDaemonFiles(shard: string | undefined): string[] {
  if (!shard) return Object.values(E2E_DAEMON_SHARDS).flat();
  if (!Object.hasOwn(E2E_DAEMON_SHARDS, shard)) {
    throw new Error(`Unknown PASEO_MUX_E2E_DAEMON_SHARD "${shard}"; expected one of ${Object.keys(E2E_DAEMON_SHARDS).join(", ")}`);
  }
  return [...E2E_DAEMON_SHARDS[shard as keyof typeof E2E_DAEMON_SHARDS]];
}

export default {
  test: {
    include: e2eDaemonFiles(process.env.PASEO_MUX_E2E_DAEMON_SHARD),
    // One daemon, one sandbox per file: the cases in a file run in order against shared state.
    sequence: { concurrent: false },
    fileParallelism: false,
  },
};
