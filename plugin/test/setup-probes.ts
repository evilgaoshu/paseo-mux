import { beforeAll } from "vitest";

// Register built-in harness process/PID probes into the neutral backend probe slot after test-file
// `vi.mock(...)` calls and static imports have been evaluated, so tests mocking fs/process-identity/etc.
// are never affected by eager top-level imports. Also stub the default CLI version runner so unit tests
// calling `mux.diagnostics` never spawn real CLI binaries unless they explicitly test `execCliVersion`.
beforeAll(async () => {
  await import("../server/harness/registry.js");
  const { setDefaultCliVersionRunner } = await import("../server/cli-versions.js");
  setDefaultCliVersionRunner(async () => null);
});
