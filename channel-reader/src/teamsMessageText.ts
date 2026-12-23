/**
 * The plain text of a Teams message body. Microsoft Graph gives the body as
 * HTML that other people wrote, up to the size limit of its answer, so the pass
 * reads every character a fixed number of times, also in a body of unclosed
 * tags. It builds text only: nothing here makes HTML safe to show in a page.
 */

/** What stands in the text for the parts of a body that point outside it. */
export interface TeamsBodyParts {
  /** `<at id="…">name</at>`. `name` is null when the tag is empty or not closed. */
  mention(id: string | null, name: string | null): string
  /** `<attachment id="…">`. */
  attachment(id: string | null): string
}

/** Tags that start and end on a line of their own. `<br>` is not one: it always breaks. */
const BLOCK_TAGS: ReadonlySet<string> = new Set(
  (
    'address article aside blockquote codeblock dd details div dl dt fieldset figcaption figure ' +
    'footer form h1 h2 h3 h4 h5 h6 header hr li main nav ol p pre section summary table td th tr ul'
  ).split(' ')
)

/** The names HTML gives the characters U+00A0 to U+00FF, in order. */
const LATIN_1_ENTITIES = (
  'nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr ' +
  'deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest ' +
  'Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ' +
  'ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig ' +
  'agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml ' +
  'eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml'
).split(' ')

const NAMED_ENTITIES: ReadonlyMap<string, string> = new Map([
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['apos', "'"],
  ['ndash', '\u2013'],
  ['mdash', '\u2014'],
  ['lsquo', '\u2018'],
  ['rsquo', '\u2019'],
  ['ldquo', '\u201c'],
  ['rdquo', '\u201d'],
  ['bull', '\u2022'],
  ['hellip', '\u2026'],
  ['euro', '\u20ac'],
  ['trade', '\u2122'],
  ...LATIN_1_ENTITIES.map((name, index): [string, string] => [
    name,
    String.fromCharCode(0xa0 + index),
  ]),
])

// The length of each alternative is bounded, so an `&` costs a fixed number of steps.
const ENTITY = /&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([A-Za-z][A-Za-z0-9]{1,15}));/g

function characterOf(codePoint: number): string {
  const valid =
    codePoint > 0 && codePoint <= 0x10ffff && !(codePoint >= 0xd800 && codePoint <= 0xdfff)
  return valid ? String.fromCodePoint(codePoint) : '\ufffd'
}

/** One pass: the result of an entity is not decoded again. An unknown name stays as written. */
function decodeEntities(text: string): string {
  return text.replace(
    ENTITY,
    (
      entity: string,
      decimal: string | undefined,
      hex: string | undefined,
      name: string | undefined
    ) => {
      if (decimal !== undefined) return characterOf(Number.parseInt(decimal, 10))
      if (hex !== undefined) return characterOf(Number.parseInt(hex, 16))
      return NAMED_ENTITIES.get(name!) ?? entity
    }
  )
}

interface Tag {
  /** Lower case. */
  name: string
  closing: boolean
  /** As written, entities not decoded. */
  attributes: ReadonlyMap<string, string>
  /** The index after the `>`. */
  end: number
}

const isSpace = (char: string | undefined): boolean =>
  char === ' ' || char === '\n' || char === '\t' || char === '\r' || char === '\f'

/** A `<` that no letter, `/`, `!` or `?` follows is text. */
const startsTag = (next: string | undefined): boolean =>
  next !== undefined && /[A-Za-z/!?]/.test(next)

/**
 * The tag that starts at `start`, or null when the body ends before the tag
 * does. The caller then stops, so no part of the body is searched twice for an
 * end it does not have. A `>` inside a quoted value does not end the tag.
 */
function readTag(html: string, start: number): Tag | null {
  const closing = html[start + 1] === '/'
  let index = start + (closing ? 2 : 1)
  const wordEnd = (from: number, stopAtEquals: boolean): number => {
    let end = from
    while (end < html.length) {
      const char = html[end]
      if (isSpace(char) || char === '/' || char === '>' || (stopAtEquals && char === '=')) break
      end += 1
    }
    return end
  }
  const nameEnd = wordEnd(index, false)
  const name = html.slice(index, nameEnd).toLowerCase()
  index = nameEnd

  const attributes = new Map<string, string>()
  while (index < html.length) {
    const char = html[index]
    if (char === '>') return { name, closing, attributes, end: index + 1 }
    if (isSpace(char) || char === '/') {
      index += 1
      continue
    }
    const attributeEnd = wordEnd(index + 1, true)
    const attribute = html.slice(index, attributeEnd).toLowerCase()
    index = attributeEnd
    while (isSpace(html[index])) index += 1
    if (html[index] !== '=') continue
    index += 1
    while (isSpace(html[index])) index += 1
    const quote = html[index]
    let value: string
    if (quote === '"' || quote === "'") {
      const valueEnd = html.indexOf(quote, index + 1)
      if (valueEnd === -1) return null
      value = html.slice(index + 1, valueEnd)
      index = valueEnd + 1
    } else {
      let valueEnd = index
      while (valueEnd < html.length && !isSpace(html[valueEnd]) && html[valueEnd] !== '>') {
        valueEnd += 1
      }
      value = html.slice(index, valueEnd)
      index = valueEnd
    }
    if (!attributes.has(attribute)) attributes.set(attribute, value)
  }
  return null
}

function attributeOf(tag: Tag, name: string): string | null {
  const value = tag.attributes.get(name)
  return value === undefined ? null : decodeEntities(value)
}

const WEB_ADDRESS = /^https?:\/\//i

/** An address without what Teams may leave out when it shows one: the scheme and a final `/`. */
const bareAddress = (address: string): string =>
  address.trim().replace(WEB_ADDRESS, '').replace(/\/$/, '')

/**
 * Block tags and `<br>` give line breaks, a mention and an attachment what
 * `parts` answers, an emoji its `alt`, a link its text and then its web address
 * when the text is not that address, any other tag nothing. A link that is not
 * closed ends where the next one starts or the body ends. A tag that the body
 * never ends gives nothing, and neither does what follows it.
 */
export function teamsHtmlToText(html: string, parts: TeamsBodyParts): string {
  const written: string[] = []
  let atLineStart = true
  const write = (text: string): void => {
    if (text === '') return
    written.push(text)
    atLineStart = text.endsWith('\n')
  }
  /** The web address of the link that is open, and where its text starts in `written`. */
  let link: { address: string; from: number } | null = null
  const endLink = (): void => {
    if (link === null) return
    const { address, from } = link
    link = null
    if (bareAddress(written.slice(from).join('')) === bareAddress(address)) return
    const before = written.at(-1)
    write(before === undefined || /\s$/.test(before) ? `(${address})` : ` (${address})`)
  }

  let index = 0
  while (index < html.length) {
    const open = html.indexOf('<', index)
    if (open === -1) {
      write(decodeEntities(html.slice(index)))
      break
    }
    write(decodeEntities(html.slice(index, open)))
    if (!startsTag(html[open + 1])) {
      write('<')
      index = open + 1
      continue
    }
    const tag = readTag(html, open)
    if (tag === null) break
    index = tag.end
    if (tag.name === 'br') {
      write('\n')
    } else if (BLOCK_TAGS.has(tag.name)) {
      if (!atLineStart) write('\n')
    } else if (tag.name === 'a') {
      endLink()
      const address = tag.closing ? '' : (attributeOf(tag, 'href') ?? '').trim()
      if (WEB_ADDRESS.test(address)) link = { address, from: written.length }
    } else if (tag.closing) {
      continue
    } else if (tag.name === 'at') {
      // The name inside a closed mention is replaced; after an unclosed one it stays as text.
      const next = html.indexOf('<', index)
      const closed = next !== -1 && /^<\/at[\s>]/i.test(html.slice(next, next + 5))
      const name = closed ? decodeEntities(html.slice(index, next)) : null
      write(parts.mention(attributeOf(tag, 'id'), name))
      if (closed) index = next
    } else if (tag.name === 'attachment') {
      write(parts.attachment(attributeOf(tag, 'id')))
    } else if (tag.name === 'emoji') {
      write(attributeOf(tag, 'alt') ?? '')
    }
  }
  endLink()
  return written.join('').trim()
}
