import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { LEGAL_PAGES } from '../../lib/legalPages'
import { PAGES, SITE } from '../pages'
import { landingHtml, sitemapXml } from '../render'

const root = resolve(__dirname, '../../..')
const read = (file: string) => readFileSync(join(root, file), 'utf8')
const html = (path: string) => read(`public${path}.html`)

const sources = (dir: string): string[] =>
  readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = `${dir}/${entry.name}`
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sources(path)
    return /\.tsx?$/.test(entry.name) ? [path] : []
  })

describe('legal pages', () => {
  it('names the controller and the date on every page', () => {
    for (const { path } of LEGAL_PAGES) {
      const page = html(path)
      const facts = [
        'Eight Mile Ltd',
        '15938227',
        '4 Dereham Road, IG11 9HA, United Kingdom',
        '524 5402 16',
        'ZB918835',
        'info@eightmile.co.uk',
      ]
      for (const fact of facts) expect(page.replace(/\s+/g, ' ')).toContain(fact)
      expect(page).toContain('Last updated: 3 December 2026')
      expect(page).toContain(`<link rel="canonical" href="${SITE}${path}" />`)
    }
  })

  it('links every legal page from every landing page and the sitemap', () => {
    for (const { path } of LEGAL_PAGES) {
      for (const page of PAGES) expect(landingHtml(page)).toContain(`<a href="${path}">`)
      expect(sitemapXml()).toContain(`<loc>${SITE}${path}</loc>`)
    }
  })

  it('names who handles the data, where it is hosted and how long copies last', () => {
    const privacy = html('/privacy').replace(/\s+/g, ' ')
    for (const fact of ['netcup', 'Germany', 'Cloudflare', 'Google Drive', '30 days', 'no longer than one year']) {
      expect(privacy).toContain(fact)
    }
  })

  // A new cookie or storage key has to be written down before it ships.
  it('lists the session cookie and every browser storage key', () => {
    const cookie = /SESSION_COOKIE = '([^']+)'/.exec(read('server/src/app.ts'))?.[1]
    const keys = sources('src').flatMap((file) => {
      const code = read(file)
      if (!/(local|session)Storage\./.test(code)) return []
      return [...code.matchAll(/const KEY = '([^']+)'/g)].map((m) => m[1])
    })
    expect(keys.length).toBeGreaterThanOrEqual(3)
    const cookies = html('/cookies')
    for (const name of [cookie, ...keys]) expect(cookies).toContain(`<code>${name}</code>`)
  })
})
