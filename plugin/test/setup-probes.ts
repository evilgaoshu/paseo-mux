import { beforeAll } from "vitest";

// Register built-in harness process/PID probes into the neutral backend probe slot after test-file
// `vi.mock(...)` calls and static imports have been evaluated, so tests mocking fs/process-identity/etc.
// are never affected by eager top-level imports. Also stub the default CLI version runner and local
// blocking-subprocess reader so unit tests calling `mux.overview` or `mux.diagnostics` never spawn real
// binaries or inspect unrelated host PIDs unless explicitly testing those probes.
beforeAll(async () => {
  await import("../server/harness/registry.js");
  const { setDefaultCliVersionRunner } = await import("../server/cli-versions.js");
  setDefaultCliVersionRunner(async () => null);
  const { DISABLED_BLOCKING_SUBPROCESS_READER, setDefaultBlockingSubprocessReader } = await import("../server/backend/blocking-subprocess.js");
  setDefaultBlockingSubprocessReader(DISABLED_BLOCKING_SUBPROCESS_READER);
});
