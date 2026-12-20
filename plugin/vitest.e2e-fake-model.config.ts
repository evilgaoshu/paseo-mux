export default {
  test: {
    include: ["test/real-*-fake-model.integration.ts"],
    sequence: { concurrent: false },
    fileParallelism: false,
  },
};
