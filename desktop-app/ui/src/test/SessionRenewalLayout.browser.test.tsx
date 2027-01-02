// @vitest-environment node
import { expect, it } from 'vitest'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { type Page, chromium } from 'playwright'
import { createServer } from 'vite'
import type { SessionRenewalState } from '../../../src/types'

type TestWindow = Window & { notifySessionRenewal: (state: SessionRenewalState) => void }

/** The bridge of a signed-in window with nothing in it: every other call answers nothing. */
function installBridge() {
  const me = { id: 'user-a', email: 'a@example.test', name: 'A', teamId: 't', teamName: 'T' }
  const answers: Record<string, Record<string, unknown>> = {
    auth: {
      getSessionState: { authenticated: true, me, sessionGeneration: 1, sessionRenewal: 'ok' },
      getSessionGeneration: 1,
      getDependenciesHealth: { externalRestApi: { ok: true }, rpcProxy: { ok: true } },
      getRuntimeConfigState: { configured: true, isLocalhost: true, options: [] },
      getDesktopReleaseStatus: { checked: true, updateRequired: false },
      getBrowserSignInState: { attemptId: null, phase: 'idle' },
      getLoginMethods: {
        generation: 1,
        model: { kind: 'methods', provider: null, password: true },
      },
    },
    team: { directory: { items: [], currentTeamId: me.teamId } },
    access: {
      refreshCatalog: {
        userId: me.id,
        teamId: me.teamId,
        agentNames: ['agent-a'],
        userAgentNames: ['agent-a'],
        teamAgentNames: [],
        contextIds: [],
        userContextIds: [],
        teamContextIds: [],
        mcpServersByAgent: {},
        agentContextByName: {},
        agentProviderByName: {},
      },
    },
    approvals: { listPending: [] },
    catalog: { listSessions: { items: [] } },
    rpc: { listServers: { servers: [] }, listConnectors: { userId: me.id, agents: [] } },
    chat: { list: [], getIndex: { version: 1, chats: [] }, loadMessages: [] },
    gfs: { listAccessible: { items: [], nextCursor: null }, listPendingDeepLinks: { links: [] } },
    sandboxUi: { listApps: { apps: [] }, listPendingDeepLinks: { links: [] } },
    window: { getControlsState: { fullscreen: false, maximized: false } },
    workflows: { list: { items: [], count: 0 } },
  }
  const call = (namespace: string, method: string) => (argument: unknown) => {
    if (method === 'onSessionRenewalChanged')
      Object.assign(window, { notifySessionRenewal: argument })
    if (method.startsWith('on')) return () => undefined
    if (method.startsWith('subscribe')) return Promise.resolve(async () => undefined)
    if (method.endsWith('UserNavigationGeneration')) return 0
    return Promise.resolve(answers[namespace]?.[method])
  }
  const bridge = new Proxy(
    {},
    {
      get: (_target, namespace) =>
        new Proxy({}, { get: (_methods, method) => call(String(namespace), String(method)) }),
    }
  )
  Object.defineProperty(window, 'clerum', { configurable: true, value: bridge })
}

const geometry = (page: Page) =>
  page.evaluate(() => {
    const box = (selector: string) => {
      const element = document.querySelector(selector)
      if (!element) throw new Error(`${selector} is not on the page`)
      return element.getBoundingClientRect()
    }
    const notice = document.querySelector('.content-panel > [role="status"] .status-banner')
    return {
      strip: Math.round(box('.chat-view-tabs').top),
      stripBottom: Math.round(box('.chat-view-tabs').bottom),
      drawer: Math.round(box('.chat-drawer').top),
      notice: notice ? Math.round(notice.getBoundingClientRect().height) : 0,
    }
  })

it('keeps the chat drawer under the tabs while the session notice comes, changes and goes', async () => {
  const uiRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
  const vite = await createServer({
    configFile: path.join(uiRoot, 'vite.config.ts'),
    root: uiRoot,
    server: { host: '127.0.0.1', port: 0, strictPort: false },
  })
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
  try {
    await vite.listen()
    browser = await chromium.launch()
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
    await page.addInitScript(installBridge)
    await page.goto(vite.resolvedUrls!.local[0]!)
    await page.getByTestId('nav-files').click()
    await page.getByRole('button', { name: 'Open chat drawer' }).click()
    await page.locator('.chat-drawer').waitFor()

    // The region that will carry the notice takes no room until then.
    expect(
      await page.evaluate(() => {
        const top = () => document.querySelector('.chat-view-tabs')!.getBoundingClientRect().top
        const before = top()
        const region = [...document.querySelectorAll('.content-panel > [role="status"]')]
        region.forEach(element => element.remove())
        const moved = before - top()
        document.querySelector('.content-panel')!.prepend(...region)
        return { regions: region.length, moved }
      })
    ).toEqual({ regions: 1, moved: 0 })

    // Below the second one the panel has no room for the drawer, and it hides.
    for (const width of [1280, 1080]) {
      await page.setViewportSize({ width, height: 800 })
      const quiet = await geometry(page)
      expect(quiet.drawer, `${width} quiet`).toBeGreaterThanOrEqual(quiet.stripBottom)
      expect(quiet.notice).toBe(0)
      for (const state of ['unrenewed', 'upgrade', 'ok'] as const) {
        await page.evaluate(
          next => (window as unknown as TestWindow).notifySessionRenewal(next),
          state
        )
        await expect
          .poll(async () => (await geometry(page)).notice > 0, { message: state })
          .toBe(state !== 'ok')
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)))
        const shown = await geometry(page)
        const moved = shown.stripBottom - quiet.stripBottom
        expect(shown.drawer - quiet.drawer, `${width} ${state}`).toBe(moved)
        if (state === 'ok') expect(shown).toEqual(quiet)
        else expect(moved, `${width} ${state}`).toBeGreaterThanOrEqual(shown.notice)
      }
    }
  } finally {
    await browser?.close()
    await vite.close()
  }
}, 60_000)
