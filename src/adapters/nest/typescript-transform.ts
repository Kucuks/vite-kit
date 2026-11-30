import { basename, resolve } from 'node:path'
import ts from 'typescript'
import { transformWithOxc, type Plugin } from 'vite'
import { resolveViteLinkConfig } from '../../config/defaults'
import { toPosixPath } from '../../core/fs'
import { getCompilerOptions } from '../../core/tsconfig'
import type { ResolvedViteLinkConfig, ViteLinkOptions } from '../../types'

const TS_FILE_RE = /\.(?:[cm]?ts)$/
const POSSIBLE_DECORATOR_RE = /(?:^|[^'"`\w])@/
const REFLECT_METADATA_RE =
  /(?:import\s+['"]reflect-metadata['"]|from\s+['"]reflect-metadata['"]|require\(['"]reflect-metadata['"]\))/

export function createNestTypeScriptTransformPlugin(
  options: ViteLinkOptions | ResolvedViteLinkConfig,
): Plugin {
  let resolved = isResolvedConfig(options) ? Promise.resolve(options) : undefined
  let emitDecoratorMetadata = false
  let emitSourceMap = true
  let target: string | string[] | undefined
  let entryId: string | undefined
  let entryBasename: string | undefined
  let prepared = false
  let nativeOxcEnabled = false

  const prepare = async (viteRoot?: string, viteMode?: string) => {
    if (prepared) return
    const root = options.root ?? viteRoot
    resolved ??= resolveViteLinkConfig(
      {
        ...options,
        ...(root ? { root } : {}),
      },
      'production',
      viteMode ?? 'production',
    )
    const config = await resolved
    const rawOptions = getCompilerOptions(config.tsconfigRaw)
    emitDecoratorMetadata = rawOptions.emitDecoratorMetadata === true
    emitSourceMap = Boolean(config.build.sourcemap)
    target = config.build.target
    entryId = normalizeId(config.entry)
    entryBasename = basename(entryId)
    prepared = true
  }

  return {
    name: 'vite-link:nest-typescript-decorators',
    enforce: 'pre',

    async config(userConfig, env) {
      await prepare(userConfig.root, env.mode)
      if (userConfig.oxc === false) return
      return {
        oxc: {
          decorator: {
            legacy: true,
            emitDecoratorMetadata,
          },
        },
      }
    },

    async configResolved(config) {
      await prepare(config.root, config.mode)
      nativeOxcEnabled = config.oxc !== false
    },

    async transform(code, id) {
      const cleanId = id.split('?')[0]
      if (!cleanId || !TS_FILE_RE.test(cleanId)) return null
      if (cleanId.endsWith('.d.ts')) return null
      if (cleanId.includes('/node_modules/') || cleanId.includes('\\node_modules\\')) return null

      if (!prepared) await prepare()
      const isEntry = Boolean(
        entryBasename && cleanId.endsWith(entryBasename) && normalizeId(cleanId) === entryId,
      )

      if (nativeOxcEnabled) {
        if (!isEntry) return null
        const updated = maybePrependReflectMetadata(code, code, true)
        return updated === code ? null : { code: updated, map: null }
      }

      const hasDecorator =
        code.includes('@') && POSSIBLE_DECORATOR_RE.test(code) && hasDecoratorToken(code)

      if (!isEntry && !hasDecorator) {
        return null
      }

      if (isEntry && !hasDecorator) {
        return {
          code: maybePrependReflectMetadata(code, code, true),
          map: null,
        }
      }

      const result = await transformWithOxc(code, cleanId, {
        decorator: {
          legacy: true,
          emitDecoratorMetadata,
        },
        ...(target ? { target } : {}),
        sourcemap: emitSourceMap,
      })

      return {
        code: maybePrependReflectMetadata(result.code, code, isEntry),
        map: emitSourceMap ? (result.map ?? null) : null,
      }
    },
  }
}

function hasDecoratorToken(code: string): boolean {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, code)
  while (scanner.scan() !== ts.SyntaxKind.EndOfFileToken) {
    if (scanner.getToken() === ts.SyntaxKind.AtToken) return true
  }
  return false
}

function isResolvedConfig(
  value: ViteLinkOptions | ResolvedViteLinkConfig,
): value is ResolvedViteLinkConfig {
  return 'originalOptions' in value && 'packageJson' in value
}

function maybePrependReflectMetadata(output: string, input: string, isEntry: boolean): string {
  if (!isEntry) return output
  if (hasReflectMetadataBeforeNest(input) || hasReflectMetadataBeforeNest(output)) return output
  return `import 'reflect-metadata';\n${output}`
}

function normalizeId(id: string): string {
  return toPosixPath(resolve(id)).replace(/^\/([A-Za-z]:\/)/, '$1')
}

function hasReflectMetadataBeforeNest(code: string): boolean {
  const reflectIndex = code.search(REFLECT_METADATA_RE)
  if (reflectIndex === -1) return false
  const nestIndex = code.search(/from\s+['"]@nestjs\//)
  return nestIndex === -1 || reflectIndex < nestIndex
}
