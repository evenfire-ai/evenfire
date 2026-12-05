import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/**
 * Returns true when the module at `metaUrl` is the Node entry point (`argv1`).
 * Resolves symlinks on both sides because Node canonicalizes `import.meta.url`
 * but leaves `process.argv[1]` uncanonicalized, and returns false when `argv1`
 * is absent or does not point to an existing file (e.g. `node -e` or test runners).
 */
export function isMainModule(metaUrl, argv1 = process.argv[1]) {
  if (!argv1) return false
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(metaUrl))
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return false
    throw error
  }
}
