// Packaged-app smoke test driver: `npm run smoke:packaged [-- --dist dist --target nsis,zip] [--allow-install]`.
//
// Installing targets (nsis: a real per-user install with file associations) only run in CI
// (CI=true) or with --allow-install, and never over an existing Cue Control install. The others
// (portable zip, mounted dmg, AppImage extract-and-run, unpacked deb) touch nothing outside a temp dir.
//
// For each installer built for this OS it installs or unpacks it the way a user would, checks what
// the installer registered, then runs tests/e2e/packaged.spec.ts (Playwright) against the installed
// executable with its own profile, then uninstalls / unmounts and checks nothing is left running.
//
//   Windows  nsis      silent per-user install (/S /D=...), .cueshow registered under HKCU, uninstall
//            zip       the portable zip, unpacked
//   macOS    dmg       mounted read-only; ad-hoc signature valid, .cueshow document type in Info.plist
//   Linux    appimage  run with APPIMAGE_EXTRACT_AND_RUN=1 (no FUSE needed) under xvfb-run
//            deb       unpacked with dpkg-deb; file modes, desktop entry and MIME type checked
//
// For every target it also reads the Electron fuses from the packaged binary and checks that
// ELECTRON_RUN_AS_NODE=1 does not turn it into a Node runtime.
//
// Every step is bounded; on timeout or failure the whole process tree is killed, and temp
// directories, mounts and installs are removed on every path.

import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { FuseV1Options, getCurrentFuseWire } from '@electron/fuses'

const root = resolve(import.meta.dirname, '..')
const require = createRequire(import.meta.url)
const playwrightCli = require.resolve('@playwright/test/cli')

const PROG_ID = 'HKCU\\Software\\Classes\\Cue Control show'
const STEP_TIMEOUT_MS = 180_000
const TEST_TIMEOUT_MS = 420_000
const UNINSTALL_TIMEOUT_MS = 120_000

type Target = 'nsis' | 'zip' | 'dmg' | 'appimage' | 'deb'
const DEFAULT_TARGETS: Record<string, Target[]> = { win32: ['nsis', 'zip'], darwin: ['dmg'], linux: ['appimage', 'deb'] }

function argValue(name: string): string | undefined {
  const i = process.argv.indexOf(name)
  return i >= 0 ? process.argv[i + 1] : undefined
}
const dist = resolve(root, argValue('--dist') ?? 'dist')

/** Targets that install into the user's account (files, registry, file associations). */
const INSTALLING: readonly Target[] = ['nsis']
const allowInstall = process.env['CI'] === 'true' || process.argv.includes('--allow-install')
const requested = argValue('--target')?.split(',') as Target[] | undefined
for (const t of requested ?? []) {
  if (INSTALLING.includes(t) && !allowInstall) {
    console.error(`refusing to run "${t}": it installs Cue Control into your user account. Pass --allow-install (CI does this with CI=true).`)
    process.exit(2)
  }
}
const targets = (requested ?? DEFAULT_TARGETS[process.platform] ?? []).filter((t) => {
  if (!INSTALLING.includes(t) || allowInstall) return true
  console.log(`skipping "${t}": it installs into your user account (pass --allow-install to run it)`)
  return false
})
if (targets.length === 0) throw new Error(`no smoke targets for ${process.platform}`)

// ------------------------------------------------------------------ processes

const live = new Set<ChildProcess>()
let exitSignal: NodeJS.Signals | null = null
let cleaning = false

function checkInterrupted(): void {
  if (exitSignal !== null && !cleaning) throw new Error(`Interrupted by ${exitSignal}`)
}

function killTree(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', timeout: 30_000 })
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL') // the child leads its own process group (detached)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err
    }
  }
}

/** Run a command to completion within `timeoutMs`; reject on a non-zero exit, kill its tree on timeout. */
function run(cmd: string, args: string[], opts: { timeoutMs?: number; env?: NodeJS.ProcessEnv; capture?: boolean; cwd?: string } = {}): Promise<string> {
  const timeoutMs = opts.timeoutMs ?? STEP_TIMEOUT_MS
  return new Promise((resolveRun, rejectRun) => {
    checkInterrupted()
    const child = spawn(cmd, args, {
      env: opts.env ?? process.env,
      cwd: opts.cwd,
      stdio: opts.capture === false ? 'inherit' : ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    })
    live.add(child)
    let out = ''
    child.stdout?.on('data', (d: Buffer) => (out += d.toString()))
    child.stderr?.on('data', (d: Buffer) => (out += d.toString()))
    const timer = setTimeout(() => {
      killTree(child)
      rejectRun(new Error(`${cmd} ${args.join(' ')}: no exit after ${timeoutMs} ms (killed)\n${out}`))
    }, timeoutMs)
    child.on('error', (err) => {
      clearTimeout(timer)
      live.delete(child)
      rejectRun(new Error(`${cmd}: ${err.message}`))
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      live.delete(child)
      if (code === 0) resolveRun(out)
      else rejectRun(new Error(`${cmd} ${args.join(' ')} exited with ${code ?? signal}\n${out}`))
    })
  })
}

/** Processes (other than this one) whose command line contains `needle`. */
function processesMatching(needle: string): Array<{ pid: number; command: string }> {
  if (process.platform === 'win32') {
    const ps = spawnSync(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId)`t$($_.ExecutablePath) $($_.CommandLine)" }'],
      { encoding: 'utf8', timeout: 60_000, windowsHide: true },
    )
    if (ps.status !== 0) throw new Error(`could not list processes: ${ps.stderr}`)
    return ps.stdout
      .split(/\r?\n/)
      .map((l) => ({ pid: Number(l.split('\t')[0]), command: l.slice(l.indexOf('\t') + 1) }))
      .filter((p) => p.pid !== process.pid && p.command.toLowerCase().includes(needle.toLowerCase()))
  }
  const ps = spawnSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8', timeout: 30_000 })
  if (ps.status !== 0) throw new Error(`could not list processes: ${ps.stderr}`)
  return ps.stdout
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '')
    .map((l) => ({ pid: Number(l.split(/\s+/)[0]), command: l.slice(l.search(/\s/) + 1) }))
    .filter((p) => p.pid !== process.pid && p.command.includes(needle))
}

function killPids(pids: number[]): void {
  for (const pid of pids) {
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', timeout: 30_000 })
    else {
      try {
        process.kill(pid, 'SIGKILL')
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err
      }
    }
  }
}

/** Fails if anything started from `needle` (a profile or install dir) is still running after `graceMs`. */
async function expectNothingRunning(needle: string, graceMs = 10_000): Promise<void> {
  const until = Date.now() + graceMs
  let left = processesMatching(needle)
  while (left.length > 0 && Date.now() < until) {
    await sleep(500)
    left = processesMatching(needle)
  }
  if (left.length > 0) {
    killPids(left.map((p) => p.pid))
    throw new Error(`still running after quit (now killed):\n${left.map((p) => `  ${p.pid} ${p.command}`).join('\n')}`)
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function waitFor(what: string, ok: () => boolean, timeoutMs: number): Promise<void> {
  const until = Date.now() + timeoutMs
  while (!ok()) {
    if (Date.now() > until) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`)
    await sleep(500)
  }
}

// ------------------------------------------------------------------ targets

interface Prepared {
  exe: string
  /** The file to read the Electron fuses from: the executable, or the .app bundle on macOS. */
  fuses: string
  env?: Record<string, string>
}
/** Undo steps (uninstall, unmount), registered as soon as there is something to undo; run on every path. */
type Cleanup = Array<() => Promise<void>>

function artifact(suffix: string): string {
  const files = existsSync(dist) ? readdirSync(dist).filter((f) => f.startsWith('CueControl-') && f.endsWith(suffix)) : []
  if (files.length !== 1) throw new Error(`expected exactly one CueControl-*${suffix} in ${dist}, found ${files.length ? files.join(', ') : 'none'}`)
  return join(dist, files[0] as string)
}

function check(ok: boolean, what: string): void {
  if (!ok) throw new Error(`check failed: ${what}`)
  console.log(`  ok: ${what}`)
}

async function prepare(target: Target, work: string, cleanup: Cleanup): Promise<Prepared> {
  switch (target) {
    case 'nsis': {
      const installer = artifact('-win-x64.exe')
      // Never over an existing install: the one-click installer would run the existing copy's
      // uninstaller (closing a running Cue Control) and our cleanup would then uninstall it.
      for (const hive of ['HKCU', 'HKLM']) {
        const found = spawnSync('reg', ['query', `${hive}\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall`, '/s', '/f', 'Cue Control', '/d'], { encoding: 'utf8', windowsHide: true })
        if (found.status === 0 && /DisplayName\s+REG_SZ\s+Cue Control/i.test(found.stdout)) {
          throw new Error(`Cue Control is already installed (${hive} uninstall entry); not running the installer test over it`)
        }
      }
      const localPrograms = join(process.env['LOCALAPPDATA'] ?? '', 'Programs', 'cue-control')
      if (process.env['LOCALAPPDATA'] && existsSync(localPrograms)) throw new Error(`Cue Control is already installed in ${localPrograms}; not running the installer test over it`)
      const dir = join(work, 'install')
      // NSIS wants /D= last and unquoted, so the path must not contain spaces.
      if (/\s/.test(dir)) throw new Error(`install dir must not contain spaces: ${dir}`)
      const exe = join(dir, 'Cue Control.exe')
      const uninstaller = join(dir, 'Uninstall Cue Control.exe')
      cleanup.push(async () => {
        if (!existsSync(uninstaller)) return
        await run(uninstaller, ['/S'], { timeoutMs: UNINSTALL_TIMEOUT_MS })
        // The uninstaller hands over to a copy of itself in %TEMP% and returns at once.
        await waitFor('the uninstaller to remove the app', () => !existsSync(exe), UNINSTALL_TIMEOUT_MS)
        // electron-builder's uninstaller removes the file type (ProgID) and its open command; like most
        // Windows uninstallers it leaves the bare .cueshow extension key behind.
        // The handed-over uninstaller deletes files before it unregisters the file type: wait for both.
        await waitFor('the uninstaller to remove the file type', () => spawnSync('reg', ['query', PROG_ID], { windowsHide: true }).status !== 0, UNINSTALL_TIMEOUT_MS)
        check(true, 'uninstall removed the "Cue Control show" file type')
        console.log('  ok: uninstalled')
      })
      await run(installer, ['/S', `/D=${dir}`])
      check(existsSync(exe), 'installed per-user without elevation')
      check(existsSync(uninstaller), 'uninstaller present')
      check(existsSync(join(dir, 'resources', 'examples', 'demo.cueshow')), 'demo show installed')
      const ext = spawnSync('reg', ['query', 'HKCU\\Software\\Classes\\.cueshow', '/ve'], { encoding: 'utf8', windowsHide: true })
      check(ext.status === 0 && ext.stdout.includes('Cue Control show'), '.cueshow registered for the current user')
      const command = spawnSync('reg', ['query', `${PROG_ID}\\shell\\open\\command`, '/ve'], { encoding: 'utf8', windowsHide: true })
      const opens = command.stdout.trim().split(/\r?\n/).pop()?.trim() ?? ''
      check(command.status === 0 && opens.toLowerCase().includes(exe.toLowerCase()) && opens.includes('"%1"'), `.cueshow opens with the installed app (${opens})`)
      // A silent one-click install does not start the app (electron-builder's installSection.nsh only
      // does with --force-run, which is not passed). Should that ever change, stop the copy at once.
      await sleep(3_000)
      const started = processesMatching(dir)
      if (started.length > 0) {
        console.log(`  note: the installer started the app (${started.length} process(es)); stopping it`)
        killPids(started.map((p) => p.pid))
      }
      return { exe, fuses: exe }
    }
    case 'zip': {
      const zip = artifact('-win-x64-portable.zip')
      const dir = join(work, 'portable')
      mkdirSync(dir)
      // Windows' own bsdtar (System32, Windows 10 1803+) reads zip; a GNU tar earlier on PATH would not.
      await run(join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'tar.exe'), ['-xf', zip, '-C', dir])
      const exe = join(dir, 'Cue Control.exe')
      check(existsSync(exe), 'portable zip contains Cue Control.exe')
      return { exe, fuses: exe }
    }
    case 'dmg': {
      const dmg = artifact(`-mac-${process.arch}.dmg`)
      const mnt = join(work, 'mnt')
      mkdirSync(mnt)
      cleanup.push(async () => {
        if (statSync(mnt).dev === statSync(work).dev) return
        await run('hdiutil', ['detach', mnt, '-force'])
      })
      await run('hdiutil', ['attach', '-nobrowse', '-readonly', '-noautoopen', '-mountpoint', mnt, dmg])
      const app = join(mnt, 'Cue Control.app')
      const exe = join(app, 'Contents', 'MacOS', 'Cue Control')
      check(existsSync(exe), 'dmg contains Cue Control.app')
      check(existsSync(join(mnt, 'Applications')), 'dmg has the Applications drop link')
      await run('codesign', ['--verify', '--deep', '--strict', app])
      console.log('  ok: code signature (ad-hoc) is valid')
      const plist = join(app, 'Contents', 'Info.plist')
      const ext = (await run('plutil', ['-extract', 'CFBundleDocumentTypes.0.CFBundleTypeExtensions.0', 'raw', '-o', '-', plist])).trim()
      check(ext === 'cueshow', `Info.plist declares the .cueshow document type (${ext})`)
      const info = JSON.parse(await run('plutil', ['-convert', 'json', '-o', '-', plist])) as Record<string, unknown>
      console.log(`  Info.plist usage strings: ${JSON.stringify(Object.fromEntries(Object.entries(info).filter(([k]) => k.endsWith('UsageDescription'))))}`)
      check(info['NSBluetoothAlwaysUsageDescription'] === 'Cue Control uses Bluetooth to control lights you have paired with it.', 'Info.plist explains the Bluetooth use')
      const recording = ['NSMicrophoneUsageDescription', 'NSCameraUsageDescription', 'NSAudioCaptureUsageDescription'].filter((k) => k in info)
      check(recording.length === 0, `Info.plist claims no microphone, camera or audio-capture use${recording.length ? ` (found ${recording.join(', ')})` : ''}`)
      const archs = (await run('lipo', ['-archs', exe])).trim()
      check(archs.split(/\s+/).includes(process.arch === 'arm64' ? 'arm64' : 'x86_64'), `executable architecture ${archs}`)
      check(existsSync(join(app, 'Contents', 'Resources', 'examples', 'demo.cueshow')), 'demo show in Contents/Resources')
      return { exe, fuses: app }
    }
    case 'appimage': {
      const image = artifact('-linux-x64.AppImage')
      chmodSync(image, 0o755)
      const tmp = join(work, 'appimage-tmp')
      mkdirSync(tmp)
      // The binary inside, for reading its fuses.
      await run(image, ['--appimage-extract'], { cwd: work })
      const inside = join(work, 'squashfs-root', 'cue-control')
      check(existsSync(inside), 'AppImage contains cue-control')
      // The AppImage runtime normally mounts itself with FUSE; extract-and-run needs no FUSE and is
      // cleaned up by the runtime on exit (and with `work` here in any case).
      return { exe: image, fuses: inside, env: { APPIMAGE_EXTRACT_AND_RUN: '1', TMPDIR: tmp } }
    }
    case 'deb': {
      const deb = artifact('-linux-x64.deb')
      const fields = await run('dpkg-deb', ['-f', deb, 'Package', 'Architecture', 'Depends'])
      console.log(fields.trim().replace(/^/gm, '  '))
      check(/Architecture: amd64/.test(fields), 'deb architecture amd64')
      const listing = await run('dpkg-deb', ['-c', deb])
      const entries = listing.split('\n').filter((l) => l.includes('./opt/') || l.includes('./usr/'))
      const badDirs = entries.filter((l) => l.startsWith('d') && !l.startsWith('drwxr-xr-x'))
      check(badDirs.length === 0, `deb directories are world-readable (0755)${badDirs.length ? `: ${badDirs.slice(0, 3).join(' | ')}` : ''}`)
      const exeLine = entries.find((l) => l.endsWith('./opt/Cue Control/cue-control'))
      check(exeLine?.startsWith('-rwxr-xr-x') === true, 'deb executable is 0755')
      const dir = join(work, 'deb')
      mkdirSync(dir)
      await run('dpkg-deb', ['-x', deb, dir])
      const desktop = readFileSync(join(dir, 'usr', 'share', 'applications', 'cue-control.desktop'), 'utf8')
      check(/^MimeType=application\/x-cue-control-show;/m.test(desktop), 'desktop entry declares the show MIME type')
      check(/^Exec=.*%U$/m.test(desktop), 'desktop entry passes opened files (%U)')
      const mime = readFileSync(join(dir, 'usr', 'share', 'mime', 'packages', 'cue-control.xml'), 'utf8')
      check(mime.includes('<glob pattern="*.cueshow"/>'), 'MIME package maps *.cueshow')
      const exe = join(dir, 'opt', 'Cue Control', 'cue-control')
      check(existsSync(join(dir, 'opt', 'Cue Control', 'resources', 'examples', 'demo.cueshow')), 'demo show in resources')
      return { exe, fuses: exe }
    }
  }
}

/** The Electron fuses as flipped at package time (electron-builder.yml electronFuses). */
async function checkFuses(binary: string): Promise<void> {
  const wire = (await getCurrentFuseWire(binary)) as unknown as Record<number, number>
  const state = (o: FuseV1Options) => (wire[o] === 49 ? 'on' : wire[o] === 48 ? 'off' : `state ${wire[o] ?? 'missing'}`)
  const all = Object.values(FuseV1Options).filter((v): v is FuseV1Options => typeof v === 'number')
  console.log(`  fuses: ${all.map((o) => `${FuseV1Options[o]}=${state(o)}`).join(', ')}`)
  const expected: Array<[FuseV1Options, 'on' | 'off']> = [
    [FuseV1Options.RunAsNode, 'off'],
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable, 'off'],
    [FuseV1Options.OnlyLoadAppFromAsar, 'on'],
    [FuseV1Options.EnableNodeCliInspectArguments, 'on'], // needed by Playwright to drive the app
  ]
  for (const [o, want] of expected) check(state(o) === want, `fuse ${FuseV1Options[o]} is ${want}`)
}

/** ELECTRON_RUN_AS_NODE=1 plus a script must not run the script: with RunAsNode off the app starts as itself. */
async function checkRunAsNodeRefused(prepared: Prepared, work: string): Promise<void> {
  checkInterrupted()
  const marker = join(work, 'ran-as-node.txt')
  const probe = join(work, 'probe.js')
  writeFileSync(probe, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran as node')\n`)
  const profile = join(work, 'probe-profile')
  const appArgs = [probe, `--user-data-dir=${profile}`, ...(process.platform === 'linux' ? ['--no-sandbox'] : [])]
  const [cmd, args] = process.platform === 'linux' ? ['xvfb-run', ['-a', prepared.exe, ...appArgs]] : [prepared.exe, appArgs]
  const child = spawn(cmd, args, {
    env: { ...process.env, ...prepared.env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: 'ignore',
    detached: process.platform !== 'win32',
    windowsHide: true,
  })
  live.add(child)
  try {
    // Node would write the marker and exit within a second or two; the app keeps running instead.
    const exited = await Promise.race([
      new Promise<boolean>((resolve, reject) => {
        child.once('exit', () => resolve(true))
        child.once('error', reject)
      }),
      sleep(10_000).then(() => false),
    ])
    checkInterrupted()
    check(!existsSync(marker), `ELECTRON_RUN_AS_NODE=1 does not run a script${exited ? '' : ' (the app started as itself)'}`)
  } finally {
    killTree(child)
    live.delete(child)
  }
  await expectNothingRunning(profile)
}

async function smoke(target: Target): Promise<void> {
  const work = mkdtempSync(join(process.env['RUNNER_TEMP'] ?? tmpdir(), `cue-smoke-${target}-`))
  const profile = join(work, 'profile')
  const cleanup: Cleanup = []
  let failure: Error | null = null
  try {
    console.log(`\n== ${target}`)
    const prepared = await prepare(target, work, cleanup)
    await checkFuses(prepared.fuses)
    await checkRunAsNodeRefused(prepared, work)
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...prepared.env,
      CUE_PACKAGED_EXE: prepared.exe,
      CUE_PACKAGED_LABEL: `${process.platform}-${process.arch}-${target}`,
      CUE_SMOKE_PROFILE: profile,
    }
    const args = [playwrightCli, 'test', 'tests/e2e/packaged.spec.ts']
    const useXvfb = process.platform === 'linux'
    await run(useXvfb ? 'xvfb-run' : process.execPath, useXvfb ? ['-a', process.execPath, ...args] : args, { env, timeoutMs: TEST_TIMEOUT_MS, capture: false })
    await expectNothingRunning(profile)
    console.log(`  ok: quit cleanly, nothing left running`)
  } catch (err) {
    failure = err instanceof Error ? err : new Error(String(err))
  }
  // Cleanup on every path; its own failures are reported, never hidden behind the test's.
  const errors: unknown[] = []
  cleaning = true
  for (const step of cleanup.reverse()) {
    try {
      await step()
    } catch (err) {
      errors.push(err)
    }
  }
  try {
    // Whatever still runs from this target's work dir (an installed copy, an extracted AppImage).
    const stray = processesMatching(work)
    if (stray.length > 0) killPids(stray.map((p) => p.pid))
    if (target === 'nsis' && errors.length > 0) console.error(`  kept the install at ${join(work, 'install')} so uninstall can be retried`)
    else rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 1_000 })
  } catch (err) {
    errors.push(err)
  }
  cleaning = false
  if (failure !== null && errors.length === 0) throw failure
  if (failure !== null || errors.length > 0) throw new AggregateError(failure !== null ? [failure, ...errors] : errors, `${target}: ${failure !== null ? 'smoke test and cleanup' : 'cleanup'} failed`)
}

const onSignal = (signal: NodeJS.Signals) => {
  exitSignal ??= signal
  if (!cleaning) for (const child of live) killTree(child)
}
process.on('SIGINT', onSignal)
process.on('SIGTERM', onSignal)

const results: Array<{ target: Target; ok: boolean; error?: string }> = []
for (const target of targets) {
  if (exitSignal !== null) break
  try {
    await smoke(target)
    results.push({ target, ok: true })
  } catch (err) {
    const message = err instanceof Error ? `${err.message}${err instanceof AggregateError ? `\n${err.errors.map(String).join('\n')}` : ''}` : String(err)
    console.error(`\n!! ${target} failed: ${message}`)
    results.push({ target, ok: false, error: message })
  }
}

console.log('\nPackaged smoke test summary')
for (const r of results) {
  const file = (() => {
    try {
      const suffix = { nsis: '-win-x64.exe', zip: '-win-x64-portable.zip', dmg: `-mac-${process.arch}.dmg`, appimage: '-linux-x64.AppImage', deb: '-linux-x64.deb' }[r.target]
      const f = artifact(suffix)
      return `${f.slice(dist.length + 1)} (${(statSync(f).size / 1024 / 1024).toFixed(1)} MB)`
    } catch {
      return '(no installer)'
    }
  })()
  console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.target.padEnd(8)} ${file}`)
}
process.exit(exitSignal === 'SIGINT' ? 130 : exitSignal === 'SIGTERM' ? 143 : results.every((r) => r.ok) ? 0 : 1)
