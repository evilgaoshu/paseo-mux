import { beforeAll } from "vitest";

// Register built-in harness process/PID probes into the neutral backend probe slot after test-file
// `vi.mock(...)` calls and static imports have been evaluated, so tests mocking fs/process-identity/etc.
// are never affected by eager top-level imports.
beforeAll(async () => {
  await import("../server/harness/registry.js");
});
