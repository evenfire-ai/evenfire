import type { IdentityFilesRead } from '../service'

/** What `readIdentityFiles` answers for these texts; a file left out is missing. */
export function identityFileReads(
  files: Partial<Record<keyof IdentityFilesRead, string>> = {}
): IdentityFilesRead {
  const read = (content?: string) =>
    content === undefined
      ? { content: '', state: 'missing' as const }
      : { content, state: 'content' as const }
  return {
    identity: read(files.identity),
    soul: read(files.soul),
    agents: read(files.agents),
    user: read(files.user),
  }
}
