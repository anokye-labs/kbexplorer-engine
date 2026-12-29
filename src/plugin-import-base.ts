import { isAbsolute, resolve, sep as pathSep } from 'node:path'
import { pathToFileURL } from 'node:url'

export function resolveImportBaseUrl(importBaseUrl: string | URL): URL {
  if (importBaseUrl instanceof URL || importBaseUrl.startsWith('file:')) {
    const normalizedBaseUrl = new URL(importBaseUrl instanceof URL ? importBaseUrl.href : importBaseUrl)
    if (normalizedBaseUrl.protocol === 'file:' && !normalizedBaseUrl.pathname.endsWith('/')) {
      normalizedBaseUrl.pathname = `${normalizedBaseUrl.pathname}/`
    }
    return normalizedBaseUrl
  }

  const absolutePath = isAbsolute(importBaseUrl) ? importBaseUrl : resolve(importBaseUrl)
  const normalizedPath = absolutePath.endsWith(pathSep) ? absolutePath : `${absolutePath}${pathSep}`
  return pathToFileURL(normalizedPath)
}
