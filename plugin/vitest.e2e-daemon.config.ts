export default {
  test: {
    include: [
      "test/daemon-e2e.integration.ts",
      "test/daemon-e2e-catalog.integration.ts",
      "test/daemon-e2e-herdr-core.integration.ts",
      "test/daemon-e2e-rex.integration.ts",
      "test/daemon-e2e-lifecycle.integration.ts",
      "test/daemon-e2e-hook-approval.integration.ts",
      "test/daemon-e2e-pi-zero-turn.integration.ts",
    ],
    // One daemon, one sandbox: the cases run in order against shared state.
    sequence: { concurrent: false },
    fileParallelism: false,
  },
};
