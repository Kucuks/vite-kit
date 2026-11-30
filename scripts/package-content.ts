/** Shared by packed-archive verification and platform regression fixtures. */
export function inspectPackedContent(path: string, content: string): string[] {
  const errors: string[] = []
  if (
    /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|ghp_[A-Za-z0-9]{30,}|npm_[A-Za-z0-9]{30,}|[A-Za-z]:[\\/](?:Users|Projects)[\\/]|\/(?:home|Users)\/[^/\s]+\//.test(
      content,
    )
  ) {
    errors.push(`packed file contains a local build path or secret-like value: ${path}`)
  }
  if (path.endsWith('.map')) {
    const map = JSON.parse(content) as { sources?: string[]; sourceRoot?: string; file?: string }
    if (
      [...(map.sources ?? []), map.sourceRoot ?? '', map.file ?? ''].some((source) =>
        /^(?:\/|[A-Za-z]:[\\/]|file:)/.test(source),
      )
    ) {
      errors.push(`source map contains a builder-local absolute path: ${path}`)
    }
  }
  return errors
}
interface PackResult {
  filename: string
  name: string
  size: number
  unpackedSize: number
  files: { path: string }[]
}

export function readPackResult(output: string, packageName: string): PackResult {
  const result = JSON.parse(output) as PackResult[] | Record<string, PackResult>
  const packages = Array.isArray(result) ? result : Object.values(result)
  const [packed] = packages
  if (packages.length !== 1 || packed?.name !== packageName) {
    throw new Error(`npm pack did not report exactly one package named ${packageName}`)
  }
  return packed
}
