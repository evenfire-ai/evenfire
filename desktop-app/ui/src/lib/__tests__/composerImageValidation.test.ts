import { describe, expect, it } from 'vitest'
import {
  CODEX_COMPOSER_MAX_IMAGE_BYTES,
  CODEX_COMPOSER_MAX_IMAGE_DIMENSION,
  CODEX_COMPOSER_MAX_TOTAL_IMAGE_DECODED_BYTES,
  composerImageBudget,
} from '@constants/attachments'
import type { ComposerImageAttachment } from '../../uiTypes'
import { composerImageBudgetError } from '../composerImageValidation'

function image(
  id: string,
  sizeBytes: number,
  dataBase64 = 'iVBORw0KGgo='
): ComposerImageAttachment {
  return {
    id,
    name: `${id}.png`,
    mimeType: 'image/png',
    sizeBytes,
    dataBase64,
    previewDataUrl: `data:image/png;base64,${dataBase64}`,
  }
}

function pngWithDimensions(width: number, height: number): string {
  const bytes = new Uint8Array(24)
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82])
  new DataView(bytes.buffer).setUint32(16, width)
  new DataView(bytes.buffer).setUint32(20, height)
  return btoa(String.fromCharCode(...bytes))
}

describe('composerImageBudgetError', () => {
  it('checks destination per-image limits only for carried versions', () => {
    const carried = image('carried', CODEX_COMPOSER_MAX_IMAGE_BYTES + 1)
    const budget = composerImageBudget('codex-subscription')

    expect(composerImageBudgetError([carried], budget, ['carried'])).toContain(
      'carried.png is too large.'
    )
    expect(composerImageBudgetError([carried], budget, [])).toBeNull()
  })

  it('checks destination dimensions and the aggregate over the outgoing image set', () => {
    const oversized = image(
      'carried',
      1,
      pngWithDimensions(CODEX_COMPOSER_MAX_IMAGE_DIMENSION + 1, 64)
    )
    expect(
      composerImageBudgetError([oversized], composerImageBudget('codex-subscription'), ['carried'])
    ).toContain('Max resolution')

    const first = image('carried', CODEX_COMPOSER_MAX_IMAGE_BYTES)
    const second = image('same-agent', CODEX_COMPOSER_MAX_IMAGE_BYTES)
    expect(
      composerImageBudgetError([first, second], composerImageBudget('codex-subscription'), [
        'carried',
      ])
    ).toContain(`${CODEX_COMPOSER_MAX_TOTAL_IMAGE_DECODED_BYTES / (1024 * 1024)} MiB in total`)
  })
})
