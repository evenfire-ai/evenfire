import { describe, expect, it } from 'vitest'
import { DESKTOP_ROUTES } from '../../constants/navigation'
import type { WorkspaceTab } from '../workspaceTabs.types'
import { mapKindToRoute, settingsSectionForRoute } from '../workspaceTabsRoute'

describe('editor tab route', () => {
  it('keeps an editor tab on a distinct non-chat route', () => {
    const editor: WorkspaceTab = {
      id: 'editor-test',
      kind: 'editor',
      title: 'Editor',
      editor: { workspaceIncarnation: 'workspace-test', entryIncarnation: 'entry-test' },
    }
    expect(mapKindToRoute(editor)).toBe(DESKTOP_ROUTES.editor)
    expect(settingsSectionForRoute(DESKTOP_ROUTES.editor)).toBeNull()
  })
})
