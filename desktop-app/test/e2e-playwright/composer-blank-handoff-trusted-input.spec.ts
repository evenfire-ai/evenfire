import { expect, test } from '@playwright/test'

type HandoffWindow = Window & {
  __composerHandoff: {
    release: () => void
    savedChatId: string | null
    requests: Array<{ hostRef: string; content: string; threadId: string }>
  }
  clerum: Record<string, unknown>
}

test('trusted typing during blank-to-saved handoff stays on the originating composer', async ({
  page,
}) => {
  await page.addInitScript(() => {
    type CreateGate = { promise: Promise<void>; release: () => void }
    const makeCreateGate = (): CreateGate => {
      let resolve!: () => void
      const promise = new Promise<void>(done => {
        resolve = done
      })
      return { promise, release: resolve }
    }
    let nextCreateGate: CreateGate | null = makeCreateGate()
    let activeCreateGate: CreateGate | null = nextCreateGate
    let createCount = 0
    let savedChatId: string | null = null
    const chatRows: Array<Record<string, unknown>> = []
    const requests: Array<{ hostRef: string; content: string; threadId: string }> = []
    const me = {
      id: 'standalone-user',
      email: 'standalone@example.test',
      name: 'Standalone User',
      teamId: 'standalone-team',
      teamName: 'Standalone Team',
    }
    const hostRef = 'standalone-agent'
    const catalog = {
      userId: me.id,
      teamId: me.teamId,
      agentNames: [hostRef],
      userAgentNames: [hostRef],
      teamAgentNames: [],
      mcpServersByAgent: {},
      agentContextByName: {},
      agentProviderByName: {},
      contextIds: [],
      userContextIds: [],
      teamContextIds: [],
    }
    const handlers: Record<string, Record<string, (...args: unknown[]) => unknown>> = {
      auth: {
        getSessionState: async () => ({ authenticated: true, me, sessionGeneration: 1 }),
        getSessionGeneration: async () => 1,
        getDependenciesHealth: async () => ({
          externalRestApi: { ok: true },
          rpcProxy: { ok: true },
        }),
        getRuntimeConfigState: async () => ({
          configured: true,
          isLocalhost: true,
          selectorVisible: false,
          activeOptionId: null,
          options: [],
        }),
        getDesktopReleaseStatus: async () => ({
          checked: true,
          currentVersion: '0.1.250',
          latestVersion: '0.1.250',
          minimumVersion: '0.1.250',
          updateRequired: false,
          releaseUrl: '',
        }),
        getBrowserSignInState: async () => ({ attemptId: null, phase: 'idle' }),
        getLoginMethods: async () => ({
          generation: 1,
          model: { kind: 'methods', provider: null, password: true },
        }),
      },
      team: {
        directory: async () => ({ items: [], currentTeamId: me.teamId }),
        initialDirectory: async () => ({ items: [], currentTeamId: me.teamId }),
        list: async () => ({ items: [], currentTeamId: me.teamId }),
        members: async () => [],
      },
      access: { refreshCatalog: async () => catalog, getCatalog: async () => catalog },
      approvals: { listPending: async () => [] },
      rpc: {
        listServers: async () => ({ servers: [] }),
        listConnectors: async () => ({ userId: me.id, agents: [] }),
        prewarmHost: async () => ({ status: 'ok' }),
        invokeHostMessage: async (host, request) => {
          const payload = request as { content: string; threadId: string }
          requests.push({
            hostRef: String(host),
            content: payload.content,
            threadId: payload.threadId,
          })
          return { taskId: 'standalone-task' }
        },
        getTaskResult: async () => ({ response: 'READY' }),
        listSessions: async () => ({ items: [] }),
        getContextBreakdown: async () => ({ breakdown: null }),
        subscribeHostActivity: async () => async () => undefined,
        subscribeHostStatus: async () => async () => undefined,
        subscribeTaskProgress: async () => async () => undefined,
      },
      chat: {
        list: async () => chatRows,
        getIndex: async () => ({ sessions: chatRows, lastActiveChatId: savedChatId }),
        getLastActive: async () => savedChatId,
        create: async (agent, chatId) => {
          const gate = nextCreateGate
          nextCreateGate = null
          if (gate) {
            activeCreateGate = gate
            createCount += 1
            document.documentElement.dataset.composerHandoffCount = String(createCount)
            await gate.promise
          }
          const now = new Date().toISOString()
          const row = {
            agentRef: String(agent),
            chatId: String(chatId),
            title: 'New Chat',
            createdAt: now,
            updatedAt: now,
          }
          chatRows.push(row)
          return row
        },
        setLastActive: async (_agent, chatId) => {
          savedChatId = String(chatId)
        },
        loadMessages: async () => [],
        appendMessages: async () => undefined,
        upsertMessages: async () => undefined,
        replaceMessages: async () => undefined,
        getBindingGeneration: async () => 1,
        dismissOnboarding: async () => undefined,
      },
      window: {
        getControlsState: async () => ({ fullscreen: false, maximized: false }),
      },
      workflows: { list: async () => ({ items: [], count: 0 }) },
    }
    const defaultMethod =
      (namespace: string, method: string) =>
      (..._args: unknown[]) => {
        if (method.startsWith('on')) return () => undefined
        if (method.startsWith('subscribe')) return Promise.resolve(async () => undefined)
        if (method === 'getUserNavigationGeneration') return 0
        if (method === 'advanceUserNavigationGeneration') return 1
        return Promise.resolve(undefined)
      }
    const bridge = new Proxy(
      {},
      {
        get: (_target, namespaceKey) => {
          const namespace = String(namespaceKey)
          return new Proxy(handlers[namespace] ?? {}, {
            get: (methods, methodKey) => {
              const method = String(methodKey)
              return methods[method] ?? defaultMethod(namespace, method)
            },
          })
        },
      }
    )
    Object.defineProperty(window, 'clerum', { configurable: true, value: bridge })
    Object.defineProperty(window, '__composerHandoff', {
      configurable: true,
      value: {
        release: () => activeCreateGate?.release(),
        get savedChatId() {
          return savedChatId
        },
        requests,
      },
    })
  })
  page.on('pageerror', error => console.error('[standalone-renderer]', error))
  page.on('console', message => {
    if (message.type() === 'error') console.error('[standalone-console]', message.text())
  })
  await page.goto('/')

  const composer = page.getByTestId('chat-input')
  const sendButton = page.getByTestId('send-button')
  const capturedText = 'Please reply with one short word: READY.'
  await expect(composer).toBeEnabled()
  await page.getByTestId('nav-new-chat').click()
  await expect(composer).toHaveValue('')
  await composer.fill(capturedText)

  const originatingTextarea = await composer.elementHandle()
  if (!originatingTextarea) throw new Error('The originating composer textarea was not mounted')
  await originatingTextarea.evaluate(element => {
    const root = document.documentElement
    root.dataset.composerTrustedInputs = '0'
    root.dataset.composerUntrustedInputs = '0'
    element.addEventListener('input', event => {
      const key =
        event.isTrusted && event.target === element
          ? 'composerTrustedInputs'
          : 'composerUntrustedInputs'
      root.dataset[key] = String(Number(root.dataset[key] ?? '0') + 1)
    })
  })

  await sendButton.click()
  await expect(page.locator('html')).toHaveAttribute('data-composer-handoff-count', '1')
  expect(await originatingTextarea.evaluate(element => element.isConnected)).toBe(true)

  const followUpText = ' typed with trusted keys while the handoff is held'
  const savedDraftText = `${capturedText}${followUpText}`
  await originatingTextarea.focus()
  await page.keyboard.type(followUpText)
  await expect(composer).toHaveValue(savedDraftText)
  await expect(page.locator('html')).toHaveAttribute(
    'data-composer-trusted-inputs',
    String(followUpText.length)
  )
  await expect(page.locator('html')).toHaveAttribute('data-composer-untrusted-inputs', '0')

  await page.evaluate(() => (window as HandoffWindow).__composerHandoff.release())
  await expect(composer).toHaveValue(savedDraftText)
  expect(await originatingTextarea.evaluate(element => element.isConnected)).toBe(true)
  expect(
    await originatingTextarea.evaluate(
      element => element === document.querySelector('[data-testid="chat-input"]')
    )
  ).toBe(true)
  const savedChatId = await page.evaluate(
    () => (window as HandoffWindow).__composerHandoff.savedChatId
  )
  expect(savedChatId).toBeTruthy()
  await expect
    .poll(() => page.evaluate(() => (window as HandoffWindow).__composerHandoff.requests))
    .toEqual([
      {
        hostRef: 'standalone-agent',
        content: capturedText,
        threadId: savedChatId,
      },
    ])
  await expect(page.getByTestId('chat-input')).toHaveValue(savedDraftText)

  const editedSavedText = `${savedDraftText} with a normal saved-composer edit`
  await composer.fill(editedSavedText)
  await expect(composer).toHaveValue(editedSavedText)
  await expect(sendButton).toBeEnabled()
  await sendButton.click()
  await expect
    .poll(() => page.evaluate(() => (window as HandoffWindow).__composerHandoff.requests))
    .toHaveLength(2)
  const requests = await page.evaluate(() => (window as HandoffWindow).__composerHandoff.requests)
  expect(requests[0]).toEqual({
    hostRef: 'standalone-agent',
    content: capturedText,
    threadId: savedChatId,
  })
  expect(requests[1]).toMatchObject({
    hostRef: 'standalone-agent',
    content: editedSavedText,
  })
  expect(requests[1]?.threadId).toBeTruthy()
  await expect(composer).toHaveValue('')
})
