import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const pluginDir = fileURLToPath(new URL('../vendor/tauri-plugin-music-notification/', import.meta.url))
const patches = [
  'music-notification-start-service.patch',
  'music-notification-rewind-on-completion.patch',
]

function gitApply(patch, args) {
  const result = spawnSync('git', ['apply', ...args, patch], {
    cwd: pluginDir,
    encoding: 'utf8',
  })
  if (result.error) throw result.error
  return result
}

for (const name of patches) {
  const patch = fileURLToPath(new URL(`./patches/${name}`, import.meta.url))
  if (gitApply(patch, ['--reverse', '--check']).status === 0) continue
  const result = gitApply(patch, [])
  if (result.status === 0) continue
  console.error(result.stderr.trim())
  process.exit(1)
}
