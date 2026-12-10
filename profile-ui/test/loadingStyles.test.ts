import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'

const css = readFileSync(resolve(process.cwd(), 'app/globals.css'), 'utf8')

type CssRule = {
  body: string
  selectors: string[]
}

function selectorRule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = css.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`))
  return match?.[1] ?? ''
}

function selectorGroupRule(selectors: string[]): string {
  const rule = css.match(/[^{}]+\{[^{}]*\}/g)?.find(block => {
    const openingBrace = block.indexOf('{')
    const listedSelectors = block
      .slice(0, openingBrace)
      .split(',')
      .map(item => item.trim())
    return selectors.every(selector => listedSelectors.includes(selector))
  })
  if (!rule) return ''
  return rule.slice(rule.indexOf('{') + 1, -1)
}

function colorToken(name: string): string {
  const match = css.match(new RegExp(`${name}:\\s*(#[\\da-fA-F]{6})`))
  assert.ok(match, `missing color token ${name}`)
  return match[1]
}

function relativeLuminance(hex: string): number {
  const channels = hex.slice(1).match(/[0-9a-fA-F]{2}/g)
  assert.equal(channels?.length, 3)
  const linear = channels!.map(channel => {
    const value = Number.parseInt(channel, 16) / 255
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2]
}

function contrastRatio(foreground: string, background: string): number {
  const luminances = [relativeLuminance(foreground), relativeLuminance(background)].sort(
    (left, right) => right - left
  )
  return (luminances[0] + 0.05) / (luminances[1] + 0.05)
}

function extractBlocks(cssText: string, atRule: string): string[] {
  const blocks: string[] = []
  let cursor = 0

  while (cursor < cssText.length) {
    const atIndex = cssText.indexOf('@media', cursor)
    if (atIndex === -1) break
    const openIndex = cssText.indexOf('{', atIndex)
    if (openIndex === -1) break
    const prelude = cssText.slice(atIndex, openIndex)
    let depth = 0
    let closeIndex = -1
    for (let index = openIndex; index < cssText.length; index += 1) {
      const char = cssText[index]
      if (char === '{') depth += 1
      else if (char === '}') {
        depth -= 1
        if (depth === 0) {
          closeIndex = index
          break
        }
      }
    }
    if (closeIndex === -1) break
    if (prelude.includes(atRule)) blocks.push(cssText.slice(openIndex + 1, closeIndex))
    cursor = closeIndex + 1
  }

  return blocks
}

function parseRules(cssText: string): CssRule[] {
  const rules: CssRule[] = []
  let cursor = 0

  while (cursor < cssText.length) {
    const openIndex = cssText.indexOf('{', cursor)
    if (openIndex === -1) break
    const selectorText = cssText.slice(cursor, openIndex).trim()
    let depth = 0
    let closeIndex = -1
    for (let index = openIndex; index < cssText.length; index += 1) {
      const char = cssText[index]
      if (char === '{') depth += 1
      else if (char === '}') {
        depth -= 1
        if (depth === 0) {
          closeIndex = index
          break
        }
      }
    }
    if (closeIndex === -1) break
    if (selectorText && !selectorText.startsWith('@')) {
      rules.push({
        body: cssText.slice(openIndex + 1, closeIndex),
        selectors: selectorText.split(',').map(selector => selector.trim()),
      })
    }
    cursor = closeIndex + 1
  }

  return rules
}

function assertReducedMotionAnimationDisabled(selector: string) {
  const reducedMotionCss = extractBlocks(css, '(prefers-reduced-motion: reduce)').join('\n')
  const rule = parseRules(reducedMotionCss).find(candidate =>
    candidate.selectors.includes(selector)
  )
  assert.ok(rule, `${selector} should be in the reduced-motion media block`)
  assert.match(rule.body, /animation:\s*none/)
}

test('profile loading animations are disabled for reduced-motion users', () => {
  assert.notEqual(extractBlocks(css, '(prefers-reduced-motion: reduce)').length, 0)
  assertReducedMotionAnimationDisabled('.profile-skeleton__line')
  assertReducedMotionAnimationDisabled('.cu-skeleton')
  assertReducedMotionAnimationDisabled('.cu-btn__spinner')
})

test('profile sidebar loading placeholders have visible stable skeleton styling', () => {
  const skeletonRule = selectorRule('.cu-skeleton')
  assert.match(skeletonRule, /background:/)
  assert.match(skeletonRule, /background-size:/)
  assert.match(skeletonRule, /animation:/)

  const iconRule = selectorRule('.cu-sidebar__item--loading .cu-sidebar__icon')
  const labelRule = selectorRule('.cu-sidebar__item--loading .cu-sidebar__label')
  assert.match(iconRule, /width:\s*1\.1rem/)
  assert.match(iconRule, /height:\s*1\.1rem/)
  assert.match(labelRule, /height:\s*0\.75rem/)
  assert.match(labelRule, /max-width:\s*7\.5rem/)
})

test('recognized OIDC providers share the white frame and 18px logo bounds', () => {
  assert.match(selectorRule('.cu-oidc-provider-logo-frame'), /width:\s*24px/)
  assert.match(selectorRule('.cu-oidc-provider-logo-frame'), /height:\s*24px/)
  assert.match(
    selectorRule('.cu-oidc-provider-logo-frame'),
    /background:\s*var\(--cu-text-inverse\)/
  )
  assert.match(selectorRule('.cu-oidc-provider-logo-frame'), /border-radius:\s*50%/)
  assert.match(selectorRule('.cu-oidc-provider-logo'), /width:\s*18px/)
  assert.match(selectorRule('.cu-oidc-provider-logo'), /height:\s*18px/)
  assert.match(selectorRule('.cu-oidc-provider-logo'), /object-fit:\s*contain/)
  assert.match(selectorRule('.cu-oidc-button'), /color:\s*var\(--cu-text-inverse\)/)
  assert.match(selectorRule('.cu-btn.cu-oidc-button:disabled'), /opacity:\s*1/)
})

test('disabled OIDC buttons use a distinct surface that keeps inverse text legible', () => {
  const disabledRule = selectorRule('.cu-btn.cu-oidc-button:disabled')
  assert.match(disabledRule, /border-color:\s*var\(--cu-border-hover\)/)
  assert.match(disabledRule, /background:\s*var\(--cu-bg-elevated\)/)
  assert.match(disabledRule, /opacity:\s*1/)
  assert.match(selectorRule('.cu-oidc-button'), /color:\s*var\(--cu-text-inverse\)/)

  const inverseText = colorToken('--cu-text-inverse')
  const enabledSurface = colorToken('--cu-brand-dark-blue')
  const disabledSurface = colorToken('--cu-bg-elevated')
  assert.notEqual(disabledSurface, enabledSurface)
  assert.ok(
    contrastRatio(inverseText, disabledSurface) >= 4.5,
    'disabled OIDC foreground must meet 4.5:1 contrast'
  )
})

test('white primary OIDC text meets contrast in enabled and hover states', () => {
  const primaryRule = selectorGroupRule([
    '.cu-oidc-button.cu-btn--primary',
    '.cu-oidc-button.cu-btn--primary:hover:not(:disabled)',
  ])
  assert.match(primaryRule, /background:\s*var\(--cu-brand-dark-blue\)/)

  assert.ok(
    contrastRatio(colorToken('--cu-text-inverse'), colorToken('--cu-brand-dark-blue')) >= 4.5,
    'white primary OIDC foreground must meet 4.5:1 contrast'
  )
})
