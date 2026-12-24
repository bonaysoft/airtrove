import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { MediaStatus } from '@/app/providers/library'
import { CardSaveMark } from './save-mark'

const library = vi.hoisted(() => ({
  status: 'none' as MediaStatus,
  setResourceStatus: vi.fn(async () => undefined),
}))

vi.mock('@/app/providers/library', () => ({
  useLibrary: () => ({ getResourceStatus: () => library.status, setResourceStatus: library.setResourceStatus }),
}))

describe('the save mark on a work card [spec: saved/card-mark]', () => {
  beforeEach(() => {
    library.status = 'none'
    library.setResourceStatus.mockClear()
  })

  it('saves an album with one click and is a light icon on the artwork', () => {
    render(<CardSaveMark item={{ mediaKey: 'musicbrainz:release-group:x', kind: 'music' }} />)
    const mark = screen.getByRole('button', { name: 'Save' })
    expect(mark).toHaveAttribute('data-theme', 'dark')
    fireEvent.click(mark)
    expect(library.setResourceStatus).toHaveBeenCalledWith(
      { mediaKey: 'musicbrainz:release-group:x', kind: 'music' },
      'saved',
    )
  })

  it('stays visible once an album is saved, and unsaves it', () => {
    library.status = 'saved'
    render(<CardSaveMark item={{ mediaKey: 'musicbrainz:release-group:x', kind: 'music' }} />)
    const mark = screen.getByRole('button', { name: 'Saved' })
    expect(mark).toHaveAttribute('aria-pressed', 'true')
    expect(mark.className).not.toContain('opacity-0')
    fireEvent.click(mark)
    expect(library.setResourceStatus).toHaveBeenCalledWith(expect.anything(), 'none')
  })

  it.each([
    ['movie', 'Want to watch', 'Watched'],
    ['book', 'Want to read', 'Read'],
  ] as const)('offers a %s its own want and done', async (kind, want, done) => {
    render(<CardSaveMark item={{ mediaKey: `${kind}:1`, kind }} />)
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByRole('menuitemradio', { name: want })).toBeInTheDocument()
    expect(screen.getByRole('menuitemradio', { name: done })).toBeInTheDocument()
  })
})
