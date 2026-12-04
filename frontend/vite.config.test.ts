import { expect, it } from 'vitest'
import { releaseVersion, type CachedPublicFile } from './vite.config'

const shell = '<html><body>shell</body></html>'
const worker = 'self.addEventListener("install", () => {})'
const files = ['/index.html', '/manifest.webmanifest', '/icons/icon-192.png']
const publicFiles: CachedPublicFile[] = [
  { path: '/manifest.webmanifest', contents: new Uint8Array([1, 2, 3]) },
  { path: '/icons/icon-192.png', contents: new Uint8Array([4, 5, 6]) },
]

it('is deterministic for identical release inputs', () => {
  expect(releaseVersion(shell, worker, files, publicFiles)).toBe(
    releaseVersion(
      shell,
      worker,
      [...files],
      publicFiles.map((file) => ({ ...file })),
    ),
  )
})

it('changes when a cached public file changes bytes', () => {
  const changed = publicFiles.map((file, index) =>
    index === 0 ? { ...file, contents: new Uint8Array([1, 2, 4]) } : file,
  )
  expect(releaseVersion(shell, worker, files, changed)).not.toBe(
    releaseVersion(shell, worker, files, publicFiles),
  )
})
