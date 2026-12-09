import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

// The side chat is a fixed column. Sections whose root is `.page` already
// shrink via padding-right. The agent workspace root is `.agent-page`, and the
// fleet / connectors tables clip their trailing Actions column when that
// column gets narrower than the table's min-width. jsdom does not layout, so
// this pins the CSS contract (same approach as chatDrawerNoHorizontalOverflow).
const styles = readFileSync(path.join(process.cwd(), 'ui/src/styles.css'), 'utf8').replace(
  /\s+/g,
  ' '
)

function ruleBody(selector: string): string {
  const normalized = selector.replace(/\s+/g, ' ').trim()
  const escaped = normalized.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = styles.match(new RegExp(`(?:^|[};/]) ?${escaped} ?{([^}]*)}`))
  const body = match?.[1]
  if (body === undefined) throw new Error(`rule not found: ${selector}`)
  return body
}

describe('agents page beside the side chat', () => {
  it('reserves the drawer width on the agent workspace, not only on .page', () => {
    const body = ruleBody('.content-panel.content-panel--chat-drawer-open > .agent-page')
    expect(body).toMatch(/padding-right:\s*var\(--app-header-utilities-width\)/)
    expect(body).toMatch(/min-width:\s*0/)
  })

  it('lets the fleet table scroll horizontally inside the narrowed card', () => {
    const card = ruleBody('.agents-table-card')
    expect(card).toMatch(/min-width:\s*0/)
    const scroll = ruleBody('.agents-table-card > .da-table__scroll--full-bleed')
    expect(scroll).toMatch(/min-width:\s*0/)
    expect(scroll).toMatch(/overflow-x:\s*auto/)
  })

  it('lets the connectors health table scroll instead of clipping Actions', () => {
    const rows = ruleBody('.mcp-health-rows')
    expect(rows).toMatch(/min-width:\s*0/)
    const scroll = ruleBody('.mcp-health-rows > .da-table__scroll')
    expect(scroll).toMatch(/min-width:\s*0/)
    expect(scroll).toMatch(/max-width:\s*100%/)
    expect(scroll).toMatch(/overflow-x:\s*auto/)
  })
})
