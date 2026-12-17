import type { Mermaid } from 'mermaid'
import {
  GFS_MERMAID_APPEARANCE_CONFIG,
  GFS_MERMAID_CONFIG,
  GFS_MERMAID_RENDER_ID_PREFIX,
} from '@constants/gfsMermaid'
import type { ThemeMode } from '@/uiTypes'
import type { GfsMermaidStage } from './gfsMermaid.types'

type MermaidModule = { default: Mermaid }

/** A failed render, tagged with its stage; `cause` is the original error. */
export class GfsMermaidStageError extends Error {
  constructor(
    readonly stage: GfsMermaidStage,
    cause: unknown
  ) {
    super(`Mermaid ${stage} failed`, { cause })
    this.name = 'GfsMermaidStageError'
  }
}

const importMermaidModule = (): Promise<MermaidModule> => import('mermaid')

// Module-level state shared by every diagram (spec 140 A1 S1/S3).
let importMermaid: () => Promise<MermaidModule> = importMermaidModule
let mermaidLoader: Promise<Mermaid> | null = null
let renderTail: Promise<void> = Promise.resolve()
let renderSeq = 0

/**
 * True when a fence carries its own Mermaid settings: a `%%{…}%%` directive or its closing `}%%` marker, or front matter (first line `---`). The preview never loads or renders such a
 * fence (spec 140 R12), so a diagram cannot change labels, theme CSS or fonts.
 */
export function usesUnsupportedMermaidSettings(source: string): boolean {
  return source.trimStart().startsWith('---') || source.includes('%%{') || source.includes('}%%')
}

/**
 * Shares one lazy Mermaid import across the renderer. A failed import clears
 * the cache so a later request can retry.
 */
export function loadMermaid(): Promise<Mermaid> {
  if (mermaidLoader) return mermaidLoader
  const loader: Promise<Mermaid> = importMermaid()
    .then(({ default: mermaid }) => mermaid)
    .catch((error: unknown) => {
      // Let later requests retry the import and notify every current waiter.
      if (mermaidLoader === loader) mermaidLoader = null
      throw error
    })
  mermaidLoader = loader
  return loader
}

/**
 * Gives the SVG root explicit pixel `width`/`height` from its `viewBox`, since
 * Mermaid emits `width="100%"`, which leaves an `<img>` without a reliable
 * intrinsic size. Mermaid serializes its SVG as HTML (it can contain `&nbsp;`,
 * which is not XML), so it is parsed as HTML in an inert DOMParser document
 * and re-serialized as XML.
 */
function sizeSvgFromViewBox(svg: string): string {
  const root = new DOMParser().parseFromString(svg, 'text/html').body.firstElementChild
  if (root?.localName !== 'svg' || root.namespaceURI !== 'http://www.w3.org/2000/svg') {
    throw new Error('Mermaid output is not an SVG element')
  }
  const box = (root.getAttribute('viewBox') ?? '')
    .trim()
    .split(/[\s,]+/)
    .map(Number)
  const [, , width, height] = box
  if (
    box.length !== 4 ||
    !box.every(Number.isFinite) ||
    width === undefined ||
    height === undefined ||
    width <= 0 ||
    height <= 0
  ) {
    throw new Error('Mermaid output has no usable viewBox')
  }
  root.setAttribute('width', String(width))
  root.setAttribute('height', String(height))
  return new XMLSerializer().serializeToString(root)
}

/**
 * Renders Mermaid source to a `data:image/svg+xml;charset=utf-8,` URI for an
 * inert `<img>`. Mermaid itself draws into a temporary node in `document.body`
 * and removes it afterwards. Requests made during that live render are bounded
 * by the renderer CSP and, for `file:` URLs that name a host, by the
 * main-process file-host request guard (`src/fileHostRequestGuard.ts`), which
 * is the control; the locked configuration (`GFS_MERMAID_CONFIG.secure`) and
 * the preview's directive gate (`usesUnsupportedMermaidSettings`) are defence
 * in depth.
 *
 * Rejects with a `GfsMermaidStageError` when Mermaid cannot load, the source
 * cannot be rendered, or the output cannot be sized. Resolves `null` without
 * rendering when the caller retires its attempt before admission.
 */
export async function renderMermaidToDataUri(
  source: string,
  isCurrent: () => boolean = () => true,
  appearance: ThemeMode = 'light'
): Promise<string | null> {
  let mermaid: Mermaid
  try {
    mermaid = await loadMermaid()
  } catch (error) {
    throw new GfsMermaidStageError('load', error)
  }
  // Mermaid queues native renders, while initialize updates its shared settings
  // immediately. Hold this turn until the configured native render settles.
  const operation = renderTail.then(async () => {
    if (!isCurrent()) return null
    try {
      mermaid.initialize({ ...GFS_MERMAID_CONFIG, ...GFS_MERMAID_APPEARANCE_CONFIG[appearance] })
    } catch (error) {
      throw new GfsMermaidStageError('load', error)
    }
    try {
      return await mermaid.render(`${GFS_MERMAID_RENDER_ID_PREFIX}${++renderSeq}`, source)
    } catch (error) {
      throw new GfsMermaidStageError('render', error)
    }
  })
  // The individual caller observes its rejection; the next turn still runs.
  renderTail = operation.then(
    () => undefined,
    () => undefined
  )
  const result = await operation
  if (!result) return null
  try {
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(sizeSvgFromViewBox(result.svg))}`
  } catch (error) {
    throw new GfsMermaidStageError('size', error)
  }
}

/**
 * TEST-ONLY. Resets the shared loader, queue and render ID sequence, and optionally
 * replaces the `import('mermaid')` seam so a test can control when (and whether)
 * the module load settles. Production never calls this.
 */
export function resetGfsMermaidForTests(importer?: () => Promise<MermaidModule>): void {
  mermaidLoader = null
  renderTail = Promise.resolve()
  renderSeq = 0
  importMermaid = importer ?? importMermaidModule
}
