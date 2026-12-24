import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ScrollRow } from '@/shared/ui/scroll-row'

function layout(element: HTMLElement, { scrollLeft, clientWidth, scrollWidth }: Record<string, number>) {
  Object.defineProperty(element, 'clientWidth', { configurable: true, value: clientWidth })
  Object.defineProperty(element, 'scrollWidth', { configurable: true, value: scrollWidth })
  element.scrollLeft = scrollLeft
}

describe('ScrollRow', () => {
  it('pages with an arrow on each side that has more to see [spec: films/rails-scroll-sideways]', () => {
    render(
      <ScrollRow as="ul" label="Trending">
        <li>One</li>
      </ScrollRow>,
    )
    const row = screen.getByRole('list', { name: 'Trending' })
    const back = screen.getByRole('button', { name: 'Scroll back', hidden: true })
    const forward = screen.getByRole('button', { name: 'Scroll forward', hidden: true })
    row.scrollBy = vi.fn()

    layout(row, { scrollLeft: 0, clientWidth: 1000, scrollWidth: 3000 })
    fireEvent.scroll(row)
    expect(back.className).toContain('pointer-events-none')
    expect(forward.className).not.toContain('pointer-events-none')

    fireEvent.click(forward)
    expect(row.scrollBy).toHaveBeenCalledWith({ left: 800, behavior: 'smooth' })

    layout(row, { scrollLeft: 2000, clientWidth: 1000, scrollWidth: 3000 })
    fireEvent.scroll(row)
    expect(back.className).not.toContain('pointer-events-none')
    expect(forward.className).toContain('pointer-events-none')
  })
})
