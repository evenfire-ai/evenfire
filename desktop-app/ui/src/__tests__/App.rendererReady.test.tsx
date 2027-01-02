// @vitest-environment jsdom
/**
 * When the window tells main that it can receive the links that wait there. Too early, a link finds
 * the session unresolved and is rejected; never, and it waits for good.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { onlineManager } from '@tanstack/react-query'
import { act, waitFor } from '@testing-library/react'
import {
  installShellBridge,
  renderApp,
  setUpShellEnvironment,
  settle,
  tearDownShellEnvironment,
} from './__fixtures__/appShellHarness'

beforeEach(() => setUpShellEnvironment({ timeline: [], step: 'boot' }))
afterEach(() => {
  onlineManager.setOnline(true)
  return tearDownShellEnvironment()
})

function held<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve
    reject = onReject
  })
  return { promise, resolve, reject }
}

/** The app starting, with the answers about the session and the catalog in the hands of the test. */
async function start() {
  const bridge = installShellBridge()
  const answers = { session: bridge.auth.getSessionState, catalog: bridge.access.refreshCatalog }
  const session = held<unknown>()
  const catalog = held<unknown>()
  bridge.auth.getSessionState = vi.fn(() => session.promise)
  bridge.access.refreshCatalog = vi.fn(() => catalog.promise)
  renderApp()
  await settle()
  const ready = bridge.app.rendererReady
  return { bridge, answers, session, catalog, ready }
}

it('says so once, when the session and its first data are in', async () => {
  const { answers, session, catalog, ready } = await start()
  expect(ready).not.toHaveBeenCalled()

  await act(async () => session.resolve(await answers.session()))
  await settle()
  expect(ready).not.toHaveBeenCalled()

  await act(async () => catalog.resolve(await answers.catalog()))
  await waitFor(() => expect(ready).toHaveBeenCalledTimes(1))
  await settle()
  expect(ready).toHaveBeenCalledTimes(1)
})

it('says so with nobody inside, without asking for any data', async () => {
  const { bridge, session, ready } = await start()
  await act(async () => session.resolve({ authenticated: false, me: null, sessionGeneration: 0 }))
  await waitFor(() => expect(ready).toHaveBeenCalledTimes(1))
  expect(bridge.access.refreshCatalog).not.toHaveBeenCalled()
})

it('says so although the session could not be read', async () => {
  const { session, ready } = await start()
  await act(async () => session.reject(new Error('main did not answer')))
  await waitFor(() => expect(ready).toHaveBeenCalledTimes(1))
})

it('says so although the first data could not be loaded', async () => {
  const { answers, session, catalog, ready } = await start()
  await act(async () => session.resolve(await answers.session()))
  await act(async () => catalog.reject(new Error('The operation was aborted due to timeout')))
  await waitFor(() => expect(ready).toHaveBeenCalledTimes(1))
})

it('says so although the network dropped before the first data was asked for', async () => {
  const { answers, session, catalog, ready } = await start()
  act(() => onlineManager.setOnline(false))
  await act(async () => session.resolve(await answers.session()))
  await act(async () => catalog.reject(new Error('fetch failed')))
  await waitFor(() => expect(ready).toHaveBeenCalledTimes(1))
  expect(onlineManager.isOnline()).toBe(false)
})
