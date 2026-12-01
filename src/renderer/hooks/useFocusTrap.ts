import { useEffect, useRef } from "react"

const FOCUSABLE = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])"
].join(",")

function focusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(element => {
    if (element.hidden || element.getAttribute("aria-hidden") === "true") return false
    return element.getClientRects().length > 0
  })
}

/**
 * Keeps keyboard focus inside a dialog and restores it to the opener on close.
 * The first form control is preferred over the close button so keyboard users
 * can start working immediately.
 */
export function useFocusTrap<T extends HTMLElement>(active: boolean) {
  const containerRef = useRef<T>(null)

  useEffect(() => {
    if (!active) return
    const container = containerRef.current
    if (!container) return

    const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const focusFirst = () => {
      const elements = focusableElements(container)
      const firstField = elements.find(element => /^(INPUT|SELECT|TEXTAREA)$/.test(element.tagName))
      const target = firstField ?? elements[0] ?? container
      target.focus({ preventScroll: true })
    }
    const frame = window.requestAnimationFrame(() => {
      // A dialog may already focus a specific control (for example the confirm
      // button); only choose the first control when focus is still outside.
      if (container.contains(document.activeElement)) return
      focusFirst()
    })

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Tab") return
      const elements = focusableElements(container)
      if (elements.length === 0) {
        event.preventDefault()
        container.focus({ preventScroll: true })
        return
      }
      const first = elements[0]
      const last = elements[elements.length - 1]
      const activeElement = document.activeElement
      if (event.shiftKey && (activeElement === first || !container.contains(activeElement))) {
        event.preventDefault()
        last.focus({ preventScroll: true })
      } else if (!event.shiftKey && (activeElement === last || !container.contains(activeElement))) {
        event.preventDefault()
        first.focus({ preventScroll: true })
      }
    }

    container.addEventListener("keydown", handleKeyDown)
    return () => {
      window.cancelAnimationFrame(frame)
      container.removeEventListener("keydown", handleKeyDown)
      if (previouslyFocused?.isConnected) previouslyFocused.focus({ preventScroll: true })
    }
  }, [active])

  return containerRef
}