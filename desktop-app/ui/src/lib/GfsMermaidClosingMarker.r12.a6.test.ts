// @vitest-environment jsdom
import { expect, it } from 'vitest'
import mermaid from 'mermaid'
import { GFS_MERMAID_CONFIG } from '@constants/gfsMermaid'
import { usesUnsupportedMermaidSettings } from '@lib/gfsMermaid'

it('classifies the closing marker in a valid descriptive label as unsupported', async () => {
  mermaid.initialize(GFS_MERMAID_CONFIG)
  const labelWithMarker = 'flowchart TD\n A["Example }%% marker"] --> B'
  const ordinaryLabel = 'flowchart TD\n A["Example marker"] --> B'
  await expect(mermaid.parse(labelWithMarker)).resolves.toMatchObject({
    diagramType: expect.any(String),
  })
  await expect(mermaid.parse(ordinaryLabel)).resolves.toMatchObject({
    diagramType: expect.any(String),
  })
  expect(usesUnsupportedMermaidSettings(ordinaryLabel)).toBe(false)
  expect(usesUnsupportedMermaidSettings(labelWithMarker)).toBe(true)
})
