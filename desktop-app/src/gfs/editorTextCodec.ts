import { MAX_EDITOR_BYTES } from './editorPolicy.js'

const UTF8_BOM = [0xef, 0xbb, 0xbf] as const

export type EditorTextCodec = { bom: boolean; newline: 'lf' | 'crlf' }

export class EditorTextError extends Error {
  constructor(
    readonly code: 'content_too_large' | 'invalid_utf8' | 'unsupported_newlines' | 'invalid_text'
  ) {
    super(code)
    this.name = 'EditorTextError'
  }
}

/** Decode only supported UTF-8 with uniform line endings, retaining its serialization codec. */
export function decodeEditorText(bytes: Uint8Array): { text: string; codec: EditorTextCodec } {
  if (bytes.byteLength > MAX_EDITOR_BYTES) throw new EditorTextError('content_too_large')
  const bom = UTF8_BOM.every((value, index) => bytes[index] === value)
  let source: string
  try {
    source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      bom ? bytes.subarray(3) : bytes
    )
  } catch {
    throw new EditorTextError('invalid_utf8')
  }
  const withoutCrlf = source.replace(/\r\n/g, '')
  if (withoutCrlf.includes('\r') || (source.includes('\r\n') && withoutCrlf.includes('\n'))) {
    throw new EditorTextError('unsupported_newlines')
  }
  const newline = source.includes('\r\n') ? 'crlf' : 'lf'
  return { text: source.replace(/\r\n/g, '\n'), codec: { bom, newline } }
}

/** Encode accepted LF text without replacing invalid surrogate sequences or changing its codec. */
export function encodeEditorText(text: string, codec: EditorTextCodec): Uint8Array {
  if (
    typeof text !== 'string' ||
    !codec ||
    typeof codec.bom !== 'boolean' ||
    (codec.newline !== 'lf' && codec.newline !== 'crlf') ||
    text.includes('\r')
  ) {
    throw new EditorTextError('invalid_text')
  }
  if (text.length > MAX_EDITOR_BYTES) throw new EditorTextError('content_too_large')
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(++i)
      if (!(next >= 0xdc00 && next <= 0xdfff)) throw new EditorTextError('invalid_text')
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw new EditorTextError('invalid_text')
    }
  }
  const encoded = new TextEncoder().encode(
    codec.newline === 'crlf' ? text.replace(/\n/g, '\r\n') : text
  )
  const size = encoded.byteLength + (codec.bom ? UTF8_BOM.length : 0)
  if (size > MAX_EDITOR_BYTES) throw new EditorTextError('content_too_large')
  if (!codec.bom) return encoded
  const result = new Uint8Array(size)
  result.set(UTF8_BOM)
  result.set(encoded, UTF8_BOM.length)
  return result
}
