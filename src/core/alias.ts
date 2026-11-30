import { readdirSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, resolve } from 'node:path'
import type { Plugin } from 'vite'
import { toPosixPath } from './fs'
import { getBaseUrl, getTsconfigPaths } from './tsconfig'

interface TsconfigPathEntry {
  key: string
  replacement: string
  regex?: RegExp
}

interface DirectoryEntry {
  name: string
  isFile: boolean
  isDirectory: boolean
  isSymbolicLink: boolean
}

interface DirectorySnapshot {
  realDir: string
  entries: Map<string, DirectoryEntry>
}

export function createTsconfigPathResolverPlugin(
  tsconfig: Record<string, unknown>,
  tsconfigPath: string,
): Plugin {
  const paths = getTsconfigPaths(tsconfig)
  const baseUrl = getBaseUrl(tsconfig, tsconfigPath)
  const cache = new Map<string, string>()
  const dirCache = new Map<string, DirectorySnapshot | null>()
  const unmatchedBareSpecifiers = new Set<string>()
  let inBuild = false

  const entries: TsconfigPathEntry[] = Object.entries(paths)
    .flatMap(([key, replacements]) => {
      return replacements.map((replacement) => {
        if (key.includes('*')) {
          return {
            key,
            replacement,
            regex: new RegExp(`^${wildcardPatternToRegexSource(key, '(.+)')}$`),
          }
        }

        return { key, replacement, regex: undefined }
      })
    })
    .filter((entry): entry is TsconfigPathEntry => Boolean(entry.replacement))

  const clearCaches = () => {
    cache.clear()
    dirCache.clear()
  }

  return {
    name: 'vite-link:module-canonicalizer',
    enforce: 'pre',
    buildStart() {
      inBuild = true
      clearCaches()
    },
    buildEnd() {
      inBuild = false
    },
    watchChange() {
      clearCaches()
    },
    resolveId(source, importer) {
      const sourceId = stripQuery(source)
      if (!sourceId || isVirtualId(sourceId)) return null
      if (unmatchedBareSpecifiers.has(sourceId)) return null

      const importerId = importer ? stripQuery(importer) : undefined
      const cacheKey = `${importerId ?? ''}\0${sourceId}`
      const cached = cache.get(cacheKey)
      if (cached) {
        if (inBuild || isFile(cached)) return cached
        cache.delete(cacheKey)
        dirCache.clear()
      }

      const tsconfigResult = resolveTsconfigPath(sourceId, baseUrl, entries, dirCache, inBuild)
      if (tsconfigResult.resolved) {
        if (cache.size >= MODULE_RESOLUTION_CACHE_LIMIT) cache.clear()
        cache.set(cacheKey, tsconfigResult.resolved)
        return tsconfigResult.resolved
      }

      if (isBareSpecifier(sourceId)) {
        if (!tsconfigResult.matchedPattern) {
          if (unmatchedBareSpecifiers.size >= MODULE_RESOLUTION_CACHE_LIMIT) {
            unmatchedBareSpecifiers.clear()
          }
          unmatchedBareSpecifiers.add(sourceId)
        }
        return null
      }

      const resolved = resolveLocalPath(sourceId, importerId, dirCache, inBuild) ?? null

      if (resolved) {
        if (cache.size >= MODULE_RESOLUTION_CACHE_LIMIT) cache.clear()
        cache.set(cacheKey, resolved)
      }
      return resolved
    },
  }
}

function escapeRegex(input: string): string {
  return input.replace(/[|\\{}()[\]^$+?.*]/g, '\\$&')
}

function wildcardPatternToRegexSource(pattern: string, capture: string): string {
  return pattern.split('*').map(escapeRegex).join(capture)
}

function resolveExistingModule(
  target: string,
  dirCache: Map<string, DirectorySnapshot | null>,
  inBuild: boolean,
): string | undefined {
  const normalized = normalizeDrivePath(target)
  const dir = dirname(normalized)
  const hadCachedDir = dirCache.has(dir)
  const resolved = resolveExistingModuleFromCache(normalized, dir, dirCache)
  if (resolved) return resolved

  // Outside an active Vite build (e.g. direct resolveId calls between file writes),
  // refresh a previously cached directory on miss so newly created files are discovered.
  if (!inBuild && hadCachedDir) {
    dirCache.delete(dir)
    dirCache.delete(normalized)
    return resolveExistingModuleFromCache(normalized, dir, dirCache)
  }

  return undefined
}

function resolveExistingModuleFromCache(
  normalized: string,
  dir: string,
  dirCache: Map<string, DirectorySnapshot | null>,
): string | undefined {
  const snapshot = getDirectorySnapshot(dir, dirCache)
  if (!snapshot) return undefined

  const base = basename(normalized)
  const ext = extname(base)

  const exactEntry = lookupDirectoryEntry(snapshot, base)
  if (exactEntry) {
    const exactMatch = resolveDirectoryEntryAsFile(snapshot.realDir, exactEntry)
    if (exactMatch) return exactMatch
  }

  const tsCounterpart = jsToTsExtension(ext)
  if (tsCounterpart) {
    const counterpartEntry = lookupDirectoryEntry(
      snapshot,
      base.slice(0, -ext.length) + tsCounterpart,
    )
    if (counterpartEntry) {
      const match = resolveDirectoryEntryAsFile(snapshot.realDir, counterpartEntry)
      if (match) return match
    }
  }

  if (!MODULE_EXTENSIONS.includes(ext)) {
    for (const candidateExt of MODULE_EXTENSIONS) {
      const candidateEntry = lookupDirectoryEntry(snapshot, `${base}${candidateExt}`)
      if (!candidateEntry) continue
      const match = resolveDirectoryEntryAsFile(snapshot.realDir, candidateEntry)
      if (match) return match
    }
  }

  if (exactEntry && (exactEntry.isDirectory || exactEntry.isSymbolicLink)) {
    const subSnapshot = getDirectorySnapshot(normalized, dirCache)
    if (subSnapshot) {
      for (const candidateExt of MODULE_EXTENSIONS) {
        const indexEntry = lookupDirectoryEntry(subSnapshot, `index${candidateExt}`)
        if (!indexEntry) continue
        const match = resolveDirectoryEntryAsFile(subSnapshot.realDir, indexEntry)
        if (match) return match
      }
    }
  }

  return undefined
}

function getDirectorySnapshot(
  dir: string,
  dirCache: Map<string, DirectorySnapshot | null>,
): DirectorySnapshot | null {
  const cached = dirCache.get(dir)
  if (cached !== undefined) return cached

  let snapshot: DirectorySnapshot | null = null
  try {
    const realDir = toPosixPath(realpathSync.native(dir))
    const dirents = readdirSync(realDir, { withFileTypes: true })
    const entries = new Map<string, DirectoryEntry>()
    for (const dirent of dirents) {
      entries.set(normalizeEntryKey(dirent.name), {
        name: dirent.name,
        isFile: dirent.isFile(),
        isDirectory: dirent.isDirectory(),
        isSymbolicLink: dirent.isSymbolicLink(),
      })
    }
    snapshot = { realDir, entries }
  } catch {
    snapshot = null
  }

  if (dirCache.size >= DIRECTORY_CACHE_LIMIT) dirCache.clear()
  dirCache.set(dir, snapshot)
  return snapshot
}

function lookupDirectoryEntry(
  snapshot: DirectorySnapshot,
  name: string,
): DirectoryEntry | undefined {
  return snapshot.entries.get(normalizeEntryKey(name))
}

function resolveDirectoryEntryAsFile(realDir: string, entry: DirectoryEntry): string | undefined {
  const fullPath = `${realDir}/${entry.name}`
  if (entry.isFile) return fullPath
  if (entry.isSymbolicLink && isFile(fullPath)) return canonicalFileId(fullPath)
  return undefined
}

function normalizeEntryKey(name: string): string {
  return IS_CASE_INSENSITIVE_FS ? name.toLowerCase() : name
}

function resolveTsconfigPath(
  source: string,
  baseUrl: string,
  entries: TsconfigPathEntry[],
  dirCache: Map<string, DirectorySnapshot | null>,
  inBuild: boolean,
): { resolved: string | undefined; matchedPattern: boolean } {
  if (!source || isVirtualId(source)) return { resolved: undefined, matchedPattern: false }

  let matchedPattern = false
  for (const entry of entries) {
    if (entry.regex) {
      const match = entry.regex.exec(source)
      if (!match) continue
      matchedPattern = true
      const replacement = replaceStars(entry.replacement, match.slice(1))
      const resolved = resolveExistingModule(resolve(baseUrl, replacement), dirCache, inBuild)
      if (resolved) return { resolved, matchedPattern: true }
      continue
    }

    if (source !== entry.key) continue
    matchedPattern = true
    const resolved = resolveExistingModule(resolve(baseUrl, entry.replacement), dirCache, inBuild)
    if (resolved) return { resolved, matchedPattern: true }
  }

  return { resolved: undefined, matchedPattern }
}

function resolveLocalPath(
  source: string,
  importer: string | undefined,
  dirCache: Map<string, DirectorySnapshot | null>,
  inBuild: boolean,
): string | undefined {
  if (!source || isVirtualId(source) || isBareSpecifier(source)) return undefined

  if (source.startsWith('.')) {
    if (!importer || isVirtualId(importer) || importer.includes('/node_modules/')) return undefined
    return resolveExistingModule(
      resolve(dirname(normalizeDrivePath(importer)), source),
      dirCache,
      inBuild,
    )
  }

  if (isAbsoluteSpecifier(source)) {
    const resolved = resolveExistingModule(normalizeDrivePath(source), dirCache, inBuild)
    if (resolved?.includes('/node_modules/')) return undefined
    return resolved
  }

  return undefined
}

function canonicalFileId(path: string): string {
  return toPosixPath(realpathSync.native(path))
}

function stripQuery(id: string): string {
  const index = id.indexOf('?')
  return index === -1 ? normalizeDrivePath(id) : normalizeDrivePath(id.slice(0, index))
}

function normalizeDrivePath(path: string): string {
  return toPosixPath(path).replace(/^\/([A-Za-z]:\/)/, '$1')
}

function isBareSpecifier(source: string): boolean {
  return !source.startsWith('.') && !isAbsoluteSpecifier(source)
}

function isAbsoluteSpecifier(source: string): boolean {
  return isAbsolute(source) || /^[A-Za-z]:[\\/]/.test(source) || /^\/[A-Za-z]:\//.test(source)
}

function isVirtualId(source: string): boolean {
  return source.startsWith('\0') || source.startsWith('node:') || source.startsWith('data:')
}

function replaceStars(pattern: string, values: string[]): string {
  let index = 0
  return pattern.replaceAll('*', () => values[index++] ?? '')
}

function jsToTsExtension(ext: string): string | undefined {
  if (ext === '.js') return '.ts'
  if (ext === '.mjs') return '.mts'
  if (ext === '.cjs') return '.cts'
  if (ext === '.jsx') return '.tsx'
  return undefined
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

const MODULE_RESOLUTION_CACHE_LIMIT = 50_000
const DIRECTORY_CACHE_LIMIT = 5_000
const IS_CASE_INSENSITIVE_FS = process.platform === 'win32' || process.platform === 'darwin'
const MODULE_EXTENSIONS = ['.ts', '.mts', '.cts', '.tsx', '.js', '.mjs', '.cjs', '.jsx', '.json']
