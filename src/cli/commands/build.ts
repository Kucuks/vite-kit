import { build as viteBuild } from 'vite'
import { collectEmittedOutputPaths, copyAssets } from '../../assets'
import { reportDiagnostics, runDiagnostics, shouldFailDiagnostics } from '../../diagnostics'
import { runMetadataGenerators } from '../../metadata'
import { runTypecheck } from '../../typecheck'
import { clearConsole } from '../../core/console'
import { createCliContext, type CliGlobalOptions } from '../context'
import { validateBuildOutput } from '../validate'

export async function buildCommand(options: CliGlobalOptions): Promise<void> {
  const { config, viteConfig } = await createCliContext(options, 'build')

  clearConsole(config.clearScreen)
  const diagnostics = await runDiagnostics(config, viteConfig)
  reportDiagnostics(diagnostics)
  if (
    shouldFailDiagnostics(diagnostics, {
      strict: options.strict ?? config.diagnostics.strict,
      failOn: config.diagnostics.failOn,
    })
  ) {
    throw new Error('Diagnostics failed')
  }

  let buildResult: Awaited<ReturnType<typeof viteBuild>>
  if (config.typecheck.build === 'async') {
    const [, result] = await Promise.all([runTypecheck(config), viteBuild(viteConfig)])
    buildResult = result
  } else {
    if (config.typecheck.build !== false) {
      await runTypecheck(config)
    }
    buildResult = await viteBuild(viteConfig)
  }

  await Promise.all([
    validateBuildOutput(config),
    copyAssets(config, collectEmittedOutputPaths(config, buildResult)),
  ])
  await runMetadataGenerators(config)
}
