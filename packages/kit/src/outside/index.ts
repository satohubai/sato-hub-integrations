// @satohub/kit/outside: what an author outside this package can state about an
// action, and how an owner reads it. Nothing here runs outside code, and no
// other part of this package does. See docs/outside-actions.md.
export { OUTSIDE_ACTION_JSON_SCHEMA, OUTSIDE_EFFECTS, OUTSIDE_KINDS, OUTSIDE_LIMITS, OUTSIDE_MODULES, OUTSIDE_SCHEMA_ID, outsideDigest, validateOutsideAction } from "./descriptor.js";
export type { OutsideDependency, OutsideDescriptor, OutsideEffect, OutsideFixture, OutsideKind, OutsideSource } from "./descriptor.js";
export { OUTSIDE_MAX_ENTRIES, outsideCatalog } from "./catalog.js";
export type { OutsideCatalog, OutsideDescription, OutsideEntry } from "./catalog.js";
export { OUTSIDE_FILE_MAX_BYTES, OutsideFileError, readOutsideFile } from "./file.js";
export { OutsideActionError, outsideErrorDetails } from "./errors.js";
export type { OutsideErrorDetails } from "./errors.js";
export { checkFixtures } from "./fixtures.js";
export type { FixtureCheck } from "./fixtures.js";
export { REVIEWED_OUTSIDE } from "./reviewed.js";
export type { ReviewedEntry } from "./reviewed.js";
