// @vitest-environment node
import { describe, expect, it } from 'vitest'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { type Page, chromium } from 'playwright'
import { createServer } from 'vite'
import {
  affordancesFailureMessage,
  resolveResource,
  resolvedDirectory,
  resolvedFile,
} from '../gfs/__fixtures__/gfsProducerFixtures'
import {
  appServiceAffordanceProducer,
  heldPermissionResponse,
} from '../gfs/__fixtures__/permissionProducerFixtures'

const longMarkdown = [
  '# Long preview',
  '',
  '```mermaid',
  'flowchart LR',
  '  A --> B',
  '```',
  '',
  ...Array.from({ length: 420 }, (_, index) => `Paragraph ${index}: ${'long content '.repeat(14)}`),
].join('\n')
const shortMarkdown = '# Short preview\n\nOne paragraph.'
const plainText = 'A short text preview.\nSecond line.'

async function geometry(page: Page, bodySelector: string, headerSelector = 'header') {
  return page.evaluate(
    ({ bodySelector, headerSelector }) => {
      const content = document.querySelector<HTMLElement>('.da-gfs-preview-content')
      const slot = document.querySelector<HTMLElement>('.da-gfs-preview-permission-notices')
      const header = content?.querySelector<HTMLElement>(headerSelector)
      const body = content?.querySelector<HTMLElement>(bodySelector)
      if (!content || !slot || !header || !body) {
        throw new Error(`Preview layout nodes missing for ${bodySelector}`)
      }
      const rect = (element: HTMLElement) => {
        const box = element.getBoundingClientRect()
        return { top: box.top, bottom: box.bottom, height: box.height }
      }
      return {
        content: rect(content),
        slot: rect(slot),
        header: rect(header),
        body: rect(body),
      }
    },
    { bodySelector, headerSelector }
  )
}

function expectBodyInRemainingTrack(layout: Awaited<ReturnType<typeof geometry>>) {
  expect(layout.body.top, 'body starts after the auto-sized header').toBeGreaterThanOrEqual(
    layout.header.bottom - 1
  )
  expect(layout.body.bottom, 'body stays within the bounded preview content').toBeLessThanOrEqual(
    layout.content.bottom + 1
  )
  expect(layout.body.height, 'body receives the remaining bounded height').toBeGreaterThan(240)
  expect(layout.header.height, 'header remains auto-sized').toBeGreaterThan(30)
  expect(layout.header.height, 'header does not stretch into the content track').toBeLessThan(110)
}

describe('FilePreviewPage real Chromium layout contract', () => {
  it('keeps notices, headers, real preview bodies, and viewer controls in bounded grid tracks', async () => {
    const uiRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
    const vite = await createServer({
      configFile: path.join(uiRoot, 'vite.config.ts'),
      root: uiRoot,
      server: { host: '127.0.0.1', port: 0, strictPort: false },
    })
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
    try {
      const fileNames = ['long.md', 'short.md', 'notes.txt', 'large.png', 'clip.mp4', 'gone.md']
      const resources = Object.fromEntries(
        await Promise.all(
          fileNames.map(async fileName => [
            fileName,
            await resolveResource(
              resolvedFile('preview-file', fileName, {
                gfsUri: 'gfs://main/preview-file',
                parentResourceId: 'preview-parent',
              })
            ),
          ])
        )
      )
      const parent = await resolveResource(
        resolvedDirectory('preview-parent', 'Preview folder', {
          gfsUri: 'gfs://main/preview-parent',
        })
      )
      const produceAffordance = appServiceAffordanceProducer(async () =>
        heldPermissionResponse(['read', 'write', 'delete', 'manage_acl', 'share'])
      )
      const success = await produceAffordance('preview-file', 'main')
      const parentSuccess = await produceAffordance('preview-parent', 'main')
      const permissionError = await affordancesFailureMessage(
        503,
        { code: 'unavailable', message: 'permission service temporarily unavailable' },
        'preview-file'
      )

      await vite.listen()
      const address = vite.httpServer?.address()
      if (!address || typeof address === 'string') throw new Error('Vite test server did not bind')
      browser = await chromium.launch({ headless: true })
      const page = await browser.newPage({ viewport: { width: 1100, height: 760 } })
      page.setDefaultTimeout(10_000)
      await page.addInitScript(
        ({
          resources,
          parent,
          success,
          parentSuccess,
          permissionError,
          longMarkdown,
          shortMarkdown,
          plainText,
        }) => {
          const dataUrl = (() => {
            const canvas = document.createElement('canvas')
            canvas.width = 2400
            canvas.height = 1600
            const context = canvas.getContext('2d')
            if (!context) throw new Error('Canvas is unavailable')
            context.fillStyle = 'steelblue'
            context.fillRect(0, 0, canvas.width, canvas.height)
            return canvas.toDataURL('image/png')
          })()
          const encodedImage = dataUrl.split(',')[1]
          if (!encodedImage) throw new Error('Canvas did not produce a PNG data URI')
          const imageBytes = Uint8Array.from(atob(encodedImage), char => char.charCodeAt(0))
          const asBuffer = (text: string) => new TextEncoder().encode(text).buffer
          window.clerum = {
            auth: { getSessionGeneration: async () => 0 },
            gfs: {
              resolve: async (uri: string) => {
                if (uri === 'gfs://main/preview-parent') return structuredClone(parent)
                if (uri === 'gfs://main/preview-file') {
                  const name = new URLSearchParams(location.search).get('name') ?? 'long.md'
                  return structuredClone(resources[name])
                }
                throw new Error(`Unexpected preview resource: ${uri}`)
              },
              affordances: async (id: string) => {
                if (
                  new URLSearchParams(location.search).get('notice') === '1' &&
                  id === 'preview-file'
                ) {
                  throw new Error(permissionError)
                }
                return structuredClone(id === 'preview-parent' ? parentSuccess : success)
              },
              downloadPreview: async () => {
                const name = new URLSearchParams(location.search).get('name') ?? 'long.md'
                const bytes =
                  name === 'large.png'
                    ? imageBytes.buffer
                    : asBuffer(
                        name === 'short.md'
                          ? shortMarkdown
                          : name === 'notes.txt'
                            ? plainText
                            : longMarkdown
                      )
                return { bytes }
              },
            },
          } as unknown as Window['clerum']
        },
        {
          resources,
          parent,
          success,
          parentSuccess,
          permissionError,
          longMarkdown,
          shortMarkdown,
          plainText,
        }
      )

      const url = `http://127.0.0.1:${address.port}/file-preview-page-layout.html`
      const open = async (name: string, params = '', expectTitle = true) => {
        await page.goto(`${url}?name=${encodeURIComponent(name)}${params}`, {
          waitUntil: 'domcontentloaded',
        })
        if (expectTitle) await page.getByRole('heading', { name, level: 2 }).waitFor()
        else await page.getByRole('heading', { name: 'File unavailable', level: 3 }).waitFor()
        await page.locator('.da-gfs-preview-permission-notices').waitFor({ state: 'attached' })
      }
      const assertHeaderTargets = async (name: string) => {
        const title = page.getByRole('heading', { name, level: 2 })
        const menuTrigger = page.getByRole('button', { name: `Options for ${name}` })
        for (const target of [title, menuTrigger]) {
          const box = await target.boundingBox()
          expect(box, `${name} header target has geometry`).toBeTruthy()
          const point = { x: box!.x + box!.width / 2, y: box!.y + box!.height / 2 }
          expect(
            await target.evaluate((element, position) => {
              const hit = document.elementFromPoint(position.x, position.y)
              return Boolean(hit && element.contains(hit))
            }, point)
          ).toBe(true)
        }
        await menuTrigger.click()
        await page.getByRole('menu', { name: `Actions for ${name}` }).waitFor()
        await page.keyboard.press('Escape')
      }

      await open('long.md')
      const longArticle = page.getByRole('article', { name: 'Markdown preview of long.md' })
      await longArticle.waitFor()
      const longLayout = await geometry(page, '.da-gfs-markdown-preview-dialog__body')
      expect(longLayout.slot.height, 'empty notice slot collapses').toBeLessThan(2)
      expect(longLayout.header.top).toBeGreaterThanOrEqual(longLayout.content.top - 1)
      expectBodyInRemainingTrack(longLayout)
      expect(
        await page
          .locator('.da-gfs-markdown-preview-dialog__body')
          .evaluate(el => el.scrollHeight > el.clientHeight),
        'long Markdown scrolls inside the bounded body'
      ).toBe(true)
      await assertHeaderTargets('long.md')

      const diagramButton = longArticle.getByRole('button', {
        name: 'Open Mermaid diagram preview',
      })
      await diagramButton.click()
      await expect
        .poll(() => page.locator('.da-gfs-preview-content').getAttribute('inert'))
        .toBe('')
      await page.getByRole('button', { name: 'Application action' }).click()
      expect(await page.evaluate(() => window.__filePreviewLayoutOutsideClicks)).toBe(1)
      await page.getByRole('button', { name: 'Close diagram preview' }).click()
      await expect
        .poll(() => page.locator('.da-gfs-preview-content').getAttribute('inert'))
        .toBeNull()
      await assertHeaderTargets('long.md')

      for (const [name, selector] of [
        ['short.md', '.da-gfs-markdown-preview-dialog__body'],
        ['notes.txt', '.da-gfs-markdown-preview-dialog__body'],
        ['clip.mp4', '.da-gfs-video-preview-dialog__body'],
      ] as const) {
        await open(name)
        const layout = await geometry(page, selector)
        expect(layout.slot.height, `${name}: empty notice slot collapses`).toBeLessThan(2)
        expectBodyInRemainingTrack(layout)
        await assertHeaderTargets(name)
      }

      await open('large.png')
      const image = page.getByRole('img', { name: 'Preview of large.png' })
      await image.waitFor()
      await expect
        .poll(() => image.evaluate(el => (el as HTMLImageElement).naturalWidth))
        .toBe(2400)
      const imageLayout = await geometry(page, '.da-gfs-image-preview-dialog__body')
      expect(imageLayout.slot.height).toBeLessThan(2)
      expectBodyInRemainingTrack(imageLayout)
      const imageBox = await image.boundingBox()
      expect(imageBox!.y).toBeGreaterThanOrEqual(imageLayout.header.bottom - 1)
      await assertHeaderTargets('large.png')

      await open('gone.md', '&unavailable=1', false)
      const unavailableLayout = await geometry(
        page,
        '.empty-state',
        '.da-gfs-preview-unavailable-actions'
      )
      expect(unavailableLayout.slot.height).toBeLessThan(2)
      expectBodyInRemainingTrack(unavailableLayout)
      await page.getByRole('heading', { name: 'File unavailable', level: 3 }).waitFor()

      await open('short.md', '&notice=1')
      await page
        .getByRole('alert')
        .filter({ hasText: 'Could not verify file permissions' })
        .waitFor()
      const noticeLayout = await geometry(page, '.da-gfs-markdown-preview-dialog__body')
      expect(
        noticeLayout.slot.height,
        'producer-backed permission notice has its own auto row'
      ).toBeGreaterThan(0)
      expect(noticeLayout.header.top).toBeGreaterThan(noticeLayout.slot.top)
      expectBodyInRemainingTrack(noticeLayout)
      await assertHeaderTargets('short.md')
    } finally {
      await browser?.close()
      await vite.close()
    }
  }, 120_000)
})
