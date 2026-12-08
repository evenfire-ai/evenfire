import { useEffect, useState } from 'react'

/**
 * Whether an element is on screen, as the last `IntersectionObserver`
 * notification said. Returns a callback ref, so an element that mounts later
 * (after a loading state) is observed too. Without an observer (a runtime that
 * lacks it) the element reads as not visible.
 */
export function useIntersectionVisible(): [(element: Element | null) => void, boolean] {
  const [element, setElement] = useState<Element | null>(null)
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    if (!element || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(entries => {
      const last = entries[entries.length - 1]
      if (last) setVisible(last.isIntersecting)
    })
    observer.observe(element)
    return () => {
      observer.disconnect()
      setVisible(false)
    }
  }, [element])
  return [setElement, visible]
}
