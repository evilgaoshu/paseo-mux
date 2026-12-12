export default {
  test: {
    include: ["test/frontend-e2e*.integration.ts"],
    // One isolated paseo daemon + Playwright browser per file: cases run sequentially against shared sandbox state.
    sequence: { concurrent: false },
    fileParallelism: false,
  },
};
