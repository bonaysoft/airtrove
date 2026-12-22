import { describe, expect, it, vi } from 'vitest'
import { keepBookScriptsOut, withoutScripts } from './book-content'

const XHTML = `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>One</title><script src="x.js"></script></head>
<body onload="steal()"><p>Text</p><a href="javascript:steal()">link</a><a href="ch2.xhtml">next</a>
<script>steal()</script></body></html>`

describe('withoutScripts', () => {
  it('takes scripts, inline handlers and javascript: links out of a page and blocks any left', () => {
    const doc = new DOMParser().parseFromString(withoutScripts(XHTML, 'application/xhtml+xml'), 'application/xhtml+xml')
    expect(doc.querySelectorAll('script')).toHaveLength(0)
    expect(doc.querySelector('body')?.hasAttribute('onload')).toBe(false)
    expect(Array.from(doc.querySelectorAll('a'), (a) => a.getAttribute('href'))).toEqual([null, 'ch2.xhtml'])
    const policy = doc.querySelector('head')?.firstElementChild
    expect(policy?.getAttribute('http-equiv')).toBe('Content-Security-Policy')
    expect(policy?.getAttribute('content')).toBe("script-src 'none'; object-src 'none'")
    expect(doc.querySelector('p')?.textContent).toBe('Text')
  })

  it('gives a page without a head one for the policy', () => {
    const out = withoutScripts('<html><body><p>Text</p></body></html>', 'text/html')
    expect(out).toContain('Content-Security-Policy')
  })

  it('strips scripts from an SVG image', () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" onload="steal()"><script>steal()</script><rect/></svg>'
    const out = withoutScripts(svg, 'image/svg+xml')
    expect(out).not.toContain('script')
    expect(out).not.toContain('onload')
    expect(out).toContain('<rect')
  })
})

describe('keepBookScriptsOut', () => {
  it('shows a MOBI, AZW3 or FB2 page only once its scripts are out [spec: books/reading/book-scripts-blocked]', async () => {
    const pages = new Map<string, Blob>()
    let made = 0
    vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
      const url = `blob:page-${++made}`
      pages.set(url, blob as Blob)
      return url
    })
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
    vi.stubGlobal('fetch', async (url: string) => {
      const blob = pages.get(url)
      return new Response(await blob?.text(), { headers: { 'content-type': blob?.type ?? '' } })
    })
    const original = URL.createObjectURL(
      new Blob(['<html xmlns="http://www.w3.org/1999/xhtml"><body onload="steal()"><p>Text</p></body></html>'], {
        type: 'application/xhtml+xml',
      }),
    )
    const unload = vi.fn()
    const section = { load: async () => original, unload }
    keepBookScriptsOut({ sections: [section] })

    const shown = await section.load()
    expect(shown).not.toBe(original)
    const page = await pages.get(shown ?? '')?.text()
    expect(page).toContain("script-src 'none'")
    expect(page).not.toContain('onload')
    expect(page).toContain('<p>Text</p>')
    section.unload()
    expect(unload).toHaveBeenCalled()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })
})
