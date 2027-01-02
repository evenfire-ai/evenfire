import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

type KeychainCall = 'get' | 'set' | 'delete'

// The OS keychain is the only simulated store: the token files are real ones in a temporary
// directory, and only the calls that remove, empty or replace them can be made to fail.
const system = vi.hoisted(() => {
  const entries = new Map<string, string>()
  const failing = new Map<string, number>()
  return {
    entries,
    failing,
    cipherAvailable: true,
    /** Changes to any store that still happen before the simulated process dies. */
    changesLeft: Number.POSITIVE_INFINITY,
    died: false,
    change() {
      if (this.changesLeft <= 0) {
        this.died = true
        throw new Error('synthetic process death')
      }
      this.changesLeft -= 1
    },
    /** Consumes one planned failure of `call` on `account` (or on any account). */
    maybeFail(call: string, account: string) {
      for (const key of [`${call}:${account}`, `${call}:*`]) {
        const left = failing.get(key) ?? 0
        if (left <= 0) continue
        failing.set(key, left - 1)
        throw new Error(`synthetic keychain ${call} failure`)
      }
    },
  }
})

vi.mock('keytar', () => ({
  getPassword: vi.fn(async (_service: string, account: string) => {
    system.maybeFail('get', account)
    return system.entries.get(account) ?? null
  }),
  setPassword: vi.fn(async (_service: string, account: string, password: string) => {
    system.maybeFail('set', account)
    // The real module refuses an empty password.
    if (!password) throw new Error('Password is required.')
    system.change()
    system.entries.set(account, password)
  }),
  deletePassword: vi.fn(async (_service: string, account: string) => {
    system.maybeFail('delete', account)
    system.change()
    return system.entries.delete(account)
  }),
}))

vi.mock('electron', () => ({
  app: { isReady: () => true, getPath: () => process.env.TOKEN_STORE_TEST_USER_DATA },
  safeStorage: {
    isEncryptionAvailable: () => system.cipherAvailable,
    encryptString: (token: string) => Buffer.from(`encrypted:${token}`),
    // The real module also throws on content that it did not encrypt.
    decryptString: (encrypted: Buffer) => {
      const content = encrypted.toString()
      if (!content.startsWith('encrypted:')) throw new Error('Error while decrypting')
      return content.slice('encrypted:'.length)
    },
  },
}))

const ENV = 'env_a-000000000000'
const ALIAS = 'env_old-111111111111'
const GLOBAL_SLOT = 'session-token'
const slot = (envKey: string) => `${GLOBAL_SLOT}::${envKey}`
const ALWAYS = Number.POSITIVE_INFINITY

function failKeychain(call: KeychainCall, times = ALWAYS, account = '*') {
  system.failing.set(`${call}:${account}`, times)
}

let userDataDir = ''
let previousUserData: string | undefined
let tokenStoreModule: typeof import('../tokenStore.js')
const files = { removable: true, writable: true, replaceable: true }

/** Every read goes through a new instance, as after an app restart. */
const store = () => new tokenStoreModule.TokenStore()
const encryptedFile = (envKey?: string) =>
  path.join(userDataDir, envKey ? `session-token-${envKey}.enc` : 'session-token.enc')
const plainFile = (envKey?: string) =>
  path.join(userDataDir, envKey ? `session-token-${envKey}.json` : 'session-token.json')

const plainContent = (token: string) => JSON.stringify({ token })

function ioError(code: string) {
  return Object.assign(new Error(`synthetic ${code}`), { code })
}

function resetFaults() {
  system.failing.clear()
  system.cipherAvailable = true
  files.removable = true
  files.writable = true
  files.replaceable = true
  system.changesLeft = ALWAYS
  system.died = false
}

/** Saves `token` while the keychain refuses every call, so that it lands in a file. */
async function saveToFile(token: string, envKey = ENV, cipherAvailable = true) {
  failKeychain('set')
  failKeychain('delete')
  system.cipherAvailable = cipherAvailable
  await store().setSessionToken(token, envKey)
  resetFaults()
}

beforeEach(async () => {
  system.entries.clear()
  resetFaults()
  userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'token-store-stale-'))
  previousUserData = process.env.TOKEN_STORE_TEST_USER_DATA
  process.env.TOKEN_STORE_TEST_USER_DATA = userDataDir
  tokenStoreModule = await import('../tokenStore.js')

  const unlink = fs.unlink.bind(fs)
  vi.spyOn(fs, 'unlink').mockImplementation(async file => {
    if (!files.removable) {
      await fs.access(file) // a missing file still reports ENOENT
      throw ioError('EBUSY')
    }
    await fs.access(file)
    system.change()
    return unlink(file)
  })
  const rename = fs.rename.bind(fs)
  vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (!files.replaceable) throw ioError('ENOSPC')
    system.change()
    return rename(from, to)
  })
  const open = fs.open.bind(fs)
  vi.spyOn(fs, 'open').mockImplementation(async (file, flags, mode) => {
    // Only emptying a file opens it with numeric flags.
    if (typeof flags === 'number') {
      await fs.access(file)
      if (!files.writable) throw ioError('EPERM')
      system.change()
    }
    return open(file, flags, mode)
  })
})

afterEach(async () => {
  vi.restoreAllMocks()
  if (previousUserData === undefined) delete process.env.TOKEN_STORE_TEST_USER_DATA
  else process.env.TOKEN_STORE_TEST_USER_DATA = previousUserData
  await fs.rm(userDataDir, { recursive: true, force: true })
})

describe('TokenStore: a save never leaves an older token readable', () => {
  it('reads the new token after the keychain refuses to store it', async () => {
    await store().setSessionToken('token-old', ENV)
    failKeychain('set')
    await store().setSessionToken('token-new', ENV)
    resetFaults()

    expect(await store().getSessionToken(ENV)).toBe('token-new')
  })

  it('reads the new token when the keychain also refuses the first delete', async () => {
    await store().setSessionToken('token-old', ENV)
    failKeychain('set')
    failKeychain('delete', 1)
    await store().setSessionToken('token-new', ENV)
    resetFaults()

    expect(await store().getSessionToken(ENV)).toBe('token-new')
  })

  it('reads the new token from the file when the old entry could only be overwritten', async () => {
    await store().setSessionToken('token-old', ENV)
    failKeychain('set', 1)
    failKeychain('delete')
    await store().setSessionToken('token-new', ENV)
    resetFaults()

    expect(system.entries.has(slot(ENV))).toBe(true)
    expect(await store().getSessionToken(ENV)).toBe('token-new')
  })

  it.each([
    { copy: 'encrypted', cipherAvailable: true },
    { copy: 'plain-text', cipherAvailable: false },
  ])(
    'does not read an old $copy file when the keychain holds the new token but cannot be read',
    async ({ cipherAvailable }) => {
      await saveToFile('token-old', ENV, cipherAvailable)
      await store().setSessionToken('token-new', ENV)
      expect(await store().getSessionToken(ENV)).toBe('token-new')

      failKeychain('get')
      expect(await store().getSessionToken(ENV)).toBeNull()
    }
  )

  it.each([
    { copy: 'encrypted', cipherAvailable: true, file: () => encryptedFile(ENV) },
    { copy: 'plain-text', cipherAvailable: false, file: () => plainFile(ENV) },
  ])('empties an old $copy file that cannot be removed', async ({ cipherAvailable, file }) => {
    await saveToFile('token-old', ENV, cipherAvailable)
    files.removable = false
    await store().setSessionToken('token-new', ENV)

    expect(await fs.readFile(file(), 'utf8')).toBe('')
    failKeychain('get')
    expect(await store().getSessionToken(ENV)).toBeNull()
  })

  it('keeps the save confirmed when an old file can be neither removed nor emptied', async () => {
    await saveToFile('token-old')
    files.removable = false
    files.writable = false

    await expect(store().setSessionToken('token-new', ENV)).resolves.toBeUndefined()
    expect(await store().getSessionToken(ENV)).toBe('token-new')
  })

  it('keeps a keychain save confirmed when the storage directory is unreachable', async () => {
    const notADirectory = path.join(userDataDir, 'occupied')
    await fs.writeFile(notADirectory, '')
    process.env.TOKEN_STORE_TEST_USER_DATA = notADirectory

    await expect(store().setSessionToken('token-new', ENV)).resolves.toBeUndefined()
    expect(await store().getSessionToken(ENV)).toBe('token-new')
  })

  it('invalidates the old entry before the new file is written', async () => {
    await store().setSessionToken('token-old', ENV)
    failKeychain('set')
    files.replaceable = false
    await expect(store().setSessionToken('token-new', ENV)).rejects.toThrow('ENOSPC')
    resetFaults()

    expect(await store().getSessionToken(ENV)).toBeNull()
  })

  it.skipIf(process.platform === 'win32')(
    'does not empty the target of a link found in place of a token file',
    async () => {
      const target = path.join(userDataDir, 'unrelated')
      await fs.writeFile(target, 'unrelated content')
      await fs.symlink(target, encryptedFile(ENV))
      files.removable = false
      await store().setSessionToken('token-new', ENV)

      expect(await fs.readFile(target, 'utf8')).toBe('unrelated content')
      expect(vi.mocked(fs.open)).toHaveBeenCalledWith(encryptedFile(ENV), expect.any(Number))
    }
  )

  it('does not read an old encrypted file after a save that could only use plain text', async () => {
    await saveToFile('token-old', ENV, true)
    await saveToFile('token-new', ENV, false)

    expect(await store().getSessionToken(ENV)).toBe('token-new')
  })

  it('does not read an old plain-text file when the newer encrypted one cannot be opened', async () => {
    await saveToFile('token-old', ENV, false)
    await saveToFile('token-new', ENV, true)

    system.cipherAvailable = false
    expect(await store().getSessionToken(ENV)).toBeNull()
  })
})

describe('TokenStore: a clear says whether a token is left', () => {
  const LEFT = { tokenLeft: true }
  const GONE = { tokenLeft: false }
  const refusesToRemove = () => {
    failKeychain('delete')
    failKeychain('set')
  }

  it('when the keychain keeps it, and not when it was overwritten', async () => {
    await store().setSessionToken('token-old', ENV)
    failKeychain('delete')
    expect(await store().clearSessionToken(ENV)).toEqual(GONE)

    resetFaults()
    await store().setSessionToken('token-old', ENV)
    refusesToRemove()
    expect(await store().clearSessionToken(ENV)).toEqual(LEFT)
    resetFaults()
    expect(await store().getSessionToken(ENV)).toBe('token-old')
  })

  it('also in the slots of earlier versions', async () => {
    system.entries.set(slot(ALIAS), 'token-alias')
    refusesToRemove()
    expect(await store().clearSessionToken(ENV)).toEqual(GONE)
    expect(await store().clearSessionToken(ENV, { legacyEnvKeys: [ALIAS] })).toEqual(LEFT)
  })

  it('when a keychain that held it cannot be read either', async () => {
    await store().setSessionToken('token-old', ENV)
    refusesToRemove()
    failKeychain('get')
    expect(await store().clearSessionToken(ENV)).toEqual(LEFT)
  })

  it.each([
    ['the global slot', () => plainFile()],
    ['an earlier slot', () => plainFile(ALIAS)],
  ])('also with an old file in %s', async (_slot, oldFile) => {
    await store().setSessionToken('token-live', ENV)
    await fs.writeFile(oldFile(), plainContent('token-ancient'))
    refusesToRemove()
    failKeychain('get')
    expect(await store().clearSessionToken(ENV, { legacyEnvKeys: [ALIAS] })).toEqual(LEFT)
    resetFaults()
    expect(await store().getSessionToken(ENV)).toBe('token-live')
  })

  it('when the keychain keeps the one of the global slot', async () => {
    system.entries.set(GLOBAL_SLOT, 'token-global')
    refusesToRemove()
    expect(await store().clearSessionToken(ENV)).toEqual(LEFT)
    resetFaults()
    expect(await store().getSessionToken(ENV)).toBe('token-global')
  })

  it.each([
    ['the global slot', () => plainFile()],
    ['an earlier slot', () => plainFile(ALIAS)],
  ])('when a file of %s can be neither removed nor emptied', async (_slot, oldFile) => {
    await fs.writeFile(oldFile(), plainContent('token-ancient'))
    files.removable = false
    files.writable = false
    expect(await store().clearSessionToken(ENV, { legacyEnvKeys: [ALIAS] })).toEqual(LEFT)
    resetFaults()
    expect(await store().getSessionToken(ENV, { legacyEnvKeys: [ALIAS] })).toBe('token-ancient')
  })

  it('when nobody can look at its file', async () => {
    await saveToFile('token-old', ENV, true)
    files.removable = false
    files.writable = false
    vi.spyOn(fs, 'stat').mockRejectedValue(ioError('EACCES'))
    expect(await store().clearSessionToken(ENV)).toEqual(LEFT)
  })

  it('when the directory of the files cannot be reached', async () => {
    await saveToFile('token-old', ENV, true)
    const unreachable = vi.spyOn(fs, 'mkdir').mockRejectedValue(ioError('EACCES'))
    expect(await store().clearSessionToken(ENV)).toEqual(LEFT)
    unreachable.mockRestore()
    expect(await store().getSessionToken(ENV)).toBe('token-old')
  })

  it('not on a machine without a keychain service, whose token was in a file', async () => {
    refusesToRemove()
    failKeychain('get')
    await store().setSessionToken('token-old', ENV)
    expect(await store().clearSessionToken(ENV)).toEqual(GONE)
    resetFaults()
    expect(await store().getSessionToken(ENV)).toBeNull()
  })

  it('when its file can be neither removed nor emptied, and not when it was emptied', async () => {
    await saveToFile('token-old', ENV, true)
    files.removable = false
    expect(await store().clearSessionToken(ENV)).toEqual(GONE)

    files.removable = true
    await saveToFile('token-old', ENV, true)
    files.removable = false
    files.writable = false
    expect(await store().clearSessionToken(ENV)).toEqual(LEFT)
  })
})

describe('TokenStore: a clear that fails does not bring the session back', () => {
  it('retries a refused keychain delete once and leaves no entry', async () => {
    await store().setSessionToken('token-old', ENV)
    failKeychain('delete', 1, slot(ENV))
    // Overwriting is refused too, so only the second delete can clear the entry.
    failKeychain('set')
    await store().clearSessionToken(ENV)
    resetFaults()

    expect(system.entries.has(slot(ENV))).toBe(false)
    expect(await store().getSessionToken(ENV)).toBeNull()
  })

  it('overwrites the entry when the keychain keeps refusing to delete it', async () => {
    await store().setSessionToken('token-old', ENV)
    failKeychain('delete')
    await store().clearSessionToken(ENV)
    resetFaults()

    expect(system.entries.get(slot(ENV))).not.toContain('token-old')
    expect(await store().getSessionToken(ENV)).toBeNull()
  })

  it('stores and clears normally over an entry that was overwritten', async () => {
    await store().setSessionToken('token-old', ENV)
    failKeychain('delete')
    await store().clearSessionToken(ENV)
    resetFaults()

    await store().setSessionToken('token-new', ENV)
    expect(await store().getSessionToken(ENV)).toBe('token-new')
    await store().clearSessionToken(ENV)
    expect(system.entries.size).toBe(0)
  })

  it('does not migrate an overwritten entry from an older slot', async () => {
    system.entries.set(slot(ALIAS), 'token-alias')
    system.entries.set(GLOBAL_SLOT, 'token-global')
    failKeychain('delete')
    await store().clearSessionToken(ENV, { legacyEnvKeys: [ALIAS] })
    resetFaults()
    // Without its own entry, the read reaches both older slots.
    system.entries.delete(slot(ENV))
    expect([...system.entries.keys()].sort()).toEqual([GLOBAL_SLOT, slot(ALIAS)])

    expect(await store().getSessionToken(ENV, { legacyEnvKeys: [ALIAS] })).toBeNull()
    expect(system.entries.has(slot(ENV))).toBe(false)
  })

  it.each([
    { copy: 'encrypted', cipherAvailable: true },
    { copy: 'plain-text', cipherAvailable: false },
  ])('empties the $copy file when it cannot be removed', async ({ cipherAvailable }) => {
    await saveToFile('token-old', ENV, cipherAvailable)
    files.removable = false
    await store().clearSessionToken(ENV)

    expect(await store().getSessionToken(ENV)).toBeNull()
  })

  it.each([
    { copy: 'encrypted', file: encryptedFile, content: 'encrypted:token-old' },
    { copy: 'plain-text', file: plainFile, content: plainContent('token-old') },
  ])('empties the older $copy files too', async ({ file, content }) => {
    await fs.writeFile(file(ALIAS), content)
    await fs.writeFile(file(), content)
    files.removable = false
    await store().clearSessionToken(ENV, { legacyEnvKeys: [ALIAS] })

    expect(await store().getSessionToken(ENV, { legacyEnvKeys: [ALIAS] })).toBeNull()
  })
})

describe('TokenStore: a migrated token is not migrated twice', () => {
  const legacyEnvKeys = [ALIAS]

  /** A save that no store takes empties the slot, so the next read looks at the older ones. */
  async function emptySlotByFailedSave() {
    failKeychain('set')
    files.replaceable = false
    await expect(store().setSessionToken('token-lost', ENV)).rejects.toThrow('ENOSPC')
    resetFaults()
  }

  it.each([
    { source: 'environment', account: slot(ALIAS) },
    { source: 'global', account: GLOBAL_SLOT },
  ])('from a $source keychain entry that cannot be deleted', async ({ account }) => {
    system.entries.set(account, 'token-old')
    failKeychain('delete')
    expect(await store().getSessionToken(ENV, { legacyEnvKeys })).toBe('token-old')
    resetFaults()

    await emptySlotByFailedSave()
    expect(await store().getSessionToken(ENV, { legacyEnvKeys })).toBeNull()
  })

  it.each([
    { source: 'environment encrypted', file: () => encryptedFile(ALIAS), encrypted: true },
    { source: 'environment plain-text', file: () => plainFile(ALIAS), encrypted: false },
    { source: 'global encrypted', file: () => encryptedFile(), encrypted: true },
    { source: 'global plain-text', file: () => plainFile(), encrypted: false },
  ])('from a $source file that cannot be removed', async ({ file, encrypted }) => {
    await fs.writeFile(file(), encrypted ? 'encrypted:token-old' : plainContent('token-old'))
    files.removable = false
    expect(await store().getSessionToken(ENV, { legacyEnvKeys })).toBe('token-old')
    resetFaults()

    await emptySlotByFailedSave()
    expect(await store().getSessionToken(ENV, { legacyEnvKeys })).toBeNull()
  })
})

describe('TokenStore: an unreadable slot is not an empty one', () => {
  const legacyEnvKeys = [ALIAS]
  const seedGlobalFile = () => fs.writeFile(plainFile(), plainContent('token-legacy'))
  const read = () => store().getSessionToken(ENV, { legacyEnvKeys })

  it('keeps the current entry when only it cannot be read and the keychain takes no writes', async () => {
    await store().setSessionToken('token-current', ENV)
    system.entries.set(GLOBAL_SLOT, 'token-legacy')
    failKeychain('get', ALWAYS, slot(ENV))
    failKeychain('set')
    expect(await read()).toBeNull()
    resetFaults()

    expect(await read()).toBe('token-current')
  })

  it('keeps the current entry when no keychain read works and an older file exists', async () => {
    await store().setSessionToken('token-current', ENV)
    await seedGlobalFile()
    failKeychain('get')
    failKeychain('set')
    expect(await read()).toBeNull()
    resetFaults()

    expect(await read()).toBe('token-current')
  })

  it('keeps the current entry when the migrated file could not be written either', async () => {
    await store().setSessionToken('token-current', ENV)
    await seedGlobalFile()
    failKeychain('get')
    failKeychain('set')
    files.replaceable = false
    expect(await read()).toBeNull()
    resetFaults()

    expect(await read()).toBe('token-current')
  })

  it('keeps the encrypted file on a start without encryption', async () => {
    await saveToFile('token-current')
    await seedGlobalFile()
    system.cipherAvailable = false
    failKeychain('set')
    expect(await read()).toBeNull()
    resetFaults()

    expect(await read()).toBe('token-current')
  })

  it('keeps the current entry when the keychain cannot be read but takes writes', async () => {
    await saveToFile('token-older')
    await store().setSessionToken('token-current', ENV)
    await seedGlobalFile()
    failKeychain('get')
    expect(await read()).toBeNull()
    resetFaults()

    expect(await read()).toBe('token-current')
  })

  it('does not skip an unreadable older slot to migrate an even older one', async () => {
    system.entries.set(slot(ALIAS), 'token-alias')
    await seedGlobalFile()
    failKeychain('get', ALWAYS, slot(ALIAS))
    expect(await read()).toBeNull()
    resetFaults()

    expect(await read()).toBe('token-alias')
  })

  it('does not migrate an even older token when the newer one cannot be saved', async () => {
    system.entries.set(slot(ALIAS), 'token-alias')
    await seedGlobalFile()
    failKeychain('set', 1, slot(ENV))
    const rename = vi.mocked(fs.rename).getMockImplementation()!
    vi.mocked(fs.rename).mockRejectedValueOnce(ioError('ENOSPC')).mockImplementation(rename)
    expect(await read()).toBeNull()

    expect(await read()).toBe('token-alias')
  })

  // Such a keychain never proves the new slot empty, so the token of the previous env key is not
  // migrated. The accepted cost is one login for each change of env key.
  it('asks for one login per env key when the keychain refuses every call', async () => {
    for (const call of ['get', 'set', 'delete'] as const) failKeychain(call)
    let logins = 0
    /** One app start: restores the saved token, or logs in when there is none. */
    const start = async (envKey: string, olderEnvKeys: string[]) => {
      const restored = await store().getSessionToken(envKey, { legacyEnvKeys: olderEnvKeys })
      if (restored !== null) return restored
      logins += 1
      await store().setSessionToken(`token-login-${logins}`, envKey)
      return 'login'
    }

    expect(await start(ALIAS, [])).toBe('login')
    expect(await start(ALIAS, [])).toBe('token-login-1')
    // Discovery adds the RPC endpoint, which changes the env key.
    expect(await start(ENV, legacyEnvKeys)).toBe('login')
    // The previous file is still there, and the current one is read before it.
    await expect(fs.access(encryptedFile(ALIAS))).resolves.toBeUndefined()
    for (let restart = 0; restart < 3; restart += 1) {
      expect(await start(ENV, legacyEnvKeys)).toBe('token-login-2')
    }
    expect(logins).toBe(2)

    await store().clearSessionToken(ENV, { legacyEnvKeys })
    expect(await fs.readdir(userDataDir)).toEqual([])
    expect(await read()).toBeNull()
  })

  it('migrates into a slot whose own file was emptied', async () => {
    await saveToFile('token-old')
    files.removable = false
    await store().clearSessionToken(ENV)
    system.entries.set(slot(ALIAS), 'token-alias')

    expect(await fs.readFile(encryptedFile(ENV), 'utf8')).toBe('')
    expect(await read()).toBe('token-alias')
  })

  it('still reads the own file of a slot whose keychain entry cannot be read', async () => {
    await saveToFile('token-current')
    await seedGlobalFile()
    failKeychain('get')

    expect(await read()).toBe('token-current')
  })
})

describe('TokenStore: failure handling at its boundaries', () => {
  it('drains the removal of old copies before macOS quits', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    await saveToFile('token-old')
    const unlink = vi.mocked(fs.unlink).getMockImplementation()!
    let removalStarted = false
    let allowRemoval!: () => void
    const removalAllowed = new Promise<void>(resolve => {
      allowRemoval = resolve
    })
    vi.mocked(fs.unlink).mockImplementation(async file => {
      removalStarted = true
      await removalAllowed
      return unlink(file)
    })
    Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' })
    try {
      const save = store().setSessionToken('token-new', ENV)
      await vi.waitFor(() => expect(removalStarted).toBe(true))
      expect(tokenStoreModule.closeTokenStoreAdmission()).toBe(true)
      let drained = false
      const drain = tokenStoreModule.waitForTokenStoreOperations().then(() => {
        drained = true
      })
      await new Promise(resolve => setImmediate(resolve))
      expect(drained).toBe(false)

      allowRemoval()
      await save
      await drain
      await expect(fs.access(encryptedFile(ENV))).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      allowRemoval()
      tokenStoreModule.openTokenStoreAdmission()
      Object.defineProperty(process, 'platform', platform)
    }
  })

  it('puts no token in a log or an error when every store fails', async () => {
    const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map(level =>
      vi.spyOn(console, level).mockImplementation(() => undefined)
    )
    await saveToFile('token-old')
    failKeychain('set')
    failKeychain('delete')
    files.removable = false
    files.writable = false
    files.replaceable = false

    const failure = await store()
      .setSessionToken('token-new', ENV)
      .then(
        () => null,
        (error: Error) => error
      )
    await store().clearSessionToken(ENV)

    expect(failure).toBeInstanceOf(Error)
    expect(`${failure?.message}\n${failure?.stack}`).not.toMatch(/token-(old|new)/)
    expect(JSON.stringify(logs.map(log => log.mock.calls))).not.toMatch(/token-(old|new)/)
  })
})

describe('TokenStore under random failures', () => {
  type Place = 'nowhere' | 'keychain' | 'encrypted' | 'plain'
  type Faults = {
    /** The slot whose keychain entry cannot be read. */
    unreadable: 'none' | 'all' | 'own' | 'alias' | 'global'
    /** Leading calls that fail, per account. */
    set: 0 | 1 | 2
    delete: 0 | 1 | 2
    removable: boolean
    writable: boolean
    replaceable: boolean
    cipherAvailable: boolean
    /** Changes that happen before the process dies in the middle of the operation. */
    diesAfter: number | null
  }
  type Operation = { kind: 'save'; token: string } | { kind: 'clear' } | { kind: 'read' }
  type Step = Operation & { faults: Faults }

  const NO_FAULTS: Faults = {
    unreadable: 'none',
    set: 0,
    delete: 0,
    removable: true,
    writable: true,
    replaceable: true,
    cipherAvailable: true,
    diesAfter: null,
  }
  const legacyEnvKeys = [ALIAS]
  const LEGACY_ALIAS = 'legacy-alias'
  const LEGACY_GLOBAL = 'legacy-global'

  const mostly = (value: boolean) =>
    fc.oneof({ weight: 3, arbitrary: fc.constant(value) }, { weight: 1, arbitrary: fc.boolean() })
  const faults: fc.Arbitrary<Faults> = fc.oneof(
    fc.constant(NO_FAULTS),
    fc.record({
      unreadable: fc.constantFrom('none', 'none', 'none', 'all', 'own', 'alias', 'global'),
      set: fc.constantFrom(0, 1, 2),
      delete: fc.constantFrom(0, 1, 2),
      removable: fc.boolean(),
      writable: mostly(true),
      replaceable: mostly(true),
      cipherAvailable: mostly(true),
      diesAfter: fc.oneof(
        { weight: 4, arbitrary: fc.constant(null) },
        { weight: 1, arbitrary: fc.nat({ max: 5 }) }
      ),
    })
  )
  const operation: fc.Arbitrary<Operation> = fc.oneof(
    fc.integer({ min: 1, max: 99 }).map(n => ({ kind: 'save' as const, token: `token-${n}` })),
    fc.constant({ kind: 'clear' as const }),
    fc.constant({ kind: 'read' as const })
  )
  const step: fc.Arbitrary<Step> = fc
    .tuple(operation, faults)
    .map(([op, planned]) => ({ ...op, faults: planned }))
  const place = fc.constantFrom<Place>('nowhere', 'keychain', 'encrypted', 'plain')

  function plan(planned: Faults) {
    resetFaults()
    const accounts = { own: slot(ENV), alias: slot(ALIAS), global: GLOBAL_SLOT }
    if (planned.unreadable === 'all') failKeychain('get')
    else if (planned.unreadable !== 'none') {
      failKeychain('get', ALWAYS, accounts[planned.unreadable])
    }
    for (const account of Object.values(accounts)) {
      failKeychain('set', planned.set, account)
      failKeychain('delete', planned.delete, account)
    }
    files.removable = planned.removable
    files.writable = planned.writable
    files.replaceable = planned.replaceable
    system.cipherAvailable = planned.cipherAvailable
    system.changesLeft = planned.diesAfter ?? ALWAYS
  }

  async function seed(at: Place, token: string, envKey?: string) {
    if (at === 'keychain') system.entries.set(envKey ? slot(envKey) : GLOBAL_SLOT, token)
    if (at === 'encrypted') await fs.writeFile(encryptedFile(envKey), `encrypted:${token}`)
    if (at === 'plain') await fs.writeFile(plainFile(envKey), plainContent(token))
  }

  it('reads the last confirmed value, or nothing', async () => {
    let exactReads = 0
    let looseReads = 0
    await fc.assert(
      fc.asyncProperty(
        place,
        place,
        fc.array(step, { minLength: 1, maxLength: 20 }),
        async (aliasAt, globalAt, steps) => {
          resetFaults()
          system.entries.clear()
          for (const name of await fs.readdir(userDataDir)) {
            await fs.rm(path.join(userDataDir, name))
          }
          await seed(aliasAt, LEGACY_ALIAS, ALIAS)
          await seed(globalAt, LEGACY_GLOBAL)

          const legacy: string[] = []
          if (aliasAt !== 'nowhere') legacy.push(LEGACY_ALIAS)
          if (globalAt !== 'nowhere') legacy.push(LEGACY_GLOBAL)
          // Every value this environment ever tried to hold, and those it may hold now.
          const own = new Set<string>()
          let possible = new Set<string | null>([null])
          // Older slots a read may still migrate. None while a confirmed save is in place.
          let migratable = legacy.slice(0, 1)
          let untouched = true

          const check = async (planned: Faults) => {
            const read = await store().getSessionToken(ENV, { legacyEnvKeys })
            if (read !== null && migratable.includes(read)) {
              own.add(read)
              possible = new Set([read])
              migratable = []
              return
            }
            const readable = planned.unreadable === 'none' && planned.cipherAvailable
            const allowed = new Set(possible)
            if (!readable) allowed.add(null)
            // With nothing in the way, the first older slot has to be migrated.
            if (planned === NO_FAULTS && untouched && migratable.length > 0) {
              allowed.delete(null)
            }
            if (allowed.size === 1) exactReads += 1
            else looseReads += 1
            expect([...allowed]).toContain(read)
          }

          for (const { faults: planned, ...current } of steps) {
            plan(planned)
            if (current.kind === 'read') {
              await check(planned)
              continue
            }
            untouched = false
            let confirmed = true
            if (current.kind === 'save') {
              own.add(current.token)
              await store()
                .setSessionToken(current.token, ENV)
                .catch(() => {
                  confirmed = false
                })
            } else {
              await store().clearSessionToken(ENV, { legacyEnvKeys })
            }
            if (system.died) confirmed = false

            const value = current.kind === 'save' ? current.token : null
            // A save spends its first keychain write on the token itself.
            const refusedWrites = current.kind === 'save' ? 2 : 1
            const keptOld =
              (planned.set >= refusedWrites && planned.delete === 2) ||
              (!planned.removable && !planned.writable)
            if (confirmed && !keptOld) possible = new Set([value])
            else if (keptOld) possible = new Set([value, null, ...own])
            else possible = new Set([...possible, value, null])
            const olderSlotsClosed = confirmed && (current.kind === 'save' || !keptOld)
            migratable = olderSlotsClosed ? [] : legacy
          }
          plan(NO_FAULTS)
          await check(NO_FAULTS)
        }
      ),
      { numRuns: 300 }
    )
    expect(exactReads).toBeGreaterThan(looseReads)
  }, 60_000)
})
