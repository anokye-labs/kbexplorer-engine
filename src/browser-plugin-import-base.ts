export function resolveImportBaseUrl(importBaseUrl: string | URL): URL {
  return new URL(importBaseUrl instanceof URL ? importBaseUrl.href : importBaseUrl)
}
