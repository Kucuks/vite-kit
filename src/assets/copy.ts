import type { Stats } from 'node:fs'
import { copyFile, lstat, realpath, rm } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import fg from 'fast-glob'
import type { AssetPattern, ResolvedViteLinkConfig } from '../types'
import { mapConcurrent } from '../core/concurrency'
import { ensureDir, fileExists, toPosixPath } from '../core/fs'
import { isExcludedByGlob, matchesGlobPattern } from '../core/glob'

export interface AssetCopyResult {
  copied: number
  removed: number
  files: string[]
}

export async function copyAssets(
  config: ResolvedViteLinkConfig,
  protectedOutputs: ReadonlySet<string> = collectEmittedOutputPaths(config),
): Promise<AssetCopyResult> {
  if (config.assets.length === 0) return { copied: 0, removed: 0, files: [] }

  const tasks: Array<{ source: string; target: string; outDir: string }> = []
  const targetOwners = new Map<string, string>()
  const protectedTargets = normalizeProtectedOutputs(protectedOutputs)

  const matchedGroups = await Promise.all(
    config.assets.map(async (pattern) => ({
      pattern,
      matches: await matchAssetFiles(config.root, pattern),
    })),
  )

  for (const { pattern, matches } of matchedGroups) {
    for (const file of matches) {
      const { target, outDir } = resolveAssetMapping(
        config.root,
        config.build.outDir,
        pattern,
        file,
      )
      const targetKey = normalizeTargetKey(target)
      assertNotProtectedOutput(protectedTargets, target)
      const previous = targetOwners.get(targetKey)
      if (previous && previous !== file) {
        throw new Error(`Asset target collision: ${previous} and ${file} both map to ${target}`)
      }
      if (previous) continue
      targetOwners.set(targetKey, file)
      tasks.push({ source: file, target, outDir })
    }
  }

  if (tasks.length === 0) return { copied: 0, removed: 0, files: [] }

  const boundaryCache = createAssetBoundaryCache(config.root)
  const files = await mapConcurrent(
    tasks,
    ASSET_COPY_CONCURRENCY,
    async ({ source, target, outDir }) => {
      const [sourceStat, targetStat] = await Promise.all([
        assertRealAssetSourceContained(config.root, source, boundaryCache),
        assertRealAssetTargetContained(config.root, outDir, target, boundaryCache),
      ])
      if (shouldCopyAsset(sourceStat, targetStat)) {
        await copyFile(source, target)
      }
      return target
    },
  )

  return { copied: files.length, removed: 0, files }
}

export async function copyChangedAsset(
  config: ResolvedViteLinkConfig,
  file: string,
  protectedOutputs: ReadonlySet<string> = collectEmittedOutputPaths(config),
): Promise<{ copied: boolean; removed: boolean; restart: boolean; target?: string }> {
  const absolute = isAbsolute(file) ? file : resolve(config.root, file)
  const pattern = findMatchingAssetPattern(config, absolute)
  if (!pattern) return { copied: false, removed: false, restart: false }

  const { target, outDir } = resolveAssetMapping(
    config.root,
    config.build.outDir,
    pattern,
    absolute,
  )
  assertNotProtectedOutput(normalizeProtectedOutputs(protectedOutputs), target)
  if (await fileExists(absolute)) {
    await assertRealAssetSourceContained(config.root, absolute)
    await ensureDir(dirname(target))
    await assertRealAssetTargetContained(config.root, outDir, target)
    await copyFile(absolute, target)
    return { copied: true, removed: false, restart: pattern.restart ?? false, target }
  }

  if (await fileExists(target)) {
    await assertRealAssetTargetContained(config.root, outDir, target)
    await rm(target, { force: true })
  }
  return { copied: false, removed: true, restart: pattern.restart ?? false, target }
}

export function findMatchingAssetPattern(
  config: ResolvedViteLinkConfig,
  file: string,
): AssetPattern | undefined {
  const absolute = isAbsolute(file) ? file : resolve(config.root, file)

  for (const pattern of config.assets) {
    if (!matchesGlobPattern(config.root, absolute, pattern.include)) continue
    if (isExcludedByGlob(config.root, absolute, pattern.exclude)) continue
    return pattern
  }

  return undefined
}

async function matchAssetFiles(root: string, pattern: AssetPattern): Promise<string[]> {
  const include = Array.isArray(pattern.include) ? pattern.include : [pattern.include]
  const exclude = Array.isArray(pattern.exclude)
    ? pattern.exclude
    : pattern.exclude
      ? [pattern.exclude]
      : []

  return fg(include, {
    cwd: root,
    absolute: true,
    onlyFiles: true,
    ignore: ['**/node_modules/**', '**/dist/**', ...exclude],
    followSymbolicLinks: false,
  })
}

export function resolveAssetTarget(
  root: string,
  buildOutDir: string,
  pattern: AssetPattern,
  file: string,
): string {
  return resolveAssetMapping(root, buildOutDir, pattern, file).target
}

function resolveAssetMapping(
  root: string,
  buildOutDir: string,
  pattern: AssetPattern,
  file: string,
): { target: string; outDir: string } {
  const base = resolve(root, pattern.base ?? inferBase(pattern))
  const outDir = resolve(root, pattern.outDir ?? buildOutDir)
  const rel = relative(base, file)
  if (isOutside(rel)) {
    throw new Error(`Asset source is outside its configured base: ${file}`)
  }

  const target = resolve(outDir, rel)
  const targetRelative = relative(outDir, target)
  if (isOutside(targetRelative)) {
    throw new Error(`Asset target escapes its configured output directory: ${target}`)
  }
  return { target, outDir }
}

function inferBase(pattern: AssetPattern): string {
  const first = Array.isArray(pattern.include) ? pattern.include[0] : pattern.include
  if (!first) return '.'
  const wildcardIndex = first.search(/[*{]/)
  const prefix = wildcardIndex === -1 ? dirname(first) : first.slice(0, wildcardIndex)
  const clean = prefix.replace(/[/\\][^/\\]*$/, '')
  return toPosixPath(clean || '.')
}

interface AssetBoundaryCache {
  realRoot: Promise<string>
  realSourceDirs: Map<string, Promise<string>>
  realOutDirs: Map<string, Promise<string>>
  verifiedTargetParents: Map<string, Promise<void>>
}

function createAssetBoundaryCache(root: string): AssetBoundaryCache {
  return {
    realRoot: realpath(root),
    realSourceDirs: new Map(),
    realOutDirs: new Map(),
    verifiedTargetParents: new Map(),
  }
}

async function assertRealAssetSourceContained(
  root: string,
  file: string,
  cache?: AssetBoundaryCache,
): Promise<Stats | undefined> {
  if (!cache) {
    const [realRoot, realFile] = await Promise.all([realpath(root), realpath(file)])
    if (isOutside(relative(realRoot, realFile))) {
      throw new Error(`Asset source resolves outside the project root: ${file}`)
    }
    return undefined
  }

  const sourceDir = dirname(file)
  let realSourceDirPromise = cache.realSourceDirs.get(sourceDir)
  if (!realSourceDirPromise) {
    realSourceDirPromise = realpath(sourceDir)
    cache.realSourceDirs.set(sourceDir, realSourceDirPromise)
  }

  const [realRoot, realSourceDir, fileStat] = await Promise.all([
    cache.realRoot,
    realSourceDirPromise,
    lstat(file),
  ])
  if (isOutside(relative(realRoot, realSourceDir))) {
    throw new Error(`Asset source resolves outside the project root: ${file}`)
  }
  if (fileStat.isSymbolicLink()) {
    const realFile = await realpath(file)
    if (isOutside(relative(realRoot, realFile))) {
      throw new Error(`Asset source resolves outside the project root: ${file}`)
    }
  }
  return fileStat
}

async function assertRealAssetTargetContained(
  root: string,
  outDir: string,
  target: string,
  cache?: AssetBoundaryCache,
): Promise<Stats | undefined> {
  if (cache) {
    let realOutDirPromise = cache.realOutDirs.get(outDir)
    if (!realOutDirPromise) {
      realOutDirPromise = (async () => {
        await ensureDir(outDir)
        const [realRoot, realOutDir] = await Promise.all([cache.realRoot, realpath(outDir)])
        if (isOutside(relative(realRoot, realOutDir))) {
          throw new Error(`Asset output directory resolves outside the project root: ${outDir}`)
        }
        return realOutDir
      })()
      cache.realOutDirs.set(outDir, realOutDirPromise)
    }

    const targetParent = dirname(target)
    const parentKey = `${outDir}\0${targetParent}`
    let verifiedParent = cache.verifiedTargetParents.get(parentKey)
    if (!verifiedParent) {
      verifiedParent = (async () => {
        const realOutDir = await realOutDirPromise
        await ensureDir(targetParent)
        const realTargetParent = await realpath(targetParent)
        if (isOutside(relative(realOutDir, realTargetParent))) {
          throw new Error(`Asset target resolves outside its output directory: ${target}`)
        }
      })()
      cache.verifiedTargetParents.set(parentKey, verifiedParent)
    }
    await verifiedParent
  } else {
    await ensureDir(outDir)
    const [realRoot, realOutDir, realTargetParent] = await Promise.all([
      realpath(root),
      realpath(outDir),
      realpath(dirname(target)),
    ])
    if (isOutside(relative(realRoot, realOutDir))) {
      throw new Error(`Asset output directory resolves outside the project root: ${outDir}`)
    }
    if (isOutside(relative(realOutDir, realTargetParent))) {
      throw new Error(`Asset target resolves outside its output directory: ${target}`)
    }
  }

  try {
    const targetStat = await lstat(target)
    if (targetStat.isSymbolicLink()) {
      throw new Error(`Asset target must not be a symbolic link: ${target}`)
    }
    return targetStat
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  }
}

function shouldCopyAsset(sourceStat: Stats | undefined, targetStat: Stats | undefined): boolean {
  if (!sourceStat || !targetStat || !targetStat.isFile()) return true
  return sourceStat.size !== targetStat.size || targetStat.mtimeMs <= sourceStat.mtimeMs
}

/** Collect the emitted entry, chunks and assets reported by a Vite build. */
export function collectEmittedOutputPaths(
  config: ResolvedViteLinkConfig,
  buildResult?: unknown,
): Set<string> {
  const outDir = resolve(config.root, config.build.outDir)
  const paths = new Set<string>([resolve(outDir, config.build.entryFileName)])
  const results = Array.isArray(buildResult) ? buildResult : [buildResult]
  for (const result of results) {
    if (!result || typeof result !== 'object' || !('output' in result)) continue
    const output = result.output
    if (!Array.isArray(output)) continue
    for (const item of output) {
      if (!item || typeof item !== 'object' || !('fileName' in item)) continue
      if (typeof item.fileName === 'string') {
        const emittedPath = resolve(outDir, item.fileName)
        paths.add(emittedPath)
        if (
          'type' in item &&
          item.type === 'chunk' &&
          (config.build.sourcemap === true || config.build.sourcemap === 'hidden')
        ) {
          paths.add(`${emittedPath}.map`)
        }
      }
    }
  }
  return paths
}

function normalizeProtectedOutputs(paths: ReadonlySet<string>): Set<string> {
  return new Set([...paths].map((path) => normalizeTargetKey(resolve(path))))
}

function assertNotProtectedOutput(protectedTargets: ReadonlySet<string>, target: string): void {
  if (protectedTargets.has(normalizeTargetKey(target))) {
    throw new Error(`Asset target collision with emitted build output: ${target}`)
  }
}

function normalizeTargetKey(target: string): string {
  return process.platform === 'win32' ? target.toLowerCase() : target
}

function isOutside(relativePath: string): boolean {
  return (
    relativePath === '..' ||
    relativePath.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) ||
    isAbsolute(relativePath)
  )
}

const ASSET_COPY_CONCURRENCY = 16
