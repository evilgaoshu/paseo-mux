export default {
  test: {
    include: ["test/nightly-real-cli-eval.integration.ts"],
    setupFiles: ["./test/setup-probes.ts"],
    testTimeout: 60_000,
    hookTimeout: 30_000,
  },
};
