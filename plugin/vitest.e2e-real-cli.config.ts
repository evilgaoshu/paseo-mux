export default {
  test: {
    include: ["test/real-cli-canary.integration.ts"],
    setupFiles: ["./test/setup-probes.ts"],
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
};
