export const CURRENT_DOCUMENT_SCHEMA_VERSION = 2;

/** Upgrade in memory before validation. Published JSON is never rewritten by reads. */
export function upgradeChapterDocument(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
  const version = input.schemaVersion ?? input.version;
  if (![1,2].includes(version)) {
    const error = new Error(`Unsupported chapter schema version ${String(version)}. Update Book Studio or use a supported document migrator.`);
    error.statusCode = 422;
    error.code = 'UNSUPPORTED_DOCUMENT_SCHEMA';
    error.details = [{ path: 'schemaVersion', message: 'Supported schema versions: 1 and 2' }];
    throw error;
  }
  // Legacy semantic documents used version:1 without an explicit schemaVersion.
  // v2 introduces native semantic content and explicit immutable resource pins.
  // It does not select a mutable resource's latest revision during an upgrade.
  return version===1 ? { ...input, version:1, schemaVersion:2, nativeContent:{}, assetReferences:[], questionReferences:[] }
    : { ...input,version:1 };
}
