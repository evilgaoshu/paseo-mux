export default {
  test: {
    include: ["test/tmux-smoke.integration.ts"],
    setupFiles: ["./test/setup-probes.ts"],
  },
};
