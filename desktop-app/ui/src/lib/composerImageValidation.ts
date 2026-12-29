import { type ComposerImageBudget, composerImageCountedBytes } from '@constants/attachments'
import type { ComposerImageAttachment } from '../uiTypes'
import { readImageHeaderDimensions } from './imageHeaderDimensions'

function formatComposerMebibytes(bytes: number): number {
  return Math.round(bytes / (1024 * 1024))
}

function bytesFromBase64(value: string): Uint8Array | null {
  try {
    const binary = atob(value)
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index)
    }
    return bytes
  } catch {
    return null
  }
}

export function composerImageDimensionError(
  image: Pick<ComposerImageAttachment, 'name' | 'mimeType' | 'dataBase64'>,
  maxDimension: number | null
): string | null {
  if (maxDimension == null) return null
  const bytes = bytesFromBase64(image.dataBase64)
  const dimensions = bytes ? readImageHeaderDimensions(image.mimeType, bytes) : null
  if (!dimensions || (dimensions.width <= maxDimension && dimensions.height <= maxDimension))
    return null
  return `${image.name || 'Image'} is too large. Max resolution is ${maxDimension} px.`
}

export function composerImageBudgetError(
  images: ComposerImageAttachment[],
  budget: ComposerImageBudget,
  carriedImageIds: readonly string[] = images.map(image => image.id)
): string | null {
  const carriedIds = new Set(carriedImageIds)
  if (!carriedIds.size) return null
  for (const image of images) {
    if (!carriedIds.has(image.id)) continue
    if (image.sizeBytes > budget.maxImageBytes) {
      return `${image.name || 'Image'} is too large. Max size is ${formatComposerMebibytes(
        budget.maxImageBytes
      )} ${budget.sizeUnit}.`
    }
    const dimensionError = composerImageDimensionError(image, budget.maxDimension)
    if (dimensionError) return dimensionError
  }
  if (budget.total) {
    const total = images.reduce(
      (sum, image) => sum + composerImageCountedBytes(budget.total!, image),
      0
    )
    if (total > budget.total.maxBytes) {
      const unit = budget.sizeUnit
      const limit =
        unit === 'MiB'
          ? `${Math.round(budget.total.labelBytes / (1024 * 1024))} MiB`
          : `${Math.round(budget.total.labelBytes / (1024 * 1024))} MB`
      return `${images.at(-1)?.name || 'Image'} does not fit in this message: the images in one message are limited to ${limit} in total. Send the attached images first or remove one.`
    }
  }
  return null
}
