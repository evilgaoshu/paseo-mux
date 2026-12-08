// The reader lives in the backend layer so backend drivers can use it without importing harness/* (#25 F).
export { processInstanceId, type ProcessIdentityDeps } from "../backend/process-instance.js";
