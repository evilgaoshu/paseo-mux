import { createHash } from "node:crypto";
import { COMPANION_SOURCE } from "./companion-source.js";

/** sha256 of the bundled Pi input companion: an installed file with this hash is current. */
export const COMPANION_SHA256 = createHash("sha256").update(COMPANION_SOURCE).digest("hex");
