import type { DraftCodec } from './draft'

type DraftMetrics = Readonly<{
  text: string
  codec: DraftCodec
  encodedBytes: number
  invalidSurrogates: number
}>

function pairAt(text: string, boundary: number): boolean {
  const left = text.charCodeAt(boundary - 1)
  const right = text.charCodeAt(boundary)
  return left >= 0xd800 && left <= 0xdbff && right >= 0xdc00 && right <= 0xdfff
}

function measure(text: string, start: number, end: number, codec: DraftCodec) {
  let bytes = 0
  let invalid = 0
  for (let index = start; index < end; index += 1) {
    const code = text.charCodeAt(index)
    if (code < 0x80) bytes += code === 10 && codec.newline === 'crlf' ? 2 : 1
    else if (code < 0x800) bytes += 2
    else if (
      code >= 0xd800 &&
      code <= 0xdbff &&
      index + 1 < end &&
      text.charCodeAt(index + 1) >= 0xdc00 &&
      text.charCodeAt(index + 1) <= 0xdfff
    ) {
      bytes += 4
      index += 1
    } else {
      bytes += 3
      if (code >= 0xd800 && code <= 0xdfff) invalid += 1
    }
  }
  return { bytes, invalid }
}

export function createDraftMetrics(text: string, codec: DraftCodec): DraftMetrics {
  const count = measure(text, 0, text.length, codec)
  return {
    text,
    codec: { ...codec },
    encodedBytes: count.bytes + (codec.bom ? 3 : 0),
    invalidSurrogates: count.invalid,
  }
}

/** Update the changed region without constructing an encoded copy of the draft. */
export function updateDraftMetrics(previous: DraftMetrics, text: string): DraftMetrics {
  if (previous.text === text) return previous
  const old = previous.text
  let start = 0
  while (
    start < old.length &&
    start < text.length &&
    old.charCodeAt(start) === text.charCodeAt(start)
  )
    start += 1
  if (pairAt(old, start) || pairAt(text, start)) start -= 1
  let oldEnd = old.length
  let newEnd = text.length
  while (
    oldEnd > start &&
    newEnd > start &&
    old.charCodeAt(oldEnd - 1) === text.charCodeAt(newEnd - 1)
  ) {
    oldEnd -= 1
    newEnd -= 1
  }
  if (pairAt(old, oldEnd) || pairAt(text, newEnd)) {
    oldEnd += 1
    newEnd += 1
  }
  const removed = measure(old, start, oldEnd, previous.codec)
  const added = measure(text, start, newEnd, previous.codec)
  return {
    text,
    codec: previous.codec,
    encodedBytes: previous.encodedBytes - removed.bytes + added.bytes,
    invalidSurrogates: previous.invalidSurrogates - removed.invalid + added.invalid,
  }
}
