import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { createServer, type RequestListener, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import * as z from 'zod'
import type { Env } from '../src/agent.ts'
import {
  type Cli,
  type CliOptions,
  type Command,
  defineCli,
  defineCommand,
  defineGlobals,
  defineHandler,
  type Io,
  type OutputStream,
  type UpdateOptions,
} from '../src/index.ts'
import { Session } from '../src/session.ts'
import { defaultDir } from '../src/storage.ts'
import {
  assertContract,
  assertDefinitions,
  exec,
  invoke,
  schemas,
} from '../src/testing.ts'
import {
  buildExecSpawn,
  checkUpdateSuppression,
  cleanupStaleStandaloneBackup,
  cleanupStandaloneBackup,
  type DetectedInstall,
  detectInstallMethod,
  finishUpdateCheck,
  formatUpdateNotice,
  needsWindowsBatchShell,
  readUpdateCacheSync,
  replaceStandaloneBinary,
  resolveUpdateStatus,
  runUpdateWorker,
  shouldRefresh,
  spawnUpdateWorker,
  standaloneBackupPath,
  type UpdateRuntime,
  withUpdateLock,
  writeUpdateCacheAtomic,
} from '../src/update.run.ts'
import {
  compareSemver,
  INTERNAL_UPDATE_CHECK_ENV,
  isNewerVersion,
  isValidSemver,
  parseSemver,
  UPDATE_CACHE_FILE,
  UPDATE_LOCK_FILE,
  updateRuntimes,
} from '../src/update.ts'
import { cli as base } from './fixtures/cli.ts'

const UPDATE_BIN = fileURLToPath(
  new URL('./fixtures/update-bin.ts', import.meta.url)
)
const SKILLS_DIR = new URL('./fixtures/skills/', import.meta.url)

/** A stream that captures writes and exposes a configurable `isTTY` flag. */
class CaptureStream extends Writable implements OutputStream {
  text = ''
  isTTY: boolean

  constructor(isTTY: boolean) {
    super()
    this.isTTY = isTTY
  }

  override _write(
    chunk: Buffer | string,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void
  ): void {
    this.text += String(chunk)
    callback()
  }
}

/** Command that returns `await ctx.update()` as its result data. */
const doctor: Command<undefined, undefined> = defineCommand({
  name: 'doctor',
  description: 'Report install and update metadata',
  readOnly: true,
  handler: async () => ({
    default: defineHandler(doctor, async (ctx) =>
      ctx.ok({ ...(await ctx.update()) })
    ),
  }),
})

/** Creates a fixture CLI with `update` and optional `skills`. */
function makeCli(
  update: UpdateOptions | undefined,
  extra: Partial<CliOptions> = {}
): Cli {
  return defineCli({
    ...base.options,
    commands: [...base.options.commands, doctor],
    ...(update ? { update } : {}),
    ...extra,
  })
}

/** Runs `cli.execute` with explicit TTY flags, env, and optional runtime override. */
async function executeCli(
  cli: Cli,
  args: string[],
  options: {
    env?: Env
    stdoutTTY?: boolean
    stderrTTY?: boolean
    stdinTTY?: boolean
    updateCheck?: boolean
    runtime?: UpdateRuntime
  } = {}
) {
  const stdout = new CaptureStream(options.stdoutTTY ?? true)
  const stderr = new CaptureStream(options.stderrTTY ?? true)
  const stdin = Object.assign(Readable.from([]), {
    isTTY: options.stdinTTY ?? true,
  })
  const io: Io = { env: options.env ?? {}, stdin, stdout, stderr }
  if (options.runtime) {
    updateRuntimes.set(io, options.runtime)
  }
  const outcome = await cli.execute(args, io, {
    strict: true,
    updateCheck: options.updateCheck ?? true,
  })
  let json: Record<string, unknown> | undefined
  try {
    json = JSON.parse(stdout.text)
  } catch {
    json = undefined
  }
  return {
    exitCode: outcome.signal ? null : outcome.exitCode,
    signal: outcome.signal ?? null,
    stdout: stdout.text,
    stderr: stderr.text,
    json,
    outcome,
  }
}

/** Starts a local HTTP server and returns its base URL and close handle. */
async function startServer(
  handler: RequestListener
): Promise<{ url: string; server: Server; close: () => Promise<void> }> {
  const server = createServer(handler)
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('Unexpected server address')
  }
  return {
    url: `http://127.0.0.1:${address.port}`,
    server,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

/** Computes SHA-256 hex digest of a buffer or string. */
const sha256 = (data: Buffer | string) =>
  createHash('sha256').update(data).digest('hex')

/** Temporarily overrides `process.argv[1]` for the duration of `fn`. */
async function withArgv1<T>(
  argv1: string,
  fn: () => T | Promise<T>
): Promise<T> {
  const original = process.argv[1]
  process.argv[1] = argv1
  try {
    return await fn()
  } finally {
    process.argv[1] = original
  }
}

let root = ''
let home = ''
let project = ''
let env: Env = {}
const closers: (() => Promise<void>)[] = []
const originalCwd = process.cwd()
const originalHome = process.env.HOME

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'clipact-update-')))
  home = join(root, 'home')
  project = join(root, 'project')
  await mkdir(home, { recursive: true })
  await mkdir(project, { recursive: true })
  env = { HOME: home, XDG_DATA_HOME: join(home, 'data') }
  process.chdir(project)
  process.env.HOME = home
})

afterEach(async () => {
  process.chdir(originalCwd)
  process.env.HOME = originalHome
  while (closers.length > 0) {
    const close = closers.pop()
    if (close) {
      await close()
    }
  }
})

/** Returns the test CLI's data folder under the test home. */
function configDir(): string {
  return defaultDir('acme', env) as string
}

describe('semver helper', () => {
  test('parses and compares SemVer 2.0.0 versions including prereleases', () => {
    assert.deepEqual(parseSemver('v1.2.3-alpha.1+build.9'), {
      major: 1,
      minor: 2,
      patch: 3,
      prerelease: ['alpha', 1],
    })
    assert.equal(isValidSemver('1.2.3'), true)
    assert.equal(isValidSemver('v0.1.0-rc.1'), true)
    assert.equal(isValidSemver('not-a-version'), false)
    assert.equal(isValidSemver('1.2'), false)

    assert.equal(compareSemver('1.2.3', '1.2.3'), 0)
    assert.equal(compareSemver('1.2.3+a', '1.2.3+b'), 0)
    assert.equal(compareSemver('1.2.4', '1.2.3'), 1)
    assert.equal(compareSemver('1.2.3', '1.2.4'), -1)
    assert.equal(compareSemver('2.0.0', '1.9.9'), 1)
    assert.equal(compareSemver('1.0.0-alpha', '1.0.0-alpha.1'), -1)
    assert.equal(compareSemver('1.0.0-alpha.1', '1.0.0-alpha.beta'), -1)
    assert.equal(compareSemver('1.0.0-beta.2', '1.0.0-beta.11'), -1)
    assert.equal(compareSemver('1.0.0-rc.1', '1.0.0'), -1)
    assert.equal(compareSemver('bad', '1.0.0'), undefined)

    assert.equal(isNewerVersion('1.2.4', '1.2.3'), true)
    assert.equal(isNewerVersion('1.2.3', '1.2.3'), false)
    assert.equal(isNewerVersion('1.2.2', '1.2.3'), false)
    assert.equal(isNewerVersion('1.2.3-beta.1', '1.2.3'), false)
    assert.equal(isNewerVersion('invalid', '1.2.3'), false)
  })
})

describe('update configuration, help, and schema', () => {
  test('validates update options on defineCli', () => {
    assert.throws(
      () => makeCli({ intervalMs: 0 }),
      /update\.intervalMs must be a positive finite number/
    )
    assert.throws(
      () => makeCli({ intervalMs: -10 }),
      /update\.intervalMs must be a positive finite number/
    )
    assert.throws(
      () => makeCli({ command: '' }),
      /update\.command .* must be a single non-empty word/
    )
    assert.throws(
      () => makeCli({ command: 'self update' }),
      /update\.command .* must be a single non-empty word/
    )
    assert.throws(
      () => makeCli({ manifestUrl: 'not-a-url' }),
      /update\.manifestUrl .* must be a valid/
    )
    assert.throws(
      () => makeCli({ manifestUrl: 'file:///tmp/latest.json' }),
      /update\.manifestUrl .* must use https:/
    )
  })

  test('registers upgrade command in schema, help, and completions, and supports custom names', async () => {
    const cli = makeCli({
      npm: 'acme',
      homebrew: 'acme/tap/acme',
      manifestUrl: 'https://example.com/latest.json',
    })
    assertDefinitions(cli)

    const allSchemas = schemas(cli)
    assert.ok('upgrade' in allSchemas)
    const upgradeSchema = allSchemas.upgrade as Record<string, unknown>
    assert.equal(upgradeSchema.dryRun, true)
    assert.equal(upgradeSchema.idempotent, true)
    assert.deepEqual(upgradeSchema.positionals, ['target'])
    assert.ok(
      'upgrade_unsupported' in (upgradeSchema.errors as Record<string, unknown>)
    )
    assert.ok(
      'checksum_mismatch' in (upgradeSchema.errors as Record<string, unknown>)
    )
    assert.ok(
      'upgrade_failed' in (upgradeSchema.errors as Record<string, unknown>)
    )

    const help = await invoke(cli, ['--help'])
    assert.match(help.stdout, / {2}upgrade +Upgrade this CLI/)
    assert.match(
      help.stdout,
      / {2}ACME_NO_UPDATE_NOTIFIER +Disable update checks and notices/
    )
    assert.doesNotMatch(help.stdout, /CLIPACT_INTERNAL_UPDATE_CHECK/)

    const plainHelp = await invoke(makeCli(undefined), ['--help'])
    assert.doesNotMatch(plainHelp.stdout, /ACME_NO_UPDATE_NOTIFIER/)

    const custom = makeCli({ npm: 'acme', command: 'self-update' })
    assertDefinitions(custom)
    assert.ok('self-update' in schemas(custom))
    assert.ok(!('upgrade' in schemas(custom)))

    const disabled = makeCli({ npm: 'acme', command: false })
    assertDefinitions(disabled)
    assert.ok(!('upgrade' in schemas(disabled)))

    // App-defined `upgrade` replaces the built-in one.
    const ownUpgrade: Command<undefined, undefined> = defineCommand({
      name: 'upgrade',
      description: 'Custom upgrade',
      handler: () =>
        Promise.resolve({
          default: defineHandler(ownUpgrade, (c) => c.ok()),
        }),
    })
    const overridden = defineCli({
      ...base.options,
      commands: [...base.options.commands, ownUpgrade],
      update: { npm: 'acme' },
    })
    assert.equal(
      (schemas(overridden).upgrade as { description: string }).description,
      'Custom upgrade'
    )
  })

  test('defineCli rejects globals clashing with <PREFIX>_NO_UPDATE_NOTIFIER', () => {
    const clash = defineGlobals({
      input: z.object({ notifier: z.string().optional() }),
      env: { notifier: 'ACME_NO_UPDATE_NOTIFIER' },
    })
    assert.throws(
      () =>
        defineCli({
          name: 'acme',
          version: '1.0.0',
          globals: clash,
          commands: [],
        }),
      /Global variable ACME_NO_UPDATE_NOTIFIER clashes with a framework variable/
    )
  })
})

describe('install-method detection', () => {
  test('detects homebrew for compiled executables inside Homebrew prefixes', () => {
    assert.deepEqual(
      detectInstallMethod({
        execPath: '/opt/homebrew/bin/acme',
        argv1: '/$bunfs/root/acme',
        env: {},
        realpathSync: () => '/opt/homebrew/Cellar/acme/1.2.3/bin/acme',
      }),
      { installMethod: 'homebrew', isCompiled: true }
    )
    assert.deepEqual(
      detectInstallMethod({
        execPath: '/usr/local/bin/acme',
        argv1: undefined,
        env: {},
        realpathSync: () => '/usr/local/Cellar/acme/1.2.3/bin/acme',
      }),
      { installMethod: 'homebrew', isCompiled: true }
    )
    assert.deepEqual(
      detectInstallMethod({
        execPath: '/home/linuxbrew/.linuxbrew/bin/acme',
        argv1: undefined,
        env: {},
        realpathSync: (p) => p,
      }),
      { installMethod: 'homebrew', isCompiled: true }
    )
    assert.deepEqual(
      detectInstallMethod({
        execPath: '/custom/brew/bin/acme',
        argv1: undefined,
        env: { HOMEBREW_PREFIX: '/custom/brew' },
        realpathSync: (p) => p,
      }),
      { installMethod: 'homebrew', isCompiled: true }
    )
  })

  test('detects standalone for compiled executables outside Homebrew prefixes', () => {
    assert.deepEqual(
      detectInstallMethod({
        execPath: '/Users/alice/.local/bin/acme',
        argv1: '/$bunfs/root/acme',
        env: {},
        realpathSync: (p) => p,
      }),
      { installMethod: 'standalone', isCompiled: true }
    )
    assert.deepEqual(
      detectInstallMethod({
        execPath: 'C:\\Users\\alice\\bin\\acme.exe',
        argv1: 'B:\\~BUN\\root\\acme.exe',
        env: {},
        realpathSync: (p) => p,
      }),
      { installMethod: 'standalone', isCompiled: true }
    )
  })

  test('does not misclassify global npm under Homebrew Node as homebrew', () => {
    assert.deepEqual(
      detectInstallMethod({
        execPath: '/opt/homebrew/Cellar/node/24.0.0/bin/node',
        argv1: '/opt/homebrew/bin/acme',
        env: {},
        realpathSync: (p) =>
          p === '/opt/homebrew/bin/acme'
            ? '/opt/homebrew/lib/node_modules/acme/bin/acme.js'
            : p,
      }),
      { installMethod: 'npm', packageManager: 'npm', isCompiled: false }
    )
  })

  test('detects ephemeral runs (npx, pnpm dlx, yarn dlx, bunx)', () => {
    assert.deepEqual(
      detectInstallMethod({
        execPath: '/usr/local/bin/node',
        argv1: '/Users/alice/.npm/_npx/abc123/node_modules/.bin/acme',
        env: {},
        realpathSync: (p) => p,
      }),
      { installMethod: 'ephemeral', packageManager: 'npm', isCompiled: false }
    )
    assert.deepEqual(
      detectInstallMethod({
        execPath: '/usr/local/bin/node',
        argv1:
          '/Users/alice/Library/Caches/pnpm/dlx/xyz/node_modules/.bin/acme',
        env: {},
        realpathSync: (p) => p,
      }),
      { installMethod: 'ephemeral', packageManager: 'pnpm', isCompiled: false }
    )
    assert.deepEqual(
      detectInstallMethod({
        execPath: '/usr/local/bin/node',
        argv1: '/tmp/dlx-1234/node_modules/.bin/acme',
        env: { npm_config_user_agent: 'yarn/4.0.0' },
        realpathSync: (p) => p,
      }),
      { installMethod: 'ephemeral', packageManager: 'yarn', isCompiled: false }
    )
    assert.deepEqual(
      detectInstallMethod({
        execPath: '/usr/local/bin/bun',
        argv1: '/tmp/bunx-501-acme@latest/node_modules/.bin/acme',
        env: {},
        realpathSync: (p) => p,
      }),
      { installMethod: 'ephemeral', packageManager: 'bun', isCompiled: false }
    )
    assert.deepEqual(
      detectInstallMethod({
        execPath: '/usr/local/bin/node',
        argv1: '/some/path/acme.js',
        env: { npm_command: 'exec' },
        realpathSync: (p) => p,
      }),
      { installMethod: 'ephemeral', packageManager: 'npm', isCompiled: false }
    )
  })

  test('detects npm, pnpm, yarn, and bun global and local installs', () => {
    assert.deepEqual(
      detectInstallMethod({
        execPath: '/usr/local/bin/node',
        argv1:
          '/Users/alice/.local/share/pnpm/global/5/node_modules/acme/bin.js',
        env: {},
        realpathSync: (p) => p,
      }),
      { installMethod: 'npm', packageManager: 'pnpm', isCompiled: false }
    )
    assert.deepEqual(
      detectInstallMethod({
        execPath: '/usr/local/bin/node',
        argv1: '/Users/alice/.yarn/global/node_modules/acme/bin.js',
        env: {},
        realpathSync: (p) => p,
      }),
      { installMethod: 'npm', packageManager: 'yarn', isCompiled: false }
    )
    assert.deepEqual(
      detectInstallMethod({
        execPath: '/Users/alice/.bun/bin/bun',
        argv1: '/Users/alice/.bun/install/global/node_modules/acme/bin.js',
        env: {},
        realpathSync: (p) => p,
      }),
      { installMethod: 'npm', packageManager: 'bun', isCompiled: false }
    )
    assert.deepEqual(
      detectInstallMethod({
        execPath: '/usr/local/bin/node',
        argv1: join(project, 'node_modules/.bin/acme'),
        env: { npm_config_user_agent: 'pnpm/11.0.0' },
        cwd: project,
        realpathSync: (p) => p,
      }),
      {
        installMethod: 'npm',
        packageManager: 'pnpm',
        isLocal: true,
        isCompiled: false,
      }
    )
  })
})

describe('update cache, throttle, lockfile, and worker', () => {
  test('throttles refresh on lastAttemptedAt, not lastSuccessfulAt', () => {
    const now = Date.parse('2026-12-11T12:00:00.000Z')
    const interval = 24 * 60 * 60 * 1000
    assert.equal(shouldRefresh(undefined, interval, now), true)
    assert.equal(
      shouldRefresh(
        {
          lastAttemptedAt: '2026-12-11T10:00:00.000Z',
          lastSuccessfulAt: '2026-12-01T00:00:00.000Z',
          latestVersion: '1.2.3',
        },
        interval,
        now
      ),
      false
    )
    assert.equal(
      shouldRefresh(
        { lastAttemptedAt: '2026-12-10T11:59:59.000Z' },
        interval,
        now
      ),
      true
    )
  })

  test('writes cache atomically with mode 0600 and ignores corrupt cache on read', async () => {
    const dir = configDir()
    assert.equal(readUpdateCacheSync(dir), undefined)

    await writeUpdateCacheAtomic(dir, {
      latestVersion: '2.0.0',
      lastAttemptedAt: '2026-12-11T00:00:00.000Z',
      lastSuccessfulAt: '2026-12-11T00:00:01.000Z',
    })
    const files = await readdir(dir)
    assert.deepEqual(files, [UPDATE_CACHE_FILE])
    const info = await stat(join(dir, UPDATE_CACHE_FILE))
    assert.equal(info.mode & 0o777, 0o600)
    assert.deepEqual(readUpdateCacheSync(dir), {
      latestVersion: '2.0.0',
      lastAttemptedAt: '2026-12-11T00:00:00.000Z',
      lastSuccessfulAt: '2026-12-11T00:00:01.000Z',
    })

    await writeFile(join(dir, UPDATE_CACHE_FILE), '{corrupt')
    assert.equal(readUpdateCacheSync(dir), undefined)
  })

  test('lockfile prevents concurrent writes and recovers stale locks', async () => {
    const dir = configDir()
    await mkdir(dir, { recursive: true })
    const lockPath = join(dir, UPDATE_LOCK_FILE)
    await writeFile(lockPath, '99999\n')

    let ran = false
    const skipped = await withUpdateLock(
      dir,
      () => {
        ran = true
        return Promise.resolve()
      },
      { staleMs: 60_000 }
    )
    assert.equal(skipped, false)
    assert.equal(ran, false)

    // Backdate lockfile so it is treated as stale.
    const old = new Date(Date.now() - 120_000)
    await utimes(lockPath, old, old)
    const recovered = await withUpdateLock(
      dir,
      () => {
        ran = true
        return Promise.resolve()
      },
      { staleMs: 60_000 }
    )
    assert.equal(recovered, true)
    assert.equal(ran, true)
    assert.equal((await readdir(dir)).includes(UPDATE_LOCK_FILE), false)
  })

  test('worker records lastAttemptedAt even when offline and updates latestVersion on success', async () => {
    const cli = makeCli({ manifestUrl: 'https://example.invalid/latest.json' })
    const t0 = Date.parse('2026-12-11T08:00:00.000Z')
    await runUpdateWorker(cli.options, 'ACME', env, {
      now: () => t0,
      fetch: () => Promise.reject(new Error('network down')),
    })
    const offlineCache = readUpdateCacheSync(configDir())
    assert.deepEqual(offlineCache, {
      lastAttemptedAt: new Date(t0).toISOString(),
    })

    // Within 24h, worker does not fetch again.
    let fetchCalls = 0
    await runUpdateWorker(cli.options, 'ACME', env, {
      now: () => t0 + 60_000,
      fetch: () => {
        fetchCalls++
        return Promise.resolve(
          new Response(JSON.stringify({ version: '2.0.0' }))
        )
      },
    })
    assert.equal(fetchCalls, 0)

    // After 24h, worker fetches and writes latestVersion + lastSuccessfulAt.
    const t1 = t0 + 25 * 60 * 60 * 1000
    await runUpdateWorker(cli.options, 'ACME', env, {
      now: () => t1,
      fetch: () => {
        fetchCalls++
        return Promise.resolve(
          new Response(JSON.stringify({ version: 'v2.1.0' }), {
            headers: { 'content-type': 'application/json' },
          })
        )
      },
    })
    assert.equal(fetchCalls, 1)
    assert.deepEqual(readUpdateCacheSync(configDir()), {
      latestVersion: '2.1.0',
      lastAttemptedAt: new Date(t1).toISOString(),
      lastSuccessfulAt: new Date(t1).toISOString(),
    })
  })

  test('CLIPACT_INTERNAL_UPDATE_CHECK=1 runs self-worker before parsing in a real process', async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ version: '3.0.0' }))
    })
    closers.push(server.close)

    // Pass bogus args to prove the worker short-circuits before command routing.
    const result = await exec(UPDATE_BIN, ['--not-a-real-flag'], {
      env: {
        ...env,
        [INTERNAL_UPDATE_CHECK_ENV]: '1',
        ACME_TEST_MANIFEST_URL: `${server.url}/latest.json`,
      },
    })
    assert.equal(result.exitCode, 0)
    assert.equal(result.stdout, '')
    assert.equal(result.stderr, '')
    const cache = readUpdateCacheSync(configDir())
    assert.equal(cache?.latestVersion, '3.0.0')
    assert.ok(cache?.lastAttemptedAt)
    assert.ok(cache?.lastSuccessfulAt)
  })

  test('detached self-worker updates update-check.json asynchronously', async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ version: '3.1.0' }))
    })
    closers.push(server.close)

    spawnUpdateWorker(
      {
        ...env,
        PATH: process.env.PATH,
        ACME_TEST_MANIFEST_URL: `${server.url}/latest.json`,
      },
      { installMethod: 'npm', packageManager: 'npm', isCompiled: false },
      { execPath: process.execPath, argv1: UPDATE_BIN }
    )

    const deadline = Date.now() + 5_000
    let cache = readUpdateCacheSync(configDir())
    while (!cache?.latestVersion && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25))
      cache = readUpdateCacheSync(configDir())
    }
    assert.equal(cache?.latestVersion, '3.1.0')
  })

  test('spawnUpdateWorker honors explicit argv1: undefined without falling back to process.argv[1]', () => {
    let envRead = false
    const probeEnv: Env = {
      get PROBE() {
        envRead = true
        return '1'
      },
    }
    spawnUpdateWorker(
      probeEnv,
      { installMethod: 'npm', packageManager: 'npm', isCompiled: false },
      { execPath: process.execPath, argv1: undefined }
    )
    assert.equal(envRead, false)
  })
})

describe('update notices, suppression rules, ctx.update(), and clipact/testing isolation', () => {
  test('formats tailored 1-line notices for each install method', () => {
    const opts = {
      name: 'acme',
      version: '1.2.3',
      commands: [],
    }
    const update: UpdateOptions = {
      npm: '@acme/cli',
      homebrew: 'acme/tap/acme',
      manifestUrl: 'https://example.com/latest.json',
    }
    assert.equal(
      formatUpdateNotice(
        opts,
        update,
        { installMethod: 'homebrew', isCompiled: true },
        '1.3.0'
      ),
      'acme: update available (1.2.3 -> 1.3.0); run "brew upgrade acme/tap/acme" to update.'
    )
    assert.equal(
      formatUpdateNotice(
        opts,
        update,
        { installMethod: 'standalone', isCompiled: true },
        '1.3.0'
      ),
      'acme: update available (1.2.3 -> 1.3.0); run "acme upgrade" to update.'
    )
    assert.equal(
      formatUpdateNotice(
        opts,
        update,
        { installMethod: 'npm', packageManager: 'pnpm', isCompiled: false },
        '1.3.0'
      ),
      'acme: update available (1.2.3 -> 1.3.0); run "pnpm add --global @acme/cli@latest" to update.'
    )
    assert.equal(
      formatUpdateNotice(
        opts,
        update,
        {
          installMethod: 'ephemeral',
          packageManager: 'npm',
          isCompiled: false,
        },
        '1.3.0'
      ),
      'acme: update available (1.2.3 -> 1.3.0); run "npx @acme/cli@latest" for the latest version.'
    )
  })

  test('prints notice on stderr and spawns worker only in eligible interactive human mode', async () => {
    const cli = makeCli({
      npm: 'acme',
      homebrew: 'acme/tap/acme',
      manifestUrl: 'https://example.com/latest.json',
      intervalMs: 60_000,
    })
    const staleAt = '2026-01-01T00:00:00.000Z'
    await writeUpdateCacheAtomic(configDir(), {
      latestVersion: '2.0.0',
      lastAttemptedAt: staleAt,
      lastSuccessfulAt: staleAt,
    })

    let spawned = 0
    const runtime: UpdateRuntime = {
      execPath: '/Users/alice/.local/bin/acme',
      argv1: '/$bunfs/root/acme',
      realpathSync: (p) => p,
      spawnWorker: () => {
        spawned++
      },
    }

    const human = await executeCli(cli, ['artifacts', 'ls'], {
      env,
      stdoutTTY: true,
      stderrTTY: true,
      runtime,
    })
    assert.equal(human.exitCode, 0)
    assert.doesNotMatch(human.stdout, /update available/)
    assert.match(
      human.stderr,
      /acme: update available \(1\.2\.3 -> 2\.0\.0\); run "acme upgrade" to update\./
    )
    assert.equal(spawned, 1)

    // Full suppression matrix: neither notice nor worker spawn occurs.
    const suppressedCases: {
      name: string
      args: string[]
      env?: Env
      stdoutTTY?: boolean
      stderrTTY?: boolean
      updateCheck?: boolean
    }[] = [
      { name: '--json', args: ['artifacts', 'ls', '--json'] },
      { name: '--format json', args: ['artifacts', 'ls', '--format', 'json'] },
      {
        name: 'ACME_OUTPUT=json',
        args: ['artifacts', 'ls'],
        env: { ...env, ACME_OUTPUT: 'json' },
      },
      {
        name: 'detected agent with --format human',
        args: ['artifacts', 'ls', '--format', 'human'],
        env: { ...env, CLAUDECODE: '1' },
      },
      {
        name: 'non-TTY stderr',
        args: ['artifacts', 'ls', '--format', 'human'],
        stdoutTTY: true,
        stderrTTY: false,
      },
      {
        name: 'CI=1',
        args: ['artifacts', 'ls'],
        env: { ...env, CI: '1' },
      },
      {
        name: 'NO_UPDATE_NOTIFIER=1',
        args: ['artifacts', 'ls'],
        env: { ...env, NO_UPDATE_NOTIFIER: '1' },
      },
      {
        name: 'ACME_NO_UPDATE_NOTIFIER=1',
        args: ['artifacts', 'ls'],
        env: { ...env, ACME_NO_UPDATE_NOTIFIER: '1' },
      },
      {
        name: 'updateCheck=false',
        args: ['artifacts', 'ls'],
        updateCheck: false,
      },
      { name: 'schema', args: ['schema', '--list'] },
      { name: 'completion', args: ['completion', 'zsh'] },
      { name: 'upgrade', args: ['upgrade', '--dry-run'] },
    ]

    for (const testCase of suppressedCases) {
      spawned = 0
      const res = await executeCli(cli, testCase.args, {
        env: testCase.env ?? env,
        stdoutTTY: testCase.stdoutTTY ?? true,
        stderrTTY: testCase.stderrTTY ?? true,
        updateCheck: testCase.updateCheck ?? true,
        runtime: {
          ...runtime,
          fetch: () =>
            Promise.resolve(
              new Response(
                JSON.stringify({
                  version: '2.0.0',
                  platforms: {
                    [`${process.platform}-${process.arch}`]: {
                      url: 'https://example.com/acme',
                      sha256: '0'.repeat(64),
                    },
                  },
                })
              )
            ),
        },
      })
      assert.doesNotMatch(
        res.stderr,
        /update available/,
        `expected no notice for ${testCase.name}, got: ${res.stderr}`
      )
      assert.equal(spawned, 0, `expected no worker spawn for ${testCase.name}`)
    }

    // Also verify checkUpdateSuppression directly for disabledBy metadata.
    assert.deepEqual(
      checkUpdateSuppression({
        env: { ACME_NO_UPDATE_NOTIFIER: '1' },
        envPrefix: 'ACME',
        mode: { format: 'human', agent: false, interactive: true },
        stderrIsTTY: true,
        updateCheckEnabled: true,
        excludedCommand: false,
      }),
      { suppressed: true, disabledBy: 'ACME_NO_UPDATE_NOTIFIER' }
    )
  })

  test('clipact/testing invoke() and exec() isolate tests from update checks and notices', async () => {
    const cli = makeCli({
      npm: 'acme',
      manifestUrl: 'https://example.com/latest.json',
    })
    await writeUpdateCacheAtomic(configDir(), {
      latestVersion: '9.9.9',
      lastAttemptedAt: '2026-01-01T00:00:00.000Z',
    })

    // Even with tty: true, invoke() suppresses notices and background checks.
    const invoked = await invoke(cli, ['artifacts', 'ls'], {
      env,
      tty: true,
    })
    assert.equal(invoked.exitCode, 0)
    assert.doesNotMatch(invoked.stderr, /update available/)

    // exec() sets NO_UPDATE_NOTIFIER=1 in its default environment.
    const probeBin = join(root, 'probe-env.mjs')
    await writeFile(
      probeBin,
      `process.stdout.write(JSON.stringify({ data: { noUpdateNotifier: process.env.NO_UPDATE_NOTIFIER } }) + '\\n')\n`
    )
    const ran = await exec(probeBin, [])
    assert.deepEqual(assertContract(ran).data, { noUpdateNotifier: '1' })
  })

  test('ctx.update() exposes installMethod, version, and cached latestVersion even in machine mode', async () => {
    const cli = makeCli({
      npm: 'acme',
      homebrew: 'acme/tap/acme',
      manifestUrl: 'https://example.com/latest.json',
    })
    await writeUpdateCacheAtomic(configDir(), {
      latestVersion: '1.5.0',
      lastAttemptedAt: '2026-12-11T01:00:00.000Z',
      lastSuccessfulAt: '2026-12-11T01:00:01.000Z',
    })

    const res = await executeCli(cli, ['doctor', '--json'], {
      env,
      stdoutTTY: false,
      stderrTTY: false,
      runtime: {
        execPath: '/opt/homebrew/bin/acme',
        argv1: '/$bunfs/root/acme',
        realpathSync: () => '/opt/homebrew/Cellar/acme/1.2.3/bin/acme',
      },
    })
    const contract = assertContract(res)
    assert.deepEqual(contract.data, {
      version: '1.2.3',
      installMethod: 'homebrew',
      updateAvailable: true,
      latestVersion: '1.5.0',
      lastAttemptedAt: '2026-12-11T01:00:00.000Z',
      lastSuccessfulAt: '2026-12-11T01:00:01.000Z',
      notifierDisabled: true,
    })

    // Also works without `update` configured on defineCli.
    const plain = makeCli(undefined)
    const plainRes = await invoke(plain, ['doctor', '--json'], { env })
    const plainData = assertContract(plainRes).data as Record<string, unknown>
    assert.equal(plainData.version, '1.2.3')
    assert.equal(plainData.installMethod, 'npm')
    assert.equal(plainData.notifierDisabled, true)
  })

  test('resolveUpdateStatus, ctx.update(), and finishUpdateCheck honor process.argv[1] when runtime is omitted', async () => {
    const cli = makeCli({
      npm: 'acme',
      homebrew: 'acme/tap/acme',
      manifestUrl: 'https://example.com/latest.json',
      intervalMs: 24 * 60 * 60 * 1000,
    })
    const freshAt = new Date().toISOString()
    await writeUpdateCacheAtomic(configDir(), {
      latestVersion: '2.0.0',
      lastAttemptedAt: freshAt,
      lastSuccessfulAt: freshAt,
    })

    const cases = [
      {
        name: 'pnpm dlx ephemeral',
        argv1:
          '/Users/alice/Library/Caches/pnpm/dlx/xyz/node_modules/.bin/acme',
        installMethod: 'ephemeral',
        packageManager: 'pnpm',
        noticeCommand: 'run "pnpm dlx acme@latest" for the latest version.',
      },
      {
        name: 'npx ephemeral',
        argv1: '/Users/alice/.npm/_npx/abc123/node_modules/.bin/acme',
        installMethod: 'ephemeral',
        packageManager: 'npm',
        noticeCommand: 'run "npx acme@latest" for the latest version.',
      },
      {
        name: 'local node_modules',
        argv1: join(project, 'node_modules/.bin/acme'),
        installMethod: 'npm',
        packageManager: 'npm',
        noticeCommand: 'run "npm install acme@latest" to update.',
      },
      {
        name: 'global pnpm without user agent',
        argv1:
          '/Users/alice/.local/share/pnpm/global/5/node_modules/acme/bin.js',
        installMethod: 'npm',
        packageManager: 'pnpm',
        noticeCommand: 'run "pnpm add --global acme@latest" to update.',
      },
      {
        name: 'global yarn without user agent',
        argv1: '/Users/alice/.yarn/global/node_modules/acme/bin.js',
        installMethod: 'npm',
        packageManager: 'yarn',
        noticeCommand: 'run "yarn global add acme@latest" to update.',
      },
    ] as const

    for (const testCase of cases) {
      await withArgv1(testCase.argv1, async () => {
        // Direct resolveUpdateStatus with runtime omitted.
        const status = resolveUpdateStatus({
          cli: cli.options,
          envPrefix: 'ACME',
          env,
          mode: { format: 'json', agent: false, interactive: false },
          stderrIsTTY: false,
          dir: configDir(),
        })
        assert.equal(
          status.installMethod,
          testCase.installMethod,
          testCase.name
        )
        assert.equal(
          status.packageManager,
          testCase.packageManager,
          testCase.name
        )

        // End-to-end ctx.update() with runtime omitted.
        const doctorRes = await executeCli(cli, ['doctor', '--json'], {
          env,
          stdoutTTY: false,
          stderrTTY: false,
        })
        const doctorData = assertContract(doctorRes).data as Record<
          string,
          unknown
        >
        assert.equal(
          doctorData.installMethod,
          testCase.installMethod,
          testCase.name
        )
        assert.equal(
          doctorData.packageManager,
          testCase.packageManager,
          testCase.name
        )

        // End-to-end finishUpdateCheck stderr notice with runtime omitted.
        const noticeRes = await executeCli(cli, ['artifacts', 'ls'], {
          env,
          stdoutTTY: true,
          stderrTTY: true,
        })
        assert.equal(noticeRes.exitCode, 0, testCase.name)
        assert.ok(
          noticeRes.stderr.includes(testCase.noticeCommand),
          `${testCase.name}: expected stderr to include ${testCase.noticeCommand}, got: ${noticeRes.stderr}`
        )

        // Direct finishUpdateCheck with a partial runtime (no argv1 key).
        const stderr = new CaptureStream(true)
        const io: Io = {
          env,
          stdin: Object.assign(Readable.from([]), { isTTY: true }),
          stdout: new CaptureStream(true),
          stderr,
        }
        const mode = {
          format: 'human',
          agent: false,
          interactive: true,
        } as const
        const session = new Session(cli.options, io, mode, false)
        let spawnedInstall: DetectedInstall | undefined
        await finishUpdateCheck({
          cli: cli.options,
          envPrefix: 'ACME',
          env,
          mode,
          stderrIsTTY: true,
          dir: configDir(),
          session,
          updateCheckEnabled: true,
          excludedCommand: false,
          cache: {
            latestVersion: '2.0.0',
            lastAttemptedAt: '2026-01-01T00:00:00.000Z',
          },
          cacheLoaded: true,
          runtime: {
            spawnWorker: (_workerEnv, install) => {
              spawnedInstall = install
            },
          },
        })
        assert.ok(
          stderr.text.includes(testCase.noticeCommand),
          `${testCase.name}: expected finishUpdateCheck stderr to include ${testCase.noticeCommand}, got: ${stderr.text}`
        )
        assert.equal(
          spawnedInstall?.installMethod,
          testCase.installMethod,
          testCase.name
        )
        assert.equal(
          spawnedInstall?.packageManager,
          testCase.packageManager,
          testCase.name
        )
      })
    }
  })

  test('resolveUpdateStatus, finishUpdateCheck, and upgrade honor explicit argv1: undefined over process.argv[1]', async () => {
    const cli = makeCli({
      npm: 'acme',
      homebrew: 'acme/tap/acme',
      manifestUrl: 'https://example.com/latest.json',
      intervalMs: 60_000,
    })
    await writeUpdateCacheAtomic(configDir(), {
      latestVersion: '2.0.0',
      lastAttemptedAt: '2026-01-01T00:00:00.000Z',
      lastSuccessfulAt: '2026-01-01T00:00:00.000Z',
    })

    // Even when process.argv[1] looks like a pnpm dlx run, an explicit
    // `argv1: undefined` on runtime must keep compiled detection intact.
    await withArgv1(
      '/Users/alice/Library/Caches/pnpm/dlx/xyz/node_modules/.bin/acme',
      async () => {
        const status = resolveUpdateStatus({
          cli: cli.options,
          envPrefix: 'ACME',
          env,
          mode: { format: 'json', agent: false, interactive: false },
          stderrIsTTY: false,
          dir: configDir(),
          runtime: {
            execPath: '/usr/local/bin/acme',
            argv1: undefined,
            realpathSync: () => '/usr/local/Cellar/acme/1.2.3/bin/acme',
          },
        })
        assert.equal(status.installMethod, 'homebrew')
        assert.equal(status.packageManager, undefined)

        let spawnedInstall: DetectedInstall | undefined
        const noticeRes = await executeCli(cli, ['artifacts', 'ls'], {
          env,
          stdoutTTY: true,
          stderrTTY: true,
          runtime: {
            execPath: '/Users/alice/.local/bin/acme',
            argv1: undefined,
            realpathSync: (p) => p,
            spawnWorker: (_workerEnv, install) => {
              spawnedInstall = install
            },
          },
        })
        assert.match(
          noticeRes.stderr,
          /acme: update available \(1\.2\.3 -> 2\.0\.0\); run "acme upgrade" to update\./
        )
        assert.deepEqual(spawnedInstall, {
          installMethod: 'standalone',
          isCompiled: true,
        })

        const upgradeRes = await executeCli(
          cli,
          ['upgrade', '--dry-run', '--json'],
          {
            env,
            stdoutTTY: false,
            stderrTTY: false,
            runtime: {
              execPath: '/usr/local/bin/acme',
              argv1: undefined,
              realpathSync: () => '/usr/local/Cellar/acme/1.2.3/bin/acme',
              fetch: () =>
                Promise.resolve(
                  new Response(JSON.stringify({ version: '2.0.0' }))
                ),
            },
          }
        )
        assert.equal(upgradeRes.exitCode, 0)
        assert.equal(
          (assertContract(upgradeRes).data as { installMethod: string })
            .installMethod,
          'homebrew'
        )
      }
    )
  })
})

describe('upgrade command across install methods', () => {
  test('homebrew never mutates Cellar, returns manual command with by:user next step, and supports --dry-run', async () => {
    const cli = makeCli({
      homebrew: 'acme/tap/acme',
      manifestUrl: 'https://example.com/latest.json',
    })
    let execCalled = false
    const runtime: UpdateRuntime = {
      execPath: '/opt/homebrew/bin/acme',
      argv1: '/$bunfs/root/acme',
      realpathSync: () => '/opt/homebrew/Cellar/acme/1.2.3/bin/acme',
      fetch: () =>
        Promise.resolve(new Response(JSON.stringify({ version: '1.4.0' }))),
      execCommand: () => {
        execCalled = true
        return Promise.resolve({ exitCode: 0, stdout: '', stderr: '' })
      },
    }

    const dry = await executeCli(cli, ['upgrade', '--dry-run', '--json'], {
      env,
      stdoutTTY: false,
      stderrTTY: false,
      runtime,
    })
    assert.deepEqual(assertContract(dry), {
      data: {
        status: 'dry_run',
        installMethod: 'homebrew',
        currentVersion: '1.2.3',
        targetVersion: '1.4.0',
        command: 'brew upgrade acme/tap/acme',
      },
      next: [
        {
          by: 'user',
          command: 'brew upgrade acme/tap/acme',
          description: 'Upgrade using Homebrew',
        },
      ],
    })

    const real = await executeCli(cli, ['upgrade', '--json'], {
      env,
      stdoutTTY: false,
      stderrTTY: false,
      runtime,
    })
    assert.deepEqual(assertContract(real), {
      data: {
        status: 'manual',
        installMethod: 'homebrew',
        currentVersion: '1.2.3',
        targetVersion: '1.4.0',
        command: 'brew upgrade acme/tap/acme',
      },
      next: [
        {
          by: 'user',
          command: 'brew upgrade acme/tap/acme',
          description: 'Upgrade using Homebrew',
        },
      ],
    })

    const human = await executeCli(cli, ['upgrade', '--format', 'human'], {
      env,
      runtime,
    })
    assert.match(human.stdout, /brew upgrade acme\/tap\/acme/)
    assert.equal(execCalled, false)
  })

  test('ephemeral runs are refused with upgrade_unsupported and a by:user next step', async () => {
    const cli = makeCli({ npm: 'acme' })
    const res = await executeCli(cli, ['upgrade', '--dry-run', '--json'], {
      env,
      stdoutTTY: false,
      stderrTTY: false,
      runtime: {
        execPath: '/usr/local/bin/node',
        argv1: '/Users/alice/.npm/_npx/123/node_modules/.bin/acme',
        realpathSync: (p) => p,
      },
    })
    const contract = assertContract(res)
    assert.equal(res.exitCode, 1)
    assert.equal(
      (contract.error as { code: string }).code,
      'upgrade_unsupported'
    )
    assert.deepEqual(contract.next, [
      {
        by: 'user',
        command: 'npx acme@latest',
        description: 'Run the target version directly',
      },
    ])
  })

  test('npm supports --dry-run, delegates global upgrades to detected package manager, and keeps local installs manual', async () => {
    const cli = makeCli({
      npm: '@acme/cli',
      manifestUrl: 'https://example.com/latest.json',
    })
    const commandsRun: [string, string[]][] = []
    const globalRuntime: UpdateRuntime = {
      execPath: '/usr/local/bin/node',
      argv1:
        '/Users/alice/.local/share/pnpm/global/5/node_modules/@acme/cli/bin.js',
      realpathSync: (p) => p,
      fetch: () =>
        Promise.resolve(new Response(JSON.stringify({ version: '1.5.0' }))),
      execCommand: (cmd, args) => {
        commandsRun.push([cmd, args])
        return Promise.resolve({ exitCode: 0, stdout: '', stderr: '' })
      },
    }

    const dry = await executeCli(cli, ['upgrade', '--dry-run', '--json'], {
      env,
      stdoutTTY: false,
      stderrTTY: false,
      runtime: globalRuntime,
    })
    assert.deepEqual(assertContract(dry).data, {
      status: 'dry_run',
      installMethod: 'npm',
      packageManager: 'pnpm',
      currentVersion: '1.2.3',
      targetVersion: '1.5.0',
      command: 'pnpm add --global @acme/cli@1.5.0',
    })
    assert.equal(commandsRun.length, 0)

    const upgraded = await executeCli(cli, ['upgrade', '2.0.0', '--json'], {
      env,
      stdoutTTY: false,
      stderrTTY: false,
      runtime: globalRuntime,
    })
    assert.deepEqual(assertContract(upgraded).data, {
      status: 'upgraded',
      installMethod: 'npm',
      packageManager: 'pnpm',
      currentVersion: '1.2.3',
      targetVersion: '2.0.0',
      command: 'pnpm add --global @acme/cli@2.0.0',
    })
    assert.deepEqual(commandsRun, [
      ['pnpm', ['add', '--global', '@acme/cli@2.0.0']],
    ])

    // Local project install returns manual step without spawning PM.
    const localRuntime: UpdateRuntime = {
      ...globalRuntime,
      argv1: join(project, 'node_modules/.bin/acme'),
      cwd: project,
    }
    const localRes = await executeCli(cli, ['upgrade', '--json'], {
      env,
      stdoutTTY: false,
      stderrTTY: false,
      runtime: localRuntime,
    })
    const localContract = assertContract(localRes)
    assert.equal((localContract.data as { status: string }).status, 'manual')
    assert.equal(
      (localContract.data as { command: string }).command,
      'npm install @acme/cli@1.5.0'
    )
    assert.equal(commandsRun.length, 1)
  })

  test('standalone verifies SHA-256, atomically swaps binary, preserves mode, and rejects bad checksums', async () => {
    const binDir = join(root, 'bin')
    await mkdir(binDir, { recursive: true })
    const fakeBin = join(binDir, 'acme')
    await writeFile(fakeBin, '#!/bin/sh\necho v1\n', { mode: 0o755 })

    const newBinaryContent = Buffer.from('#!/bin/sh\necho v2\n')
    const validSha = sha256(newBinaryContent)
    const platformKey = `${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}`

    let serveBadHash = false
    const server = await startServer((req, res) => {
      if (req.url === '/latest.json') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            version: '2.0.0',
            platforms: {
              [platformKey]: {
                url: `${server.url}/acme-2.0.0`,
                sha256: serveBadHash ? 'f'.repeat(64) : validSha,
              },
            },
          })
        )
        return
      }
      if (req.url === '/acme-2.0.0') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' })
        res.end(newBinaryContent)
        return
      }
      res.writeHead(404)
      res.end()
    })
    closers.push(server.close)

    const cli = makeCli({ manifestUrl: `${server.url}/latest.json` })
    const runtime: UpdateRuntime = {
      execPath: fakeBin,
      argv1: '/$bunfs/root/acme',
    }

    // --dry-run does not replace the file.
    const dry = await executeCli(cli, ['upgrade', '--dry-run', '--json'], {
      env,
      stdoutTTY: false,
      stderrTTY: false,
      runtime,
    })
    assert.deepEqual(assertContract(dry).data, {
      status: 'dry_run',
      installMethod: 'standalone',
      currentVersion: '1.2.3',
      targetVersion: '2.0.0',
      path: fakeBin,
    })
    assert.equal(await readFile(fakeBin, 'utf8'), '#!/bin/sh\necho v1\n')

    // Checksum mismatch rejects without touching the binary or leaving tmp files.
    serveBadHash = true
    const mismatch = await executeCli(cli, ['upgrade', '--json'], {
      env,
      stdoutTTY: false,
      stderrTTY: false,
      runtime,
    })
    const mismatchJson = assertContract(mismatch)
    assert.equal(mismatch.exitCode, 1)
    assert.equal(
      (mismatchJson.error as { code: string }).code,
      'checksum_mismatch'
    )
    assert.equal(await readFile(fakeBin, 'utf8'), '#!/bin/sh\necho v1\n')
    assert.deepEqual(await readdir(binDir), ['acme'])

    // Valid checksum atomically swaps binary and preserves executable bit.
    serveBadHash = false
    const ok = await executeCli(cli, ['upgrade', '--json'], {
      env,
      stdoutTTY: false,
      stderrTTY: false,
      runtime,
    })
    assert.deepEqual(assertContract(ok).data, {
      status: 'upgraded',
      installMethod: 'standalone',
      currentVersion: '1.2.3',
      targetVersion: '2.0.0',
      path: fakeBin,
    })
    assert.equal(await readFile(fakeBin, 'utf8'), '#!/bin/sh\necho v2\n')
    if (process.platform !== 'win32') {
      assert.equal((await stat(fakeBin)).mode & 0o100, 0o100)
    }
    assert.deepEqual(await readdir(binDir), ['acme'])
    assert.equal(readUpdateCacheSync(configDir())?.latestVersion, '2.0.0')

    // Invalid target version fails with invalid_input.
    const badVer = await executeCli(cli, ['upgrade', 'nope', '--json'], {
      env,
      stdoutTTY: false,
      stderrTTY: false,
      runtime,
    })
    assert.equal(
      (assertContract(badVer).error as { code: string }).code,
      'invalid_input'
    )

    // Direct test of replaceStandaloneBinary rejecting invalid sha256 format.
    await assert.rejects(
      () =>
        replaceStandaloneBinary({
          asset: { url: `${server.url}/acme-2.0.0`, sha256: 'short' },
          targetPath: fakeBin,
        }),
      /Invalid SHA-256 checksum/
    )
  })

  test('windows standalone replaces binary via rename-aside, removes stale .old, and cleans up after swap', async () => {
    const binDir = join(root, 'win-bin')
    await mkdir(binDir, { recursive: true })
    const fakeBin = join(binDir, 'acme.exe')
    const backupBin = standaloneBackupPath(fakeBin)
    await writeFile(fakeBin, 'v1-exe')
    await writeFile(backupBin, 'stale-v0-exe')

    const v2Bytes = Buffer.from('v2-exe-binary')
    const validSha = sha256(v2Bytes)
    const ops: string[] = []

    const cli = makeCli({ manifestUrl: 'https://example.com/latest.json' })
    const makeWinFetch =
      (checksum = validSha): typeof globalThis.fetch =>
      (input) => {
        const url = String(input)
        if (url.endsWith('latest.json')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                version: '2.0.0',
                platforms: {
                  'windows-x64': {
                    url: 'https://example.com/acme-win.exe',
                    sha256: checksum,
                  },
                },
              })
            )
          )
        }
        return Promise.resolve(new Response(v2Bytes))
      }

    // Checksum mismatch on Windows leaves the existing binary and stale backup untouched.
    const mismatch = await executeCli(cli, ['upgrade', '--json'], {
      env,
      stdoutTTY: false,
      stderrTTY: false,
      runtime: {
        execPath: fakeBin,
        argv1: 'B:/~BUN/root/acme.exe',
        platform: 'win32',
        arch: 'x64',
        fetch: makeWinFetch('0'.repeat(64)),
      },
    })
    assert.equal(
      (assertContract(mismatch).error as { code: string }).code,
      'checksum_mismatch'
    )
    assert.equal(await readFile(fakeBin, 'utf8'), 'v1-exe')
    assert.equal(await readFile(backupBin, 'utf8'), 'stale-v0-exe')

    // Valid Windows upgrade writes temp, removes stale .old, renames target -> .old,
    // renames temp -> target, and best-effort removes .old.
    const res = await executeCli(cli, ['upgrade', '--json'], {
      env,
      stdoutTTY: false,
      stderrTTY: false,
      runtime: {
        execPath: fakeBin,
        argv1: 'B:/~BUN/root/acme.exe',
        platform: 'win32',
        arch: 'x64',
        fetch: makeWinFetch(),
        fs: {
          writeFile: async (path, data, options) => {
            ops.push(`write:${path.endsWith('.tmp') ? 'tmp' : path}`)
            await writeFile(path, data, options)
          },
          rename: async (oldPath, newPath) => {
            const label = (p: string) =>
              p === fakeBin
                ? 'target'
                : p === backupBin
                  ? 'backup'
                  : p.endsWith('.tmp')
                    ? 'tmp'
                    : p
            ops.push(`rename:${label(oldPath)}->${label(newPath)}`)
            await rename(oldPath, newPath)
          },
          rm: async (path, options) => {
            const label =
              path === backupBin
                ? 'backup'
                : path.endsWith('.tmp')
                  ? 'tmp'
                  : path
            ops.push(`rm:${label}`)
            await rm(path, options)
          },
        },
      },
    })
    assert.equal(res.exitCode, 0)
    assert.deepEqual(assertContract(res).data, {
      status: 'upgraded',
      installMethod: 'standalone',
      currentVersion: '1.2.3',
      targetVersion: '2.0.0',
      path: fakeBin,
    })
    assert.equal(await readFile(fakeBin, 'utf8'), 'v2-exe-binary')
    assert.deepEqual(await readdir(binDir), ['acme.exe'])
    assert.deepEqual(ops, [
      'write:tmp',
      'rm:backup',
      'rename:target->backup',
      'rename:tmp->target',
      'rm:backup',
    ])
    assert.equal(readUpdateCacheSync(configDir())?.latestVersion, '2.0.0')
  })

  test('windows standalone ignores EBUSY/EPERM/EACCES when post-swap .old is still locked', async () => {
    for (const code of ['EBUSY', 'EPERM', 'EACCES'] as const) {
      const binDir = join(root, `win-locked-${code}`)
      await mkdir(binDir, { recursive: true })
      const fakeBin = join(binDir, 'acme.exe')
      const backupBin = standaloneBackupPath(fakeBin)
      await writeFile(fakeBin, 'v1-exe')

      const v2Bytes = Buffer.from(`v2-exe-${code}`)
      const validSha = sha256(v2Bytes)
      let rmBackupAttempts = 0

      await replaceStandaloneBinary({
        asset: { url: 'https://example.com/acme.exe', sha256: validSha },
        targetPath: fakeBin,
        platform: 'win32',
        fetch: () => Promise.resolve(new Response(v2Bytes)),
        fs: {
          rm: async (path, options) => {
            if (path === backupBin) {
              rmBackupAttempts++
              if (rmBackupAttempts === 2) {
                const err = new Error(
                  `${code}: resource busy`
                ) as NodeJS.ErrnoException
                err.code = code
                throw err
              }
            }
            await rm(path, options)
          },
        },
      })

      assert.equal(await readFile(fakeBin, 'utf8'), `v2-exe-${code}`)
      assert.equal(await readFile(backupBin, 'utf8'), 'v1-exe')
      assert.deepEqual((await readdir(binDir)).sort(), [
        'acme.exe',
        'acme.exe.old',
      ])
    }
  })

  test('windows standalone rolls back to .old on move failure and reports double-failure clearly', async () => {
    const binDir = join(root, 'win-rollback')
    await mkdir(binDir, { recursive: true })
    const fakeBin = join(binDir, 'acme.exe')
    const backupBin = standaloneBackupPath(fakeBin)
    await writeFile(fakeBin, 'v1-exe')

    const v2Bytes = Buffer.from('v2-exe')
    const validSha = sha256(v2Bytes)

    // Fail moving tmp -> target after target -> backup succeeded: must roll back.
    await assert.rejects(
      () =>
        replaceStandaloneBinary({
          asset: { url: 'https://example.com/acme.exe', sha256: validSha },
          targetPath: fakeBin,
          platform: 'win32',
          fetch: () => Promise.resolve(new Response(v2Bytes)),
          fs: {
            rename: async (oldPath, newPath) => {
              if (oldPath.endsWith('.tmp') && newPath === fakeBin) {
                const err = new Error(
                  'EACCES: permission denied'
                ) as NodeJS.ErrnoException
                err.code = 'EACCES'
                throw err
              }
              await rename(oldPath, newPath)
            },
          },
        }),
      (error: unknown) =>
        error instanceof Error &&
        'code' in error &&
        (error as { code: string }).code === 'upgrade_failed' &&
        /Could not replace/.test(error.message) &&
        !/Rollback from/.test(error.message)
    )
    assert.equal(await readFile(fakeBin, 'utf8'), 'v1-exe')
    assert.deepEqual(await readdir(binDir), ['acme.exe'])

    // If rollback also fails, error mentions the backup path and tmp is still cleaned up.
    await assert.rejects(
      () =>
        replaceStandaloneBinary({
          asset: { url: 'https://example.com/acme.exe', sha256: validSha },
          targetPath: fakeBin,
          platform: 'win32',
          fetch: () => Promise.resolve(new Response(v2Bytes)),
          fs: {
            rename: async (oldPath, newPath) => {
              if (oldPath.endsWith('.tmp') && newPath === fakeBin) {
                throw new Error('move failed')
              }
              if (oldPath === backupBin && newPath === fakeBin) {
                throw new Error('rollback blocked')
              }
              await rename(oldPath, newPath)
            },
          },
        }),
      (error: unknown) =>
        error instanceof Error &&
        'code' in error &&
        (error as { code: string }).code === 'upgrade_failed' &&
        error.message.includes(`Rollback from ${backupBin} also failed`)
    )
    assert.equal(await readFile(backupBin, 'utf8'), 'v1-exe')
    assert.deepEqual(await readdir(binDir), ['acme.exe.old'])

    // Restore fakeBin and test that a locked stale .old (EBUSY/EPERM/EACCES)
    // falls back to a unique <exe>.<pid>.<hex>.old backup instead of aborting.
    await rename(backupBin, fakeBin)
    await writeFile(backupBin, 'locked-v0')
    let fallbackBackup: string | undefined
    await replaceStandaloneBinary({
      asset: { url: 'https://example.com/acme.exe', sha256: validSha },
      targetPath: fakeBin,
      platform: 'win32',
      fetch: () => Promise.resolve(new Response(v2Bytes)),
      fs: {
        rename: async (oldPath, newPath) => {
          if (oldPath === fakeBin) {
            fallbackBackup = newPath
          }
          await rename(oldPath, newPath)
        },
        rm: async (path, options) => {
          if (path === backupBin || path === fallbackBackup) {
            const err = new Error(
              'EPERM: backup locked'
            ) as NodeJS.ErrnoException
            err.code = 'EPERM'
            throw err
          }
          await rm(path, options)
        },
      },
    })
    assert.ok(fallbackBackup)
    assert.notEqual(fallbackBackup, backupBin)
    assert.match(fallbackBackup, /acme\.exe\.\d+\.[0-9a-f]{8}\.old$/)
    assert.equal(await readFile(fakeBin, 'utf8'), 'v2-exe')
    assert.equal(await readFile(backupBin, 'utf8'), 'locked-v0')
    assert.equal(await readFile(fallbackBackup, 'utf8'), 'v1-exe')

    // Subsequent cleanup removes both .old and the unique fallback backup,
    // while leaving unrelated .old files untouched.
    const unrelatedOld = join(binDir, 'other.exe.old')
    await writeFile(unrelatedOld, 'unrelated')
    assert.equal(await cleanupStandaloneBackup(fakeBin), true)
    assert.deepEqual((await readdir(binDir)).sort(), [
      'acme.exe',
      'other.exe.old',
    ])

    // Non-lock error (such as EIO) removing stale .old still aborts cleanly
    // before touching targetPath and cleans up the temp file.
    await writeFile(fakeBin, 'v1-exe')
    await writeFile(backupBin, 'stale-v0')
    await rm(unrelatedOld, { force: true })
    await assert.rejects(
      () =>
        replaceStandaloneBinary({
          asset: { url: 'https://example.com/acme.exe', sha256: validSha },
          targetPath: fakeBin,
          platform: 'win32',
          fetch: () => Promise.resolve(new Response(v2Bytes)),
          fs: {
            rm: async (path, options) => {
              if (path === backupBin) {
                const err = new Error(
                  'EIO: disk error'
                ) as NodeJS.ErrnoException
                err.code = 'EIO'
                throw err
              }
              await rm(path, options)
            },
          },
        }),
      (error: unknown) =>
        error instanceof Error &&
        'code' in error &&
        (error as { code: string }).code === 'upgrade_failed'
    )
    assert.equal(await readFile(fakeBin, 'utf8'), 'v1-exe')
    assert.equal(await readFile(backupBin, 'utf8'), 'stale-v0')
    assert.deepEqual((await readdir(binDir)).sort(), [
      'acme.exe',
      'acme.exe.old',
    ])
  })

  test('cleans up stale Windows .old backup on subsequent runs, up-to-date upgrades, and worker runs without touching non-standalone installs', async () => {
    const binDir = join(root, 'win-cleanup')
    await mkdir(binDir, { recursive: true })
    const fakeBin = join(binDir, 'acme.exe')
    const backupBin = standaloneBackupPath(fakeBin)
    await writeFile(fakeBin, 'v2-exe')
    await writeFile(backupBin, 'v1-exe')

    // Direct helper handles lock errors without throwing and returns true when absent.
    const lockedResult = await cleanupStandaloneBackup(fakeBin, {
      fs: {
        rm: () => {
          const err = new Error('EPERM: locked') as NodeJS.ErrnoException
          err.code = 'EPERM'
          return Promise.reject(err)
        },
      },
    })
    assert.equal(lockedResult, false)
    assert.equal(await readFile(backupBin, 'utf8'), 'v1-exe')

    // Non-Windows platforms and non-standalone Windows installs never remove .old.
    assert.equal(
      await cleanupStaleStandaloneBackup(env, {
        execPath: fakeBin,
        argv1: '/$bunfs/root/acme',
        platform: 'linux',
      }),
      false
    )
    assert.equal(await readFile(backupBin, 'utf8'), 'v1-exe')

    const nodeDir = join(root, 'win-node')
    await mkdir(nodeDir, { recursive: true })
    const fakeNode = join(nodeDir, 'node.exe')
    const fakeNodeOld = standaloneBackupPath(fakeNode)
    await writeFile(fakeNode, 'node')
    await writeFile(fakeNodeOld, 'node-old')
    assert.equal(
      await cleanupStaleStandaloneBackup(env, {
        execPath: fakeNode,
        argv1:
          'C:\\Users\\alice\\AppData\\Roaming\\npm\\node_modules\\acme\\bin\\acme.js',
        platform: 'win32',
        realpathSync: (p) => p,
      }),
      false
    )
    assert.equal(await readFile(fakeNodeOld, 'utf8'), 'node-old')

    // Subsequent regular command (even in machine --json mode!) cleans up stale .old.
    const cli = makeCli({ manifestUrl: 'https://example.com/latest.json' })
    const runRes = await executeCli(cli, ['doctor', '--json'], {
      env,
      stdoutTTY: false,
      stderrTTY: false,
      runtime: {
        execPath: fakeBin,
        argv1: 'B:/~BUN/root/acme.exe',
        platform: 'win32',
      },
    })
    assert.equal(runRes.exitCode, 0)
    assertContract(runRes)
    assert.deepEqual(await readdir(binDir), ['acme.exe'])

    // Subsequent command still succeeds cleanly when .old is still locked.
    await writeFile(backupBin, 'v1-still-locked')
    const lockedRun = await executeCli(cli, ['doctor', '--json'], {
      env,
      stdoutTTY: false,
      stderrTTY: false,
      runtime: {
        execPath: fakeBin,
        argv1: 'B:/~BUN/root/acme.exe',
        platform: 'win32',
        fs: {
          rm: () => {
            const err = new Error('EBUSY') as NodeJS.ErrnoException
            err.code = 'EBUSY'
            return Promise.reject(err)
          },
        },
      },
    })
    assert.equal(lockedRun.exitCode, 0)
    assertContract(lockedRun)
    assert.equal(await readFile(backupBin, 'utf8'), 'v1-still-locked')

    // `upgrade --dry-run` does not delete .old, whereas non-dry-run up-to-date `upgrade` does.
    const upToDateFetch: typeof globalThis.fetch = () =>
      Promise.resolve(
        new Response(JSON.stringify({ version: '1.2.3', platforms: {} }))
      )
    const dryUpToDate = await executeCli(
      cli,
      ['upgrade', '--dry-run', '--json'],
      {
        env,
        stdoutTTY: false,
        stderrTTY: false,
        runtime: {
          execPath: fakeBin,
          argv1: 'B:/~BUN/root/acme.exe',
          platform: 'win32',
          fetch: upToDateFetch,
        },
      }
    )
    assert.equal(dryUpToDate.exitCode, 0)
    assert.equal(await readFile(backupBin, 'utf8'), 'v1-still-locked')

    const upToDate = await executeCli(cli, ['upgrade', '--json'], {
      env,
      stdoutTTY: false,
      stderrTTY: false,
      runtime: {
        execPath: fakeBin,
        argv1: 'B:/~BUN/root/acme.exe',
        platform: 'win32',
        fetch: upToDateFetch,
      },
    })
    assert.equal(upToDate.exitCode, 0)
    assert.equal(
      (assertContract(upToDate).data as { status: string }).status,
      'up_to_date'
    )
    assert.deepEqual(await readdir(binDir), ['acme.exe'])

    // Background worker also cleans up stale .old on Windows standalone.
    await writeFile(backupBin, 'v1-for-worker')
    await runUpdateWorker(cli.options, cli.envPrefix, env, {
      execPath: fakeBin,
      argv1: 'B:/~BUN/root/acme.exe',
      platform: 'win32',
      fetch: upToDateFetch,
    })
    assert.deepEqual(await readdir(binDir), ['acme.exe'])
  })

  test('windows commands skip importing update.run.ts when no .old backup exists', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clipact-win-lazy-'))
    closers.push(() => rm(dir, { recursive: true, force: true }))
    const fakeBin = join(dir, 'acme.exe')
    await writeFile(fakeBin, 'v2-exe')

    const hook = join(dir, 'hook.mjs')
    const trace = join(dir, 'trace.txt')
    await writeFile(
      hook,
      `import module from 'node:module'
import { appendFileSync } from 'node:fs'
module.registerHooks({
  load(url, context, next) {
    if (url.includes('update.run.ts')) appendFileSync(process.env.TRACE, url + '\\n')
    return next(url, context)
  },
})`
    )

    const runner = join(dir, 'run.ts')
    const cliUrl = new URL('../src/cli.ts', import.meta.url).href
    const defineUrl = new URL('../src/define.ts', import.meta.url).href
    const updateUrl = new URL('../src/update.ts', import.meta.url).href
    await writeFile(
      runner,
      `import { Readable, Writable } from 'node:stream'
import { defineCli } from ${JSON.stringify(cliUrl)}
import { defineCommand, defineHandler } from ${JSON.stringify(defineUrl)}
import { updateRuntimes } from ${JSON.stringify(updateUrl)}

const ping = defineCommand({
  name: 'ping',
  description: 'Ping',
  readOnly: true,
  handler: async () => ({ default: defineHandler(ping, (ctx) => ctx.ok({ ok: true })) }),
})
const cli = defineCli({
  name: 'acme',
  version: '2.0.0',
  commands: [ping],
  update: { manifestUrl: 'https://example.com/latest.json' },
})
const sink = () => Object.assign(new Writable({ write(_c, _e, cb) { cb() } }), { isTTY: false })
const io = {
  env: { NO_UPDATE_NOTIFIER: '1' },
  stdin: Object.assign(Readable.from([]), { isTTY: false }),
  stdout: sink(),
  stderr: sink(),
}
updateRuntimes.set(io, {
  platform: 'win32',
  execPath: ${JSON.stringify(fakeBin)},
  argv1: 'B:/~BUN/root/acme.exe',
})
await cli.execute(['ping', '--json'], io, { updateCheck: false })
`
    )

    // Without .old present, update.run.ts is never loaded.
    const res1 = await exec(runner, [], {
      env: { NODE_OPTIONS: `--import=${hook}`, TRACE: trace },
    })
    assert.equal(res1.exitCode, 0, res1.stderr)
    let traced = ''
    try {
      traced = await readFile(trace, 'utf8')
    } catch {
      traced = ''
    }
    assert.equal(traced, '')

    // With .old present, update.run.ts loads and removes the backup.
    const backupBin = standaloneBackupPath(fakeBin)
    await writeFile(backupBin, 'v1-exe')
    const res2 = await exec(runner, [], {
      env: { NODE_OPTIONS: `--import=${hook}`, TRACE: trace },
    })
    assert.equal(res2.exitCode, 0, res2.stderr)
    traced = await readFile(trace, 'utf8')
    assert.match(traced, /update\.run\.ts/)
    assert.deepEqual(
      (await readdir(dir)).filter((name) => name.startsWith('acme.exe')),
      ['acme.exe']
    )
  })
})

describe('skill refresh on upgrade', () => {
  test('refreshes only installed stale global targets, skips edited/unmanaged/symlink without failing, and reports stale project skills in next', async () => {
    const v1Skills = join(root, 'skills-v1')
    const v2Skills = join(root, 'skills-v2')
    await mkdir(join(v1Skills, 'acme'), { recursive: true })
    await mkdir(join(v2Skills, 'acme'), { recursive: true })
    await writeFile(join(v1Skills, 'acme/SKILL.md'), 'skill v1\n')
    await writeFile(join(v2Skills, 'acme/SKILL.md'), 'skill v2\n')

    const v1Cli = makeCli(
      { manifestUrl: 'https://example.com/latest.json' },
      { version: '1.0.0', skills: v1Skills }
    )
    const v2Cli = makeCli(
      { manifestUrl: 'https://example.com/latest.json' },
      { version: '2.0.0', skills: v2Skills }
    )

    // Install v1 global skill ONLY for --target claude (NOT agents),
    // and also install v1 project skill.
    assertContract(
      await invoke(v1Cli, [
        'skills',
        'install',
        '--scope',
        'global',
        '--target',
        'claude',
      ])
    )
    assertContract(
      await invoke(v1Cli, ['skills', 'install', '--target', 'agents'])
    )

    // Create a fake standalone binary that will be replaced during upgrade.
    const binDir = join(root, 'bin')
    await mkdir(binDir, { recursive: true })
    const fakeBin = join(binDir, 'acme')
    await writeFile(fakeBin, '#!/bin/sh\necho v1\n', { mode: 0o755 })
    const newBytes = Buffer.from('#!/bin/sh\necho v2\n')
    const digest = sha256(newBytes)
    const platformKey = `${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}`

    // When upgrade invokes the newly installed binary, route to v2Cli in-process.
    const invokedNewBinaryArgs: string[][] = []
    const execNewBinary: NonNullable<UpdateRuntime['execCommand']> = async (
      cmd,
      args,
      opts
    ) => {
      assert.equal(cmd, fakeBin)
      assert.equal(opts.env.NO_UPDATE_NOTIFIER, '1')
      assert.equal(opts.env.DO_NOT_TRACK, '1')
      invokedNewBinaryArgs.push(args)
      const res = await invoke(v2Cli, args, { env: opts.env })
      return {
        exitCode: res.exitCode,
        stdout: res.stdout,
        stderr: res.stderr,
      }
    }

    const makeFetch = (): typeof globalThis.fetch => (input) => {
      const url = String(input)
      if (url.endsWith('latest.json')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              version: '2.0.0',
              platforms: {
                [platformKey]: {
                  url: 'https://example.com/acme-2.0.0',
                  sha256: digest,
                },
              },
            })
          )
        )
      }
      return Promise.resolve(new Response(newBytes))
    }

    const res = await executeCli(v1Cli, ['upgrade', '--json'], {
      env,
      stdoutTTY: false,
      stderrTTY: false,
      runtime: {
        execPath: fakeBin,
        argv1: '/$bunfs/root/acme',
        fetch: makeFetch(),
        execCommand: execNewBinary,
      },
    })
    const contract = assertContract(res)
    assert.equal(res.exitCode, 0)
    assert.deepEqual(contract.data, {
      status: 'upgraded',
      installMethod: 'standalone',
      currentVersion: '1.0.0',
      targetVersion: '2.0.0',
      path: fakeBin,
      skills: [
        {
          name: 'acme',
          target: 'claude',
          path: join(home, '.claude/skills/acme'),
          action: 'updated',
        },
      ],
    })
    // Project skills were NOT modified, and next suggests updating them.
    assert.deepEqual(contract.next, [
      {
        by: 'agent',
        command: 'acme skills install',
        description: 'Update the stale project skills in this directory',
      },
    ])
    // ~/.claude/skills/acme was updated to v2; ~/.agents/skills was NEVER created.
    assert.equal(
      await readFile(join(home, '.claude/skills/acme/SKILL.md'), 'utf8'),
      'skill v2\n'
    )
    assert.equal((await readdir(home)).includes('.agents'), false)
    // Project skill remained untouched at v1.
    assert.equal(
      await readFile(join(project, '.agents/skills/acme/SKILL.md'), 'utf8'),
      'skill v1\n'
    )
    assert.ok(
      invokedNewBinaryArgs.some(
        (a) => a[0] === 'skills' && a[1] === 'install' && a.includes('claude')
      )
    )

    // Case 2: agents is stale (clean), claude is edited -> updates agents,
    // skips claude without failing upgrade, and reports next step.
    assertContract(
      await invoke(v1Cli, [
        'skills',
        'install',
        '--scope',
        'global',
        '--target',
        'agents',
      ])
    )
    await writeFile(join(home, '.claude/skills/acme/SKILL.md'), 'user edit\n')

    const res2 = await executeCli(v1Cli, ['upgrade', '--json'], {
      env,
      stdoutTTY: false,
      stderrTTY: false,
      runtime: {
        execPath: fakeBin,
        argv1: '/$bunfs/root/acme',
        fetch: makeFetch(),
        execCommand: execNewBinary,
      },
    })
    const contract2 = assertContract(res2)
    assert.equal(res2.exitCode, 0)
    assert.deepEqual((contract2.data as { skills: unknown[] }).skills, [
      {
        name: 'acme',
        target: 'agents',
        path: join(home, '.agents/skills/acme'),
        action: 'updated',
      },
      {
        name: 'acme',
        target: 'claude',
        path: join(home, '.claude/skills/acme'),
        action: 'skipped',
        reason: 'edited',
      },
    ])
    assert.equal(
      await readFile(join(home, '.agents/skills/acme/SKILL.md'), 'utf8'),
      'skill v2\n'
    )
    assert.equal(
      await readFile(join(home, '.claude/skills/acme/SKILL.md'), 'utf8'),
      'user edit\n'
    )
    assert.deepEqual(contract2.next, [
      {
        by: 'user',
        description:
          'Approve replacing skipped global "claude" skill copies (edited or unmanaged), discarding local changes',
      },
      {
        by: 'agent',
        command: 'acme skills install --scope global --target claude --force',
        description: 'Run after the user agrees',
      },
      {
        by: 'agent',
        command: 'acme skills install',
        description: 'Update the stale project skills in this directory',
      },
    ])

    // Case 3: unmanaged and symlinked global copies are skipped without failing.
    const home2 = join(root, 'home2')
    const outside = join(root, 'outside-skill')
    await mkdir(join(home2, '.agents/skills/acme'), { recursive: true })
    await writeFile(join(home2, '.agents/skills/acme/SKILL.md'), 'handwritten')
    await mkdir(join(outside, 'skills/acme'), { recursive: true })
    await writeFile(join(outside, 'skills/acme/SKILL.md'), 'linked')
    await symlink(outside, join(home2, '.claude'))
    process.env.HOME = home2
    const env2 = { HOME: home2, XDG_DATA_HOME: join(home2, 'data') }

    const res3 = await executeCli(v1Cli, ['upgrade', '--json'], {
      env: env2,
      stdoutTTY: false,
      stderrTTY: false,
      runtime: {
        execPath: fakeBin,
        argv1: '/$bunfs/root/acme',
        fetch: makeFetch(),
        execCommand: execNewBinary,
      },
    })
    const contract3 = assertContract(res3)
    assert.equal(res3.exitCode, 0)
    assert.deepEqual((contract3.data as { skills: unknown[] }).skills, [
      {
        name: 'acme',
        target: 'agents',
        path: join(home2, '.agents/skills/acme'),
        action: 'skipped',
        reason: 'unmanaged',
      },
      {
        name: 'acme',
        target: 'claude',
        path: join(home2, '.claude/skills/acme'),
        action: 'skipped',
        reason: 'symlink',
      },
    ])
    assert.deepEqual(contract3.next, [
      {
        by: 'user',
        description:
          'Approve replacing skipped global "agents" skill copies (edited or unmanaged), discarding local changes',
      },
      {
        by: 'agent',
        command: 'acme skills install --scope global --target agents --force',
        description: 'Run after the user agrees',
      },
      {
        by: 'agent',
        command: 'acme skills status --scope global',
        description: 'Inspect symlinked global "claude" skill copies',
      },
      {
        by: 'agent',
        command: 'acme skills install',
        description: 'Update the stale project skills in this directory',
      },
    ])
  })

  test('executes a real newly swapped executable script on disk during standalone upgrade', async () => {
    const binDir = join(root, 'real-bin')
    await mkdir(binDir, { recursive: true })
    const isWin = process.platform === 'win32'
    const fakeBin = join(binDir, isWin ? 'acme.cmd' : 'acme')
    await writeFile(
      fakeBin,
      isWin ? '@echo off\r\necho old\r\n' : '#!/bin/sh\necho old\n',
      { mode: 0o755 }
    )

    // Downloadable "v2 binary" is a real executable Node script that answers
    // `skills status --scope global --json` and `skills install ...`.
    const markerFile = join(root, 'skills-refreshed.txt')
    const v2Body = [
      `const { writeFileSync } = require('node:fs')`,
      `const args = process.argv.slice(2)`,
      `if (args[0] === 'skills' && args[1] === 'status' && args.includes('global')) {`,
      `  process.stdout.write(JSON.stringify({ data: { version: '2.0.0', skills: [{ name: 'acme', scope: 'global', target: 'claude', path: ${JSON.stringify(join(home, '.claude/skills/acme'))}, status: 'stale', version: '1.0.0' }] } }) + '\\n')`,
      `} else if (args[0] === 'skills' && args[1] === 'install') {`,
      `  writeFileSync(${JSON.stringify(markerFile)}, args.join(' '))`,
      `  process.stdout.write(JSON.stringify({ data: { scope: 'global', skills: [{ name: 'acme', target: 'claude', path: ${JSON.stringify(join(home, '.claude/skills/acme'))}, action: 'updated' }] } }) + '\\n')`,
      `} else {`,
      `  process.stdout.write(JSON.stringify({ data: { version: '2.0.0', skills: [] } }) + '\\n')`,
      `}`,
    ].join('\n')
    const v2Bytes = Buffer.from(
      isWin
        ? `@echo off\r\n"${process.execPath}" -e "eval(Buffer.from('${Buffer.from(v2Body).toString('base64')}','base64').toString('utf8'))" acme %*\r\n`
        : `#!${process.execPath}\n${v2Body}\n`
    )
    const digest = sha256(v2Bytes)
    const platformKey = `${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}`

    const server = await startServer((req, res) => {
      if (req.url === '/latest.json') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            version: '2.0.0',
            platforms: {
              [platformKey]: {
                url: `${server.url}/acme-v2`,
                sha256: digest,
              },
            },
          })
        )
        return
      }
      res.writeHead(200)
      res.end(v2Bytes)
    })
    closers.push(server.close)

    const cli = makeCli(
      { manifestUrl: `${server.url}/latest.json` },
      { skills: SKILLS_DIR }
    )
    await chmod(fakeBin, 0o755)
    const res = await executeCli(cli, ['upgrade', '--json'], {
      env,
      stdoutTTY: false,
      stderrTTY: false,
      runtime: {
        execPath: fakeBin,
        argv1: '/$bunfs/root/acme',
      },
    })
    const contract = assertContract(res)
    assert.equal(res.exitCode, 0)
    assert.deepEqual((contract.data as { skills: unknown[] }).skills, [
      {
        name: 'acme',
        target: 'claude',
        path: join(home, '.claude/skills/acme'),
        action: 'updated',
      },
    ])
    assert.equal(
      await readFile(markerFile, 'utf8'),
      'skills install --scope global --target claude --json'
    )
  })

  test('never classifies global installs as local when cwd is home or /', () => {
    assert.deepEqual(
      detectInstallMethod({
        execPath: '/Users/alice/.nvm/versions/node/v24.0.0/bin/node',
        argv1:
          '/Users/alice/.nvm/versions/node/v24.0.0/lib/node_modules/acme/bin/acme.js',
        env: {},
        cwd: '/Users/alice',
        realpathSync: (p) => p,
      }),
      { installMethod: 'npm', packageManager: 'npm', isCompiled: false }
    )
    assert.deepEqual(
      detectInstallMethod({
        execPath: '/usr/local/bin/node',
        argv1: '/usr/local/lib/node_modules/acme/bin/acme.js',
        env: {},
        cwd: '/',
        realpathSync: (p) => p,
      }),
      { installMethod: 'npm', packageManager: 'npm', isCompiled: false }
    )
    assert.deepEqual(
      detectInstallMethod({
        execPath: '/Users/alice/.bun/bin/bun',
        argv1: '/Users/alice/.bun/install/global/node_modules/acme/bin/acme.js',
        env: {},
        cwd: '/Users/alice',
        realpathSync: (p) => p,
      }),
      { installMethod: 'npm', packageManager: 'bun', isCompiled: false }
    )
    assert.deepEqual(
      detectInstallMethod({
        execPath: '/usr/local/bin/node',
        argv1: '/Users/alice/Library/pnpm/global/5/node_modules/acme/bin.js',
        env: {},
        cwd: '/Users/alice',
        realpathSync: (p) => p,
      }),
      { installMethod: 'npm', packageManager: 'pnpm', isCompiled: false }
    )
    assert.deepEqual(
      detectInstallMethod({
        execPath: '/usr/local/bin/node',
        argv1: '/Users/alice/.npm-global/lib/node_modules/acme/bin.js',
        env: {},
        cwd: '/Users/alice',
        realpathSync: (p) => p,
      }),
      { installMethod: 'npm', packageManager: 'npm', isCompiled: false }
    )
    assert.deepEqual(
      detectInstallMethod({
        execPath: '/usr/local/bin/node',
        argv1: '/Users/alice/src/lib/node_modules/.bin/acme',
        env: {},
        cwd: '/Users/alice/src/lib',
        realpathSync: (p) => p,
      }),
      {
        installMethod: 'npm',
        packageManager: 'npm',
        isLocal: true,
        isCompiled: false,
      }
    )
    assert.deepEqual(
      detectInstallMethod({
        execPath: '/custom/node-prefix/bin/node',
        argv1: '/custom/node-prefix/lib/node_modules/acme/bin/acme.js',
        env: {},
        cwd: '/custom/node-prefix/lib',
        realpathSync: (p) => p,
      }),
      { installMethod: 'npm', packageManager: 'npm', isCompiled: false }
    )
    assert.deepEqual(
      detectInstallMethod({
        execPath: '/usr/local/bin/node',
        argv1: '/workspace/monorepo/node_modules/.bin/acme',
        env: { npm_config_user_agent: 'pnpm/11.0.0' },
        cwd: '/workspace/monorepo/packages/app',
        realpathSync: (p) => p,
      }),
      {
        installMethod: 'npm',
        packageManager: 'pnpm',
        isLocal: true,
        isCompiled: false,
      }
    )
  })

  test('does not misclassify versioned node or script hosts as standalone binaries', () => {
    assert.deepEqual(
      detectInstallMethod({
        execPath: '/usr/local/bin/node22',
        argv1: '/usr/local/lib/node_modules/acme/bin/acme.js',
        env: {},
        cwd: '/tmp',
        realpathSync: (p) => p,
      }),
      { installMethod: 'npm', packageManager: 'npm', isCompiled: false }
    )
    assert.deepEqual(
      detectInstallMethod({
        execPath: '/usr/local/bin/node-lts',
        argv1: '/usr/local/lib/node_modules/acme/bin/acme.js',
        env: {},
        cwd: '/tmp',
        realpathSync: (p) => p,
      }),
      { installMethod: 'npm', packageManager: 'npm', isCompiled: false }
    )
    assert.deepEqual(
      detectInstallMethod({
        execPath: '/Applications/Host.app/Contents/MacOS/custom-host',
        argv1: '/usr/local/lib/node_modules/acme/bin/acme.js',
        env: {},
        cwd: '/tmp',
        realpathSync: (p) => p,
      }),
      { installMethod: 'npm', packageManager: 'npm', isCompiled: false }
    )
  })

  test('rejects non-loopback http: manifestUrl and release asset URLs', async () => {
    assert.throws(
      () =>
        makeCli({
          manifestUrl: 'http://example.com/latest.json',
        }),
      /https:/
    )
    const dir = await mkdtemp(join(tmpdir(), 'clipact-asset-url-'))
    closers.push(() => rm(dir, { recursive: true, force: true }))
    const targetPath = join(dir, 'acme')
    await writeFile(targetPath, 'old')
    let fetched = false
    await assert.rejects(
      () =>
        replaceStandaloneBinary({
          asset: {
            url: 'http://example.com/acme-v2',
            sha256: 'a'.repeat(64),
          },
          targetPath,
          fetch: () => {
            fetched = true
            return Promise.resolve(new Response('bad'))
          },
        }),
      (error: unknown) =>
        error instanceof Error &&
        'code' in error &&
        (error as { code: string }).code === 'upgrade_failed' &&
        /https:/.test(error.message)
    )
    assert.equal(fetched, false)
  })

  test('does not print a stale-skill notice after human-mode upgrade refreshes global skills', async () => {
    const binDir = join(root, 'human-bin')
    await mkdir(binDir, { recursive: true })
    const isWin = process.platform === 'win32'
    const fakeBin = join(binDir, isWin ? 'acme.cmd' : 'acme')
    await writeFile(
      fakeBin,
      isWin ? '@echo off\r\necho old\r\n' : '#!/bin/sh\necho old\n',
      { mode: 0o755 }
    )

    // Pre-install global claude skill at v1.0.0 inside the suite's HOME so
    // staleNotice (which reads os.homedir()) would inspect it if not skipped.
    const claudeSkillDir = join(home, '.claude', 'skills', 'acme')
    await mkdir(claudeSkillDir, { recursive: true })
    const oldSkill = '---\nname: acme\ndescription: v1\n---\n'
    await writeFile(join(claudeSkillDir, 'SKILL.md'), oldSkill)
    await writeFile(
      join(claudeSkillDir, '.clipact.json'),
      JSON.stringify({
        cli: 'acme',
        version: '1.0.0',
        files: { 'SKILL.md': sha256(Buffer.from(oldSkill)) },
      })
    )

    // v2 binary updates the global skill manifest to version 2.0.0.
    const newSkill = '---\nname: acme\ndescription: v2\n---\n'
    const newDigest = sha256(Buffer.from(newSkill))
    const v2Body = [
      `const { writeFileSync } = require('node:fs')`,
      `const args = process.argv.slice(2)`,
      `if (args[0] === 'skills' && args[1] === 'status' && args.includes('global')) {`,
      `  process.stdout.write(JSON.stringify({ data: { version: '2.0.0', skills: [{ name: 'acme', scope: 'global', target: 'claude', path: ${JSON.stringify(claudeSkillDir)}, status: 'stale', version: '1.0.0' }] } }) + '\\n')`,
      `} else if (args[0] === 'skills' && args[1] === 'install') {`,
      `  writeFileSync(${JSON.stringify(join(claudeSkillDir, 'SKILL.md'))}, ${JSON.stringify(newSkill)})`,
      `  writeFileSync(${JSON.stringify(join(claudeSkillDir, '.clipact.json'))}, JSON.stringify({ cli: 'acme', version: '2.0.0', files: { 'SKILL.md': ${JSON.stringify(newDigest)} } }))`,
      `  process.stdout.write(JSON.stringify({ data: { scope: 'global', skills: [{ name: 'acme', target: 'claude', path: ${JSON.stringify(claudeSkillDir)}, action: 'updated' }] } }) + '\\n')`,
      `} else {`,
      `  process.stdout.write(JSON.stringify({ data: { version: '2.0.0', skills: [] } }) + '\\n')`,
      `}`,
    ].join('\n')
    const v2Bytes = Buffer.from(
      isWin
        ? `@echo off\r\n"${process.execPath}" -e "eval(Buffer.from('${Buffer.from(v2Body).toString('base64')}','base64').toString('utf8'))" acme %*\r\n`
        : `#!${process.execPath}\n${v2Body}\n`
    )
    const digest = sha256(v2Bytes)
    const platformKey = `${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}`

    const server = await startServer((req, res) => {
      if (req.url === '/latest.json') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            version: '2.0.0',
            platforms: {
              [platformKey]: { url: `${server.url}/acme-v2`, sha256: digest },
            },
          })
        )
        return
      }
      res.writeHead(200)
      res.end(v2Bytes)
    })
    closers.push(server.close)

    const cli = makeCli(
      { manifestUrl: `${server.url}/latest.json` },
      { version: '1.0.0', skills: SKILLS_DIR }
    )
    const res = await executeCli(cli, ['upgrade'], {
      env,
      stdoutTTY: true,
      stderrTTY: true,
      runtime: {
        execPath: fakeBin,
        argv1: '/$bunfs/root/acme',
      },
    })
    assert.equal(res.exitCode, 0, `stdout=${res.stdout}\nstderr=${res.stderr}`)
    assert.match(res.stdout, /Upgraded 1\.0\.0 -> 2\.0\.0\./)
    assert.doesNotMatch(res.stderr, /is from version 2\.0\.0/)
  })

  test('npm upgrade spawns npm.cmd on win32 and prefers execPath + argv1 for skill refresh', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clipact-npm-win32-'))
    closers.push(() => rm(dir, { recursive: true, force: true }))
    const calls: Array<{ cmd: string; args: string[] }> = []
    const cli = makeCli({ npm: 'acme' }, { skills: SKILLS_DIR })
    const res = await executeCli(cli, ['upgrade', '2.0.0', '--json'], {
      env: { ACME_CONFIG_DIR: join(dir, 'cfg') },
      stdoutTTY: false,
      stderrTTY: false,
      runtime: {
        platform: 'win32',
        execPath: 'C:\\Program Files\\nodejs\\node.exe',
        argv1:
          'C:\\Users\\alice\\AppData\\Roaming\\npm\\node_modules\\acme\\bin\\acme.js',
        realpathSync: (p) => p,
        execCommand: (cmd, args) => {
          calls.push({ cmd, args })
          if (args.includes('status')) {
            return Promise.resolve({
              exitCode: 0,
              stdout: JSON.stringify({
                data: { version: '2.0.0', skills: [] },
              }),
              stderr: '',
            })
          }
          return Promise.resolve({ exitCode: 0, stdout: '', stderr: '' })
        },
      },
    })
    assertContract(res)
    assert.equal(res.exitCode, 0)
    assert.equal(calls[0]?.cmd, 'npm.cmd')
    assert.deepEqual(calls[0]?.args, ['install', '--global', 'acme@2.0.0'])
    assert.equal(calls[1]?.cmd, 'C:\\Program Files\\nodejs\\node.exe')
    assert.equal(
      calls[1]?.args[0],
      'C:\\Users\\alice\\AppData\\Roaming\\npm\\node_modules\\acme\\bin\\acme.js'
    )
    assert.equal(calls[1]?.args[1], 'skills')
    assert.equal(needsWindowsBatchShell('npm.cmd', 'win32'), true)
    assert.equal(needsWindowsBatchShell('pnpm.cmd', 'win32'), true)
    assert.equal(needsWindowsBatchShell('bun', 'win32'), false)
    assert.equal(needsWindowsBatchShell('npm.cmd', 'linux'), false)
    assert.deepEqual(
      buildExecSpawn('npm.cmd', ['install', '--global', 'acme@2.0.0'], 'win32'),
      {
        command: 'npm.cmd install --global acme@2.0.0',
        args: [],
        shell: true,
      }
    )
    assert.deepEqual(
      buildExecSpawn('npm', ['install', '--global', 'acme@2.0.0'], 'linux'),
      {
        command: 'npm',
        args: ['install', '--global', 'acme@2.0.0'],
        shell: false,
      }
    )
    assert.throws(
      () => makeCli({ npm: 'acme & calc' }),
      /must be a valid npm package name/
    )
  })

  test('windows standalone upgrade refreshes global skills using the newly installed targetPath even while .old is locked', async () => {
    const v1Skills = join(root, 'win-skills-v1')
    const v2Skills = join(root, 'win-skills-v2')
    await mkdir(join(v1Skills, 'acme'), { recursive: true })
    await mkdir(join(v2Skills, 'acme'), { recursive: true })
    await writeFile(join(v1Skills, 'acme/SKILL.md'), 'win skill v1\n')
    await writeFile(join(v2Skills, 'acme/SKILL.md'), 'win skill v2\n')

    const v1Cli = makeCli(
      { manifestUrl: 'https://example.com/latest.json' },
      { version: '1.0.0', skills: v1Skills }
    )
    const v2Cli = makeCli(
      { manifestUrl: 'https://example.com/latest.json' },
      { version: '2.0.0', skills: v2Skills }
    )

    assertContract(
      await invoke(v1Cli, [
        'skills',
        'install',
        '--scope',
        'global',
        '--target',
        'claude',
      ])
    )
    assertContract(
      await invoke(v1Cli, ['skills', 'install', '--target', 'agents'])
    )

    const binDir = join(root, 'win-skills-bin')
    await mkdir(binDir, { recursive: true })
    const fakeBin = join(binDir, 'acme.exe')
    const backupBin = standaloneBackupPath(fakeBin)
    await writeFile(fakeBin, 'v1-win-exe')
    const newBytes = Buffer.from('v2-win-exe')
    const digest = sha256(newBytes)

    let rmBackupAttempts = 0
    const invoked: Array<{ cmd: string; args: string[] }> = []
    const res = await executeCli(v1Cli, ['upgrade', '--json'], {
      env,
      stdoutTTY: false,
      stderrTTY: false,
      runtime: {
        platform: 'win32',
        arch: 'x64',
        execPath: fakeBin,
        argv1: 'B:/~BUN/root/acme.exe',
        fetch: (input) => {
          if (String(input).endsWith('latest.json')) {
            return Promise.resolve(
              new Response(
                JSON.stringify({
                  version: '2.0.0',
                  platforms: {
                    'windows-x64': {
                      url: 'https://example.com/acme-2.0.0.exe',
                      sha256: digest,
                    },
                  },
                })
              )
            )
          }
          return Promise.resolve(new Response(newBytes))
        },
        fs: {
          rm: async (path, options) => {
            if (path === backupBin) {
              rmBackupAttempts++
              if (rmBackupAttempts === 2) {
                const err = new Error('EPERM: locked') as NodeJS.ErrnoException
                err.code = 'EPERM'
                throw err
              }
            }
            await rm(path, options)
          },
        },
        execCommand: async (cmd, args, opts) => {
          invoked.push({ cmd, args })
          assert.equal(cmd, fakeBin)
          assert.equal(await readFile(fakeBin, 'utf8'), 'v2-win-exe')
          const childRes = await invoke(v2Cli, args, { env: opts.env })
          return {
            exitCode: childRes.exitCode,
            stdout: childRes.stdout,
            stderr: childRes.stderr,
          }
        },
      },
    })

    const contract = assertContract(res)
    assert.equal(res.exitCode, 0)
    assert.deepEqual(contract.data, {
      status: 'upgraded',
      installMethod: 'standalone',
      currentVersion: '1.0.0',
      targetVersion: '2.0.0',
      path: fakeBin,
      skills: [
        {
          name: 'acme',
          target: 'claude',
          path: join(home, '.claude/skills/acme'),
          action: 'updated',
        },
      ],
    })
    assert.deepEqual(contract.next, [
      {
        by: 'agent',
        command: 'acme skills install',
        description: 'Update the stale project skills in this directory',
      },
    ])
    assert.equal(invoked.length, 3)
    assert.equal(
      await readFile(join(home, '.claude/skills/acme/SKILL.md'), 'utf8'),
      'win skill v2\n'
    )
    // Backup remained locked during upgrade; next invocation removes it.
    assert.equal(await readFile(backupBin, 'utf8'), 'v1-win-exe')
    const nextRun = await executeCli(v2Cli, ['doctor', '--json'], {
      env,
      stdoutTTY: false,
      stderrTTY: false,
      runtime: {
        platform: 'win32',
        execPath: fakeBin,
        argv1: 'B:/~BUN/root/acme.exe',
      },
    })
    assert.equal(nextRun.exitCode, 0)
    assert.deepEqual(await readdir(binDir), ['acme.exe'])

    // Direct .exe paths (including paths with spaces) spawn without cmd.exe shell on win32.
    assert.deepEqual(
      buildExecSpawn(
        'C:\\Program Files\\Acme\\acme.exe',
        ['skills', 'status', '--scope', 'global', '--json'],
        'win32'
      ),
      {
        command: 'C:\\Program Files\\Acme\\acme.exe',
        args: ['skills', 'status', '--scope', 'global', '--json'],
        shell: false,
      }
    )
  })
})
