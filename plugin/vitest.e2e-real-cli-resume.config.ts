export default {
  test: {
    include: ["test/real-cli-resume-archived.integration.ts"],
    setupFiles: ["./test/setup-probes.ts"],
    testTimeout: 240_000,
    hookTimeout: 180_000,
  },
};
