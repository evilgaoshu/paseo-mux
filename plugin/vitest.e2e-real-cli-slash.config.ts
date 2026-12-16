export default {
  test: {
    include: ["test/real-cli-slash-herdr-core.integration.ts"],
    setupFiles: ["./test/setup-probes.ts"],
    testTimeout: 180_000,
    hookTimeout: 180_000,
  },
};
