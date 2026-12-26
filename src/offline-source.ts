/**
 * Enterprise offline plugin source: an internal server that hosts the index
 * (`plugins.json`) and the plugin tarballs exported by dsh-plugin-offline.
 *
 * The index reuses the market's catalog shape (`plugins[]`) and adds
 * `tarball`, `sha256`, `size` and `artifact` per entry. Tarballs are standard
 * npm packages whose dependency closure is already bundled inside
 * `package/node_modules` (declared through `bundleDependencies`), so installing
 * one needs neither the public registry nor a dependency download.
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { resolveDshHome } from './home-paths.ts'
import { marketFetch } from './net.ts'
import type { RegistryPlugin } from './registry.ts'

/** Fixed source id so the installer can recognize entries from this source. */
export const OFFLINE_SOURCE_ID = 'offline-source'

export const OFFLINE_SOURCE_LABEL = { zh: '离线插件源', en: 'Offline plugin source' }

/** Maximum upload/download size for one artifact (1 GiB). */
export const MAX_OFFLINE_ARTIFACT_BYTES = 1024 * 1024 * 1024

/** Normalize an offline source base URL (accepts a full `plugins.json` URL too). */
export function offlineSourceBaseUrl(raw: string): string | null {
  const trimmed = raw.trim()
  if (trimmed === '') return null
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return null
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username !== '' || url.password !== '') return null
  url.hash = ''
  url.search = ''
  if (url.pathname.toLowerCase().endsWith('.json')) {
    const at = url.pathname.lastIndexOf('/')
    url.pathname = at <= 0 ? '/' : url.pathname.slice(0, at + 1)
  }
  return url.href.replace(/\/+$/u, '')
}

/** The catalog index URL for an offline source base. */
export function offlineSourceIndexUrl(raw: string): string | null {
  const trimmed = raw.trim()
  if (trimmed === '') return null
  try {
    const parsed = new URL(trimmed)
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username !== '' || parsed.password !== '') return null
    if (parsed.pathname.toLowerCase().endsWith('.json')) {
      parsed.hash = ''
      return parsed.href
    }
  } catch {
    return null
  }
  const base = offlineSourceBaseUrl(trimmed)
  return base === null ? null : `${base}/plugins.json`
}

/**
 * The tarball URL an offline-source entry carries, when its resolved install
 * target should be a tarball delivery instead of npm/git. Only configured
 * offline sources qualify; ordinary catalogs keep their existing behavior.
 */
export function remoteOfflineTarballOf(entry: Pick<RegistryPlugin, 'tarball' | 'npm' | 'git' | 'source'>): string | null {
  if (entry.source === undefined || entry.source.id !== OFFLINE_SOURCE_ID) return null
  if (typeof entry.npm === 'string' && entry.npm !== '') return null
  if (typeof entry.git === 'string' && entry.git !== '') return null
  if (typeof entry.tarball !== 'string' || !/^https?:\/\//iu.test(entry.tarball)) return null
  return entry.tarball
}

/** Whether an installed dependency spec points at a file in the offline cache. */
export function isOfflineCacheSpec(spec: string): boolean {
  if (typeof spec !== 'string' || !/^file:/iu.test(spec)) return false
  const raw = spec.replace(/^file:\/\//iu, '/').replace(/^file:/iu, '')
  if (raw === '') return false
  try {
    const target = resolve(raw)
    const cache = resolve(offlineCacheDir())
    return target === cache || target.startsWith(cache + sep)
  } catch {
    return false
  }
}

/** The offline-source catalog entry for an installed package name, if any. */
export function findOfflineSourceEntry(plugins: readonly RegistryPlugin[], name: string): RegistryPlugin | undefined {
  return plugins.find(plugin => plugin.source?.id === OFFLINE_SOURCE_ID
    && (plugin.name === name || plugin.npm === name))
}

function safeFilePart(value: string): string {
  return value.replace(/^@/u, '').replace(/[\\/]+/gu, '__').replace(/[^A-Za-z0-9._+-]+/gu, '-').slice(0, 120)
}

/** Where downloaded offline artifacts are cached. */
export function offlineCacheDir(home: string = resolveDshHome()): string {
  return join(home, 'dsh-market', 'offline-cache')
}

/**
 * Download an offline-source tarball into the local cache and verify its
 * declared identity (size and SHA-256) before it is handed to pnpm.
 */
export async function materializeOfflineTarball(
  entry: Pick<RegistryPlugin, 'name' | 'version' | 'tarball' | 'sha256' | 'size'>,
  options: { home?: string; signal?: AbortSignal } = {},
): Promise<string> {
  const url = entry.tarball
  if (typeof url !== 'string' || !/^https?:\/\//iu.test(url)) throw new Error('offline artifact has no http(s) tarball URL')
  const dir = offlineCacheDir(options.home)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const expectedSha = typeof entry.sha256 === 'string' && /^[a-f0-9]{64}$/iu.test(entry.sha256) ? entry.sha256.toLowerCase() : null
  const expectedSize = typeof entry.size === 'number' && Number.isSafeInteger(entry.size) && entry.size >= 0 ? entry.size : null
  const baseName = `${safeFilePart(String(entry.name))}-${safeFilePart(String(entry.version ?? '0.0.0'))}.tgz`
  const target = join(dir, baseName)
  if (existsSync(target)) {
    const existing = readFileSync(target)
    const sha = createHash('sha256').update(existing).digest('hex')
    const matchesSize = expectedSize === null || existing.length === expectedSize
    const matchesSha = expectedSha === null || sha === expectedSha
    if (matchesSize && matchesSha) {
      return target
    }
    rmSync(target, { force: true })
  }
  const signal = options.signal ?? AbortSignal.timeout(10 * 60 * 1000)
  const response = await marketFetch(url, { signal, headers: { accept: 'application/gzip, application/octet-stream' } })
  if (!response.ok) throw new Error(`offline source answered HTTP ${String(response.status)} for ${url}`)
  const declaredLength = Number(response.headers.get('content-length') ?? 'NaN')
  if (Number.isFinite(declaredLength) && declaredLength > MAX_OFFLINE_ARTIFACT_BYTES) throw new Error('offline artifact is larger than 1 GiB')
  const data = Buffer.from(await response.arrayBuffer())
  if (data.length > MAX_OFFLINE_ARTIFACT_BYTES) throw new Error('offline artifact is larger than 1 GiB')
  if (expectedSize !== null && data.length !== expectedSize) throw new Error(`offline artifact size mismatch (expected ${String(expectedSize)}, got ${String(data.length)})`)
  const sha = createHash('sha256').update(data).digest('hex')
  if (expectedSha !== null && sha !== expectedSha) throw new Error('offline artifact checksum mismatch')
  const temporary = `${target}.${String(process.pid)}.tmp`
  writeFileSync(temporary, data, { mode: 0o600 })
  renameSync(temporary, target)
  return target
}

export interface PublishResult {
  ok?: boolean
  plugin?: { name?: string; version?: string }
  error?: string
}

/**
 * Forward one exported offline artifact (the .tgz produced by
 * dsh-plugin-offline) to the internal server, which stores it and updates its
 * index. Runs on the market host, so the browser needs no CORS or token.
 */
export async function publishOfflineArtifact(
  baseUrl: string,
  artifact: Buffer,
  options: { token?: string | null; category?: string; descriptionZh?: string; descriptionEn?: string; signal?: AbortSignal } = {},
): Promise<PublishResult> {
  const base = offlineSourceBaseUrl(baseUrl)
  if (base === null) throw new Error('offline source address is invalid')
  const query = new URLSearchParams()
  if (options.category !== undefined && options.category.trim() !== '') query.set('category', options.category.trim())
  if (options.descriptionZh !== undefined && options.descriptionZh.trim() !== '') query.set('description_zh', options.descriptionZh.trim())
  if (options.descriptionEn !== undefined && options.descriptionEn.trim() !== '') query.set('description_en', options.descriptionEn.trim())
  const suffix = query.size === 0 ? '' : `?${query.toString()}`
  const headers: Record<string, string> = {
    'content-type': 'application/gzip',
    accept: 'application/json',
    'user-agent': 'testagent-dsh-market',
  }
  if (typeof options.token === 'string' && options.token.trim() !== '') headers.authorization = `Bearer ${options.token.trim()}`
  const response = await marketFetch(`${base}/api/plugins/publish${suffix}`, {
    method: 'POST',
    headers,
    body: artifact,
    signal: options.signal ?? AbortSignal.timeout(10 * 60 * 1000),
  })
  const text = await response.text()
  let body: PublishResult
  try {
    body = JSON.parse(text) as PublishResult
  } catch {
    body = { ok: false, error: `HTTP ${String(response.status)}: ${text.slice(0, 200)}` }
  }
  if (!response.ok && body.ok !== false) body.ok = false
  if (response.ok && body.ok === undefined) body.ok = true
  if (body.ok === false && (typeof body.error !== 'string' || body.error === '')) body.error = `HTTP ${String(response.status)}`
  return body
}
