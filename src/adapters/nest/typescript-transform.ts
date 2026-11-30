import { basename, dirname, resolve } from 'node:path'
import ts from 'typescript'
import type { Plugin } from 'vite'
import { resolveViteLinkConfig } from '../../config/defaults'
import { toPosixPath } from '../../core/fs'
import { getCompilerOptions } from '../../core/tsconfig'
import type { ResolvedViteLinkConfig, ViteLinkOptions } from '../../types'

const TS_FILE_RE = /\.(?:[cm]?ts)$/
const REFLECT_METADATA_RE =
  /(?:import\s+['"]reflect-metadata['"]|from\s+['"]reflect-metadata['"]|require\(['"]reflect-metadata['"]\))/

export function createNestTypeScriptTransformPlugin(
  options: ViteLinkOptions | ResolvedViteLinkConfig,
): Plugin {
  let resolved = isResolvedConfig(options) ? Promise.resolve(options) : undefined
  let compilerOptions: ts.CompilerOptions | undefined
  let entryId: string | undefined
  let entryBasename: string | undefined

  const prepare = async (viteRoot?: string, viteMode?: string) => {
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
    compilerOptions ??= createCompilerOptions(config)
    entryId = normalizeId(config.entry)
    entryBasename = basename(entryId)
    return compilerOptions
  }

  return {
    name: 'vite-link:nest-typescript-decorators',
    enforce: 'pre',

    async configResolved(config) {
      await prepare(config.root, config.mode)
    },

    async transform(code, id) {
      const cleanId = id.split('?')[0]
      if (!cleanId || !TS_FILE_RE.test(cleanId)) return null
      if (cleanId.endsWith('.d.ts')) return null
      if (cleanId.includes('/node_modules/') || cleanId.includes('\\node_modules\\')) return null

      const transpileOptions = compilerOptions ?? (await prepare())
      const isEntry = Boolean(
        entryBasename && cleanId.endsWith(entryBasename) && normalizeId(cleanId) === entryId,
      )

      if (!isEntry && (!code.includes('@') || !hasDecoratorToken(code))) {
        return null
      }

      // Standalone consumers pass any transformed module to a JavaScript loader.
      // TypeScript emits metadata for local aliases and keeps decorator helpers inline.
      const result = ts.transpileModule(code, {
        fileName: cleanId,
        compilerOptions: transpileOptions,
        reportDiagnostics: true,
      })
      const syntaxErrors = (result.diagnostics ?? []).filter(
        (diagnostic) => diagnostic.file && diagnostic.category === ts.DiagnosticCategory.Error,
      )
      if (syntaxErrors.length > 0) {
        throw new Error(
          ts.formatDiagnostics(syntaxErrors, {
            getCanonicalFileName: (fileName) => fileName,
            getCurrentDirectory: () => '',
            getNewLine: () => '\n',
          }),
        )
      }

      const output = maybePrependReflectMetadata(result.outputText, isEntry)
      const map = result.sourceMapText
        ? (JSON.parse(result.sourceMapText) as { mappings: string })
        : null
      if (map && output !== result.outputText) map.mappings = `;${map.mappings}`
      return { code: output, map }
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

function createCompilerOptions(config: ResolvedViteLinkConfig): ts.CompilerOptions {
  const rawOptions = getCompilerOptions(config.tsconfigRaw)
  const { options } = ts.convertCompilerOptionsFromJson(
    rawOptions,
    dirname(config.tsconfig),
    config.tsconfig,
  )
  return {
    ...options,
    module: ts.ModuleKind.ESNext,
    sourceMap: Boolean(config.build.sourcemap),
    inlineSourceMap: false,
    inlineSources: Boolean(config.build.sourcemap),
    noEmitHelpers: false,
    importHelpers: false,
    isolatedModules: true,
    experimentalDecorators: true,
    emitDecoratorMetadata: rawOptions.emitDecoratorMetadata === true,
  }
}

function maybePrependReflectMetadata(output: string, isEntry: boolean): string {
  if (!isEntry || hasReflectMetadataBeforeNest(output)) return output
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
