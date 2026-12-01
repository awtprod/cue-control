// `npm run e2e`: Playwright's Electron tests on any OS. On Linux they run under `xvfb-run -a` (a
// virtual display, package `xvfb`); on Windows and macOS against the real desktop session.
// Extra arguments go to `playwright test`, e.g. `npm run e2e -- tests/e2e/foundation.spec.ts`.

import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const cli = require.resolve('@playwright/test/cli')
const args = [cli, 'test', ...process.argv.slice(2)]
const [command, commandArgs] = process.platform === 'linux' ? ['xvfb-run', ['-a', process.execPath, ...args]] : [process.execPath, args]

const child = spawn(command, commandArgs, { stdio: 'inherit' })
const forward = (signal: NodeJS.Signals) => () => child.kill(signal)
process.on('SIGINT', forward('SIGINT'))
process.on('SIGTERM', forward('SIGTERM'))
child.on('error', (err) => {
  console.error(`could not start ${command}: ${err.message}${command === 'xvfb-run' ? ' (install the xvfb package)' : ''}`)
  process.exit(1)
})
child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)))
