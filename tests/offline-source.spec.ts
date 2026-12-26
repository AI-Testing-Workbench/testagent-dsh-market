/**
 * Enterprise offline source: index loading through the catalog pipeline, the
 * source-scoped remote tarball rule, and verified local caching.
 */

import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const undici = vi.hoisted(() => ({
  fetch: vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (vi.isMockFunction(globalThis.fetch)) return globalThis.fetch(input, init)
    return new Response('ok', { status: 200 })
  }),
  EnvHttpProxyAgent: vi.fn(function (this: unknown) { return {} }),
  Agent: vi.fn(function (this: unknown) { return {} }),
}))
vi.mock('undici', () => undici)

import {
  forgetExtraCatalogs, offlineSourceStatus, setConfiguredOfflineSource, setUserCatalogs, setUserOfflineSource,
} from '../src/catalogs.ts'
import { forgetCatalog, loadRegistry } from '../src/registry.ts'
import { resetPolicyCache } from '../src/policy.ts'
import {
  isOfflineCacheSpec, materializeOfflineTarball, offlineSourceBaseUrl, offlineSourceIndexUrl, remoteOfflineTarballOf,
} from '../src/offline-source.ts'
import { checkUpdates, invalidateUpdates } from '../src/updates.ts'

const TARBALL = Buffer.from('not a real tarball for this unit test')
const SHA = createHash('sha256').update(TARBALL).digest('hex')
const INDEX = {
  format: 'testagent-dsh-offline-v1',
  kind: 'testagent-dsh-offline-source',
  updated: '2026-12-25',
  count: 1,
  plugins: [
    {
      name: 'dsh-demo',
      version: '1.2.3',
      description: { zh: '演示', en: 'Demo' },
      category: 'tools',
      url: 'http://market.internal/plugins/dsh-demo',
      tarball: 'tarballs/dsh-demo-1.2.3.tgz',
      sha256: SHA,
      size: TARBALL.length,
    },
  ],
}

let root = ''
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'dshm-offline-source-'))
  forgetCatalog()
  forgetExtraCatalogs()
  resetPolicyCache()
  setUserCatalogs([])
  setConfiguredOfflineSource(null)
  setUserOfflineSource(null)
  vi.stubEnv('DSH_HOME', root)
  vi.stubEnv('DSH_MARKET_POLICY', '')
  vi.stubEnv('DSH_MARKET_OFFLINE_SOURCE', '')
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  setConfiguredOfflineSource(null)
  setUserOfflineSource(null)
  setUserCatalogs([])
  resetPolicyCache()
  rmSync(root, { recursive: true, force: true })
})

describe('offline source URLs', () => {
  it('accepts a base URL or an index URL and normalizes both', () => {
    expect(offlineSourceBaseUrl('http://127.0.0.1:8787/')).toBe('http://127.0.0.1:8787')
    expect(offlineSourceBaseUrl('http://127.0.0.1:8787/plugins.json')).toBe('http://127.0.0.1:8787')
    expect(offlineSourceIndexUrl('http://127.0.0.1:8787')).toBe('http://127.0.0.1:8787/plugins.json')
    expect(offlineSourceIndexUrl('http://127.0.0.1:8787/plugins.json')).toBe('http://127.0.0.1:8787/plugins.json')
    expect(offlineSourceBaseUrl('file:///etc/passwd')).toBeNull()
    expect(offlineSourceBaseUrl('http://u:secret@host')).toBeNull()
  })
})

describe('offline source catalog', () => {
  it('loads the index, resolves relative tarballs, and does not fetch the public catalog', async () => {
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: unknown) => {
      calls.push(String(url))
      if (String(url) === 'http://market.internal/plugins.json') {
        return new Response(JSON.stringify(INDEX), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (String(url) === 'http://market.internal/tarballs/dsh-demo-1.2.3.tgz') {
        return new Response(TARBALL, { status: 200, headers: { 'content-type': 'application/gzip' } })
      }
      return new Response('not found', { status: 404 })
    }))
    setUserOfflineSource('http://market.internal')
    expect(offlineSourceStatus()).toMatchObject({ url: 'http://market.internal', locked: false })
    const registry = await loadRegistry()
    const entry = registry.plugins.find(plugin => plugin.name === 'dsh-demo')
    expect(entry).toBeDefined()
    expect(entry!.source?.id).toBe('offline-source')
    expect(entry!.tarball).toBe('http://market.internal/tarballs/dsh-demo-1.2.3.tgz')
    expect(entry!.sha256).toBe(SHA)
    expect(remoteOfflineTarballOf(entry!)).toBe('http://market.internal/tarballs/dsh-demo-1.2.3.tgz')
    expect(calls.some(url => url.includes('awesome-dsh-plugin') || url.includes('registry.npmjs.org'))).toBe(false)

    const cached = await materializeOfflineTarball(entry!)
    expect(readFileSync(cached).toString()).toBe(TARBALL.toString())
    expect(cached.startsWith(join(root, 'dsh-market', 'offline-cache'))).toBe(true)
    // A second call reuses the verified file without another request.
    const before = calls.length
    await materializeOfflineTarball(entry!)
    expect(calls.length).toBe(before)
  })

  it('rejects a tampered download and does not cache it', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(Buffer.from('wrong bytes'), { status: 200 })))
    await expect(materializeOfflineTarball({
      name: 'dsh-demo', version: '1.2.3', tarball: 'http://market.internal/tarballs/dsh-demo-1.2.3.tgz', sha256: SHA, size: TARBALL.length,
    })).rejects.toThrow(/size mismatch|checksum mismatch/)
  })

  it('only treats tarballs from the offline source with no npm/git target as direct downloads', () => {
    const source = { id: 'offline-source', label: { zh: '离线', en: 'offline' } }
    expect(remoteOfflineTarballOf({ name: 'a', url: 'http://x/a', category: 'tools', description: {}, install: 'a', added: '2026-01-01', tarball: 'http://x/a.tgz', source })).toBe('http://x/a.tgz')
    expect(remoteOfflineTarballOf({ name: 'a', url: 'http://x/a', category: 'tools', description: {}, install: 'a', added: '2026-01-01', tarball: 'http://x/a.tgz', source: { id: 'other', label: {} } })).toBeNull()
    expect(remoteOfflineTarballOf({ name: 'a', url: 'http://x/a', category: 'tools', description: {}, install: 'a', added: '2026-01-01', tarball: 'http://x/a.tgz', npm: 'a', source })).toBeNull()
  })

  it('reports a newer offline-source version as an offline update for a cached file: install', async () => {
    const profileDir = join(root, 'profiles', 'web')
    const cache = join(root, 'dsh-market', 'offline-cache', 'dsh-demo-1.0.0.tgz')
    mkdirSync(join(root, 'dsh-market', 'offline-cache'), { recursive: true })
    mkdirSync(join(profileDir, 'node_modules', 'dsh-demo'), { recursive: true })
    writeFileSync(cache, 'cached tarball')
    writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
      name: 'profile', dependencies: { 'dsh-demo': `file:${cache}` }, dsh: { profile: { bundles: ['dsh-demo'] } },
    }))
    writeFileSync(join(profileDir, 'node_modules', 'dsh-demo', 'package.json'), JSON.stringify({
      name: 'dsh-demo', version: '1.0.0', dsh: { bundle: { patch: './cordis.patch.yml' } },
    }))
    writeFileSync(join(profileDir, 'node_modules', 'dsh-demo', 'cordis.patch.yml'), '[]\n')
    expect(isOfflineCacheSpec(`file:${cache}`)).toBe(true)
    invalidateUpdates()
    const result = await checkUpdates('web', true, profileDir, new Map(), new Map(), new Map(), {
      offlineVersions: new Map([['dsh-demo', '1.2.3']]),
    })
    expect(result['dsh-demo']).toMatchObject({ kind: 'linked', latest: '1.2.3', updateAvailable: true, offline: true })
    invalidateUpdates()
    const current = await checkUpdates('web', true, profileDir, new Map(), new Map(), new Map(), {
      offlineVersions: new Map([['dsh-demo', '1.0.0']]),
    })
    expect(current['dsh-demo']).toMatchObject({ updateAvailable: false, offline: true })
  })
})
