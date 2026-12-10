// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { AccessRowMenu } from '../AccessRowMenu'

describe('AccessRowMenu', () => {
  afterEach(() => cleanup())

  it('mounts at document.body by default', async () => {
    render(<AccessRowMenu label="chatllm" onRemove={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Actions for chatllm' }))
    const menu = await screen.findByRole('menu', { name: 'Actions for chatllm' })
    expect(menu.closest('.ant-dropdown')?.parentElement).toBe(document.body)
  })

  it('mounts in the given container, keeping outside-click, Escape and Remove', async () => {
    const onRemove = vi.fn()
    const container = document.createElement('section')
    document.body.append(container)
    try {
      render(<AccessRowMenu label="chatllm" onRemove={onRemove} portalContainer={container} />)
      const trigger = screen.getByRole('button', { name: 'Actions for chatllm' })

      fireEvent.click(trigger)
      const menu = await screen.findByRole('menu', { name: 'Actions for chatllm' })
      expect(menu.closest('.ant-dropdown')?.parentElement).toBe(container)
      fireEvent.mouseDown(menu)
      expect(screen.queryByRole('menu')).not.toBeNull()

      fireEvent.keyDown(document, { key: 'Escape' })
      expect(trigger.getAttribute('aria-expanded')).toBe('false')
      expect(document.activeElement).toBe(trigger)

      fireEvent.click(trigger)
      await screen.findByRole('menu')
      fireEvent.mouseDown(container)
      expect(trigger.getAttribute('aria-expanded')).toBe('false')

      fireEvent.click(trigger)
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Remove access' }))
      expect(onRemove).toHaveBeenCalledTimes(1)
      expect(trigger.getAttribute('aria-expanded')).toBe('false')
    } finally {
      container.remove()
    }
  })

  it('uses AntD bottom-right placement inside its modal container', async () => {
    const container = document.createElement('section')
    document.body.append(container)
    try {
      render(<AccessRowMenu label="chatllm" onRemove={vi.fn()} portalContainer={container} />)
      fireEvent.click(screen.getByRole('button', { name: 'Actions for chatllm' }))
      const menu = await screen.findByRole('menu', { name: 'Actions for chatllm' })
      const popup = menu.closest('.ant-dropdown')
      expect(popup?.parentElement).toBe(container)
      expect(popup?.classList.contains('ant-dropdown-placement-bottomRight')).toBe(true)
    } finally {
      container.remove()
    }
  })
})
