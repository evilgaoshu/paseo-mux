export default {
  test: {
    include: ["test/rex-smoke.integration.ts"],
    setupFiles: ["./test/setup-probes.ts"],
  },
};
