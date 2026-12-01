export { Shadow } from "./shadow.js";
export type { ApplyResult, Changes, ShadowLocation } from "./shadow.js";

export { preflight, formatPreflight, looksLikeSecret, defaultExcludes } from "./preflight.js";
export type { PreflightReport, DirectorySummary } from "./preflight.js";

export { stateRoot, roomPaths, configFile } from "./paths.js";
export type { RoomPaths } from "./paths.js";

export { GitError } from "./repo.js";
export type { GitContext } from "./repo.js";
export { Excludes } from "./ignore.js";
