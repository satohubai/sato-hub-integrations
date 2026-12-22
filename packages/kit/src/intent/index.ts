export { paramsDigest, computeIntentId, sha256Hex, verifyIntentId, newNonce, randomIntentSecret } from "./hmac.js";
export { IdempotencyConflictError } from "./request.js";
export { memoryIntentStore, fileIntentStore, loadOrCreateIntentSecret } from "./store.js";
// endStop stays out: only the CLI's `resume` ends a stop, and the one exported function that runs it is the CLI's own entry point (runCli).
export { STOP_FILE, fileStop, readStop, setStop } from "./stop-file.js";
export { KitStoppedError, stopErrorDetails } from "../stop.js";
export type { StopCheck, StopState } from "../stop.js";
