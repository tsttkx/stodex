// Claude's snapshot omits the shared archive helper. Reuse the complete CCB
// implementation rather than introducing a second archive implementation.
export { parseZipModes, unzipFile } from '../../../src-ccb/utils/dxt/zip.js'
