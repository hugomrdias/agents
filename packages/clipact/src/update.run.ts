import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { realpathSync as fsRealpathSync, readFileSync } from 'node:fs'
import {
  chmod,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { type Env, isSet } from './agent.ts'
import {
  type CliOptions,
  defineHandler,
  type Handler,
  type InstallMethod,
  type Mode,
  type PackageManager,
  type UpdateOptions,
  type UpdateStatus,
} from './define.ts'
import { CliError, type Next } from './errors.ts'
import { frameworkVariables } from './mode.ts'
import type { Session } from './session.ts'
import type { CopyStatus, Target } from './skills.ts'
import { skillsPath, TARGETS } from './skills.ts'
import { ensureDir, resolveDir } from './storage.ts'
import {
  DEFAULT_UPDATE_INTERVAL_MS,
  INTERNAL_UPDATE_CHECK_ENV,
  isAllowedUpdateUrl,
  isNewerVersion,
  isValidSemver,
  normalizeVersion,
  UPDATE_CACHE_FILE,
  UPDATE_FETCH_TIMEOUT_MS,
  UPDATE_LOCK_FILE,
  UPDATE_STALE_LOCK_MS,
  type UpgradeCommand,
  type UpgradedSkill,
  type UpgradeOutput,
  updateContexts,
} from './update.ts'

/** Contents of `<dir>/update-check.json`. */
export interface UpdateCache {
  /** Latest known release version, without a leading `v`. */
  latestVersion?: string
  /** ISO 8601 timestamp when the last update check attempt started. */
  lastAttemptedAt: string
  /** ISO 8601 timestamp when the last update check succeeded. */
  lastSuccessfulAt?: string
}

/** One downloadable binary entry in a release manifest. */
export interface ReleaseAsset {
  url: string
  sha256: string
}

/** Shape of a release manifest (`latest.json`). */
export interface ReleaseManifest {
  version: string
  platforms?: Record<string, ReleaseAsset>
  versions?: Record<string, { platforms?: Record<string, ReleaseAsset> }>
}

/** Result of inspecting how the current process was installed. */
export interface DetectedInstall {
  installMethod: InstallMethod
  packageManager?: PackageManager
  /** `true` when `installMethod` is `npm` and the script lives inside the current project's `node_modules`. */
  isLocal?: boolean
  /** `true` when running as a compiled standalone or Homebrew executable rather than a JS runtime + script. */
  isCompiled: boolean
}

/** Result of running an external command during `upgrade`. */
export interface CommandResult {
  exitCode: number | null
  stdout: string
  stderr: string
}

/** Filesystem primitives used for standalone binary replacement and backup cleanup. */
export interface StandaloneFs {
  stat: (path: string) => Promise<{ mode: number }>
  readdir: (path: string) => Promise<string[]>
  writeFile: (
    path: string,
    data: Buffer,
    options?: { mode?: number }
  ) => Promise<void>
  chmod: (path: string, mode: number) => Promise<void>
  rename: (oldPath: string, newPath: string) => Promise<void>
  rm: (path: string, options?: { force?: boolean }) => Promise<void>
}

/** Injectable runtime dependencies for deterministic tests. */
export interface UpdateRuntime {
  execPath?: string
  argv1?: string
  platform?: NodeJS.Platform
  arch?: string
  cwd?: string
  now?: () => number
  realpathSync?: (path: string) => string
  fetch?: typeof globalThis.fetch
  /** Replaces filesystem calls used for standalone binary replacement and backup cleanup. */
  fs?: Partial<StandaloneFs>
  /** Replaces spawning the detached background worker. */
  spawnWorker?: (env: Env, install: DetectedInstall) => void
  /** Replaces running external commands (package manager or newly installed binary). */
  execCommand?: (
    command: string,
    args: string[],
    options: { env: Env; signal?: AbortSignal }
  ) => Promise<CommandResult>
}

/** Result of evaluating update-check suppression rules. */
export interface UpdateSuppression {
  suppressed: boolean
  /** Environment variable that disabled the notifier, if any. */
  disabledBy?: string
}

const RUNTIME_BINARY_RE =
  /^(node(js)?|bun|deno|iojs|electron)([.\-_v]?\d.*|-lts|-current|-canary|-beta|-rc.*)?$/i
const SCRIPT_PATH_RE =
  /(\.(m|c)?[jt]sx?$|(^|\/)(node_modules|_npx|dlx|dlx-[^/]+|bunx-[^/]+)(\/|$))/i
const GLOBAL_LAYOUT_RE =
  /(^\/(usr\/local|usr|opt\/homebrew|opt\/local)\/lib\/node_modules(\/|$)|(^|\/)(\.nvm|nvm|fnm|volta|asdf|mise|\.nodenv)\/.*\/lib\/node_modules(\/|$)|(^|\/)(AppData\/Roaming\/npm\/node_modules|pnpm\/global|pnpm-global|Library\/pnpm\/(global|store)|\.bun\/install\/global|\.?yarn\/global|\.npm-global)(\/|$))/i
const SHA256_RE = /^[0-9a-f]{64}$/i
const UPGRADE_FETCH_TIMEOUT_MS = 30_000
const SKILL_REFRESH_TIMEOUT_MS = 15_000
const LOCKED_FILE_CODES = new Set(['EBUSY', 'EPERM', 'EACCES'])
const DEFAULT_STANDALONE_FS: StandaloneFs = {
  stat,
  readdir: (path) => readdir(path),
  writeFile,
  chmod,
  rename,
  rm,
}

/** Escapes regular-expression metacharacters in a literal string. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Merges optional test filesystem overrides with Node's default `fs/promises` primitives. */
function resolveStandaloneFs(overrides?: Partial<StandaloneFs>): StandaloneFs {
  return overrides
    ? { ...DEFAULT_STANDALONE_FS, ...overrides }
    : DEFAULT_STANDALONE_FS
}

/** Resolves symlinks on `execPath`, falling back to `execPath` on error. */
async function resolveTargetPath(
  execPath: string,
  runtime?: UpdateRuntime
): Promise<string> {
  if (runtime?.realpathSync) {
    return safeRealpath(execPath, runtime.realpathSync)
  }
  try {
    return await realpath(execPath)
  } catch {
    return execPath
  }
}

/**
 * Returns the same-directory `.old` backup path used during Windows in-place
 * standalone binary upgrades.
 */
export function standaloneBackupPath(targetPath: string): string {
  return `${targetPath}.old`
}

/**
 * Returns a unique same-directory fallback backup path used when the primary
 * `.old` backup is still locked by an earlier running Windows process.
 */
function fallbackStandaloneBackupPath(targetPath: string): string {
  return `${targetPath}.${process.pid}.${randomBytes(4).toString('hex')}.old`
}

/** Matches fallback backup filenames created alongside `targetPath`. */
function fallbackBackupPattern(targetPath: string): RegExp {
  return new RegExp(
    `^${escapeRegExp(basename(targetPath))}\\.\\d+\\.[0-9a-f]{8}\\.old$`
  )
}

/** Best-effort removal of a single backup file, returning `true` when absent. */
async function tryRemoveBackupFile(
  backupPath: string,
  fs: StandaloneFs
): Promise<boolean> {
  try {
    await fs.rm(backupPath, { force: true })
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return true
    }
    // Ignore EBUSY, EPERM, EACCES (file still held open by a previous
    // Windows process) and any other best-effort cleanup error.
    return false
  }
}

/**
 * Best-effort removal of `.old` backup files left beside `targetPath` after
 * Windows standalone upgrades (both `${targetPath}.old` and any unique
 * fallback `${targetPath}.<pid>.<hex>.old` files created while `.old` was
 * locked). Ignores `ENOENT` and lock errors (`EBUSY`, `EPERM`, `EACCES`),
 * returning `true` when no matching backups remain and `false` otherwise.
 */
export async function cleanupStandaloneBackup(
  targetPath: string,
  options: { fs?: Partial<StandaloneFs> } = {}
): Promise<boolean> {
  const fs = resolveStandaloneFs(options.fs)
  let allRemoved = await tryRemoveBackupFile(
    standaloneBackupPath(targetPath),
    fs
  )
  const dir = dirname(targetPath)
  const pattern = fallbackBackupPattern(targetPath)
  let entries: string[]
  try {
    entries = await fs.readdir(dir)
  } catch {
    return allRemoved
  }
  for (const entry of entries) {
    if (!pattern.test(entry)) {
      continue
    }
    if (!(await tryRemoveBackupFile(join(dir, entry), fs))) {
      allRemoved = false
    }
  }
  return allRemoved
}

/**
 * Best-effort removal of a stale `.old` backup beside the running Windows
 * standalone executable on subsequent invocations. No-ops on non-Windows
 * platforms and for non-standalone installations.
 */
export async function cleanupStaleStandaloneBackup(
  env: Env,
  runtime?: UpdateRuntime
): Promise<boolean> {
  const platform = runtime?.platform ?? process.platform
  if (platform !== 'win32') {
    return false
  }
  const install = detectInstallFromRuntime(env, runtime)
  if (install.installMethod !== 'standalone') {
    return false
  }
  const execPath = runtime?.execPath ?? process.execPath
  const targetPath = await resolveTargetPath(execPath, runtime)
  return await cleanupStandaloneBackup(targetPath, { fs: runtime?.fs })
}

/** Returns `true` when `execBase` names a JS runtime binary rather than a compiled CLI. */
function isRuntimeBinary(execBase: string): boolean {
  return RUNTIME_BINARY_RE.test(execBase)
}

/**
 * Derives `<prefix>/lib/node_modules` from a runtime path living under
 * `<prefix>/bin/<runtime>`.
 */
function runtimeGlobalModules(execPath: string): string | undefined {
  const match = /^(.+)\/bin\/[^/]+$/.exec(execPath)
  if (!match?.[1]) {
    return undefined
  }
  return `${match[1]}/lib/node_modules`
}

/** Returns `true` when a POSIX path lives under a known global package-manager prefix. */
function isGlobalPackagePath(
  candidate: string,
  env: Env,
  execPaths: string[]
): boolean {
  if (GLOBAL_LAYOUT_RE.test(candidate)) {
    return true
  }
  const prefixes = [
    env.npm_config_prefix,
    env.PNPM_HOME,
    env.NVM_DIR,
    env.BUN_INSTALL ? `${toPosix(env.BUN_INSTALL)}/install/global` : undefined,
    ...execPaths.map(runtimeGlobalModules),
  ]
  for (const raw of prefixes) {
    const trimmed = raw?.trim()
    if (!trimmed) continue
    const normalized = toPosix(trimmed).replace(/\/+$/, '')
    if (
      normalized.length > 0 &&
      (candidate === normalized || candidate.startsWith(`${normalized}/`))
    ) {
      return true
    }
  }
  return false
}

/**
 * Returns `true` when a script lives under `<ownerDir>/node_modules/` where
 * `ownerDir` is `normCwd` or one of its non-root ancestors, and is not a known
 * global install prefix.
 */
function isLocalInstall(
  paths: string[],
  normCwd: string,
  env: Env,
  execPaths: string[]
): boolean {
  if (!normCwd) {
    return false
  }
  const cleanCwd = normCwd.replace(/\/+$/, '')
  if (cleanCwd.length === 0 || /^[a-z]:$/i.test(cleanCwd)) {
    return false
  }
  if (
    paths.some((candidate) => isGlobalPackagePath(candidate, env, execPaths))
  ) {
    return false
  }
  for (const candidate of paths) {
    const marker = candidate.indexOf('/node_modules/')
    if (marker <= 0) {
      continue
    }
    const ownerDir = candidate.slice(0, marker)
    if (ownerDir.length === 0 || /^[a-z]:$/i.test(ownerDir)) {
      continue
    }
    const coversCwd =
      cleanCwd === ownerDir || cleanCwd.startsWith(`${ownerDir}/`)
    if (coversCwd) {
      return true
    }
  }
  return false
}

/** Resolves the spawnable package-manager binary on the current platform. */
function spawnPackageManagerBin(
  bin: PackageManager,
  platform: NodeJS.Platform
): string {
  if (platform === 'win32' && bin !== 'bun') {
    return `${bin}.cmd`
  }
  return bin
}

/**
 * Returns `true` when `command` needs `shell: true` on `platform` (Windows
 * `.cmd` and `.bat` batch wrappers reject direct `spawn` with `EINVAL` since
 * Node's CVE-2024-27980 fix).
 */
export function needsWindowsBatchShell(
  command: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  return platform === 'win32' && /\.(cmd|bat)$/i.test(command)
}

/** Converts platform path separators to `/` for uniform matching. */
function toPosix(value: string): string {
  return value.replaceAll('\\', '/')
}

/** Returns the final path segment of a POSIX-normalized path. */
function posixBasename(value: string): string {
  const trimmed = value.replace(/\/+$/, '')
  const index = trimmed.lastIndexOf('/')
  return index === -1 ? trimmed : trimmed.slice(index + 1)
}

/** Resolves symlinks with `realpathFn`, falling back to `path` on error. */
function safeRealpath(
  path: string,
  realpathFn: (target: string) => string
): string {
  try {
    return realpathFn(path)
  } catch {
    return path
  }
}

/** Returns `true` when a POSIX-normalized path lives inside a Homebrew prefix. */
function isHomebrewPath(realExec: string, env: Env): boolean {
  if (
    realExec.startsWith('/opt/homebrew/') ||
    realExec.startsWith('/usr/local/Cellar/') ||
    /(^|\/)\.?linuxbrew(\/|$)/.test(realExec) ||
    /(^|\/)Cellar\//.test(realExec)
  ) {
    return true
  }
  const prefix = env.HOMEBREW_PREFIX?.trim()
  if (prefix) {
    const normalized = toPosix(prefix).replace(/\/+$/, '')
    if (
      normalized.length > 0 &&
      (realExec === normalized || realExec.startsWith(`${normalized}/`))
    ) {
      return true
    }
  }
  return false
}

/** Detects which package manager owns a Node/Bun script invocation. */
function detectPackageManager(
  paths: string[],
  execBase: string,
  env: Env
): PackageManager {
  for (const candidate of paths) {
    if (/(^|\/)(\.?pnpm|pnpm-global)(\/|$)/.test(candidate)) {
      return 'pnpm'
    }
    if (/(^|\/)\.?yarn(\/|$)/.test(candidate)) {
      return 'yarn'
    }
    if (/(^|\/)(\.bun|bunx-[^/]+)(\/|$)/.test(candidate)) {
      return 'bun'
    }
    if (/(^|\/)_npx(\/|$)/.test(candidate)) {
      return 'npm'
    }
  }
  const userAgent = env.npm_config_user_agent ?? ''
  if (userAgent.startsWith('pnpm/')) {
    return 'pnpm'
  }
  if (userAgent.startsWith('yarn/')) {
    return 'yarn'
  }
  if (userAgent.startsWith('bun/') || execBase === 'bun') {
    return 'bun'
  }
  return 'npm'
}

/**
 * Detects how the running CLI was installed (`homebrew`, `standalone`,
 * `ephemeral`, or `npm`) so update notices and `upgrade` never fight a
 * package manager.
 *
 * @see https://github.com/hugomrdias/agents/blob/main/packages/clipact/README.md#updates
 */
export function detectInstallMethod(
  options: {
    execPath?: string
    argv1?: string
    env?: Env
    cwd?: string
    realpathSync?: (path: string) => string
  } = {}
): DetectedInstall {
  const execPath = options.execPath ?? process.execPath
  const argv1 = 'argv1' in options ? options.argv1 : process.argv[1]
  const env = options.env ?? process.env
  const realpathFn = options.realpathSync ?? fsRealpathSync

  const normExec = toPosix(execPath)
  const realExec = toPosix(safeRealpath(execPath, realpathFn))
  const execBase = posixBasename(normExec)
    .toLowerCase()
    .replace(/\.exe$/, '')
  const normArgv1 = argv1 ? toPosix(argv1) : ''
  const realScript = argv1 ? toPosix(safeRealpath(argv1, realpathFn)) : ''
  const isBunFs =
    normArgv1.startsWith('/$bunfs/') || /^[a-z]:\/~bun\//i.test(normArgv1)
  const argv1PointsToScript =
    normArgv1.length > 0 &&
    normArgv1 !== normExec &&
    realScript !== realExec &&
    (SCRIPT_PATH_RE.test(normArgv1) || SCRIPT_PATH_RE.test(realScript))
  const isCompiled =
    isBunFs ||
    (execBase.length > 0 && !isRuntimeBinary(execBase) && !argv1PointsToScript)

  if (isCompiled) {
    return {
      installMethod: isHomebrewPath(realExec, env) ? 'homebrew' : 'standalone',
      isCompiled: true,
    }
  }

  const paths = [normArgv1, realScript].filter(Boolean)
  const ephemeralPath = paths.some((candidate) =>
    /(^|\/)(_npx|dlx|dlx-[^/]+|bunx-[^/]+)(\/|$)/.test(candidate)
  )
  const ephemeralEnv =
    env.npm_command === 'exec' || env.npm_lifecycle_event === 'npx'
  const packageManager = detectPackageManager(paths, execBase, env)

  if (ephemeralPath || ephemeralEnv) {
    return {
      installMethod: 'ephemeral',
      packageManager,
      isCompiled: false,
    }
  }

  const cwd = options.cwd ?? safeCwd()
  const normCwd = cwd ? toPosix(safeRealpath(cwd, realpathFn)) : ''
  const isLocal = isLocalInstall(paths, normCwd, env, [normExec, realExec])

  return {
    installMethod: 'npm',
    packageManager,
    ...(isLocal ? { isLocal: true } : {}),
    isCompiled: false,
  }
}

/** Returns `process.cwd()` or an empty string if the working directory was removed. */
function safeCwd(): string {
  try {
    return process.cwd()
  } catch {
    return ''
  }
}

/**
 * Resolves `argv1` from `runtime` when explicitly present (preserving an
 * explicit `undefined`), otherwise falls back to `process.argv[1]`.
 */
function resolveArgv1(runtime?: UpdateRuntime): string | undefined {
  return runtime && 'argv1' in runtime ? runtime.argv1 : process.argv[1]
}

/**
 * Runs {@link detectInstallMethod} with `env` and any overrides on `runtime`,
 * resolving `argv1` via {@link resolveArgv1}.
 */
function detectInstallFromRuntime(
  env: Env,
  runtime?: UpdateRuntime
): DetectedInstall {
  return detectInstallMethod({
    execPath: runtime?.execPath,
    argv1: resolveArgv1(runtime),
    env,
    cwd: runtime?.cwd,
    realpathSync: runtime?.realpathSync,
  })
}

/**
 * Synchronously reads `<dir>/update-check.json`. Returns `undefined` when the
 * folder or file is missing, unreadable, or corrupt. Never throws.
 */
export function readUpdateCacheSync(
  dir: string | undefined
): UpdateCache | undefined {
  if (!dir) {
    return undefined
  }
  try {
    const text = readFileSync(join(dir, UPDATE_CACHE_FILE), 'utf8')
    const raw = JSON.parse(text) as Record<string, unknown>
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return undefined
    }
    if (typeof raw.lastAttemptedAt !== 'string') {
      return undefined
    }
    return {
      lastAttemptedAt: raw.lastAttemptedAt,
      ...(typeof raw.latestVersion === 'string' &&
      isValidSemver(raw.latestVersion)
        ? { latestVersion: normalizeVersion(raw.latestVersion) }
        : {}),
      ...(typeof raw.lastSuccessfulAt === 'string'
        ? { lastSuccessfulAt: raw.lastSuccessfulAt }
        : {}),
    }
  } catch {
    return undefined
  }
}

/**
 * Returns `true` when enough time has passed since `lastAttemptedAt` (or no
 * attempt is recorded) to spawn a refresh check. Throttles on
 * `lastAttemptedAt`, not `lastSuccessfulAt`, so offline machines wait the full
 * interval before trying again.
 */
export function shouldRefresh(
  cache: UpdateCache | undefined,
  intervalMs: number = DEFAULT_UPDATE_INTERVAL_MS,
  now: number = Date.now()
): boolean {
  if (!cache?.lastAttemptedAt) {
    return true
  }
  const attempted = Date.parse(cache.lastAttemptedAt)
  if (Number.isNaN(attempted)) {
    return true
  }
  return now - attempted >= intervalMs
}

/** Atomically writes `<dir>/update-check.json` via a same-directory temp file and rename. */
export async function writeUpdateCacheAtomic(
  dir: string,
  cache: UpdateCache
): Promise<void> {
  await ensureDir(dir)
  const target = join(dir, UPDATE_CACHE_FILE)
  const tmp = join(
    dir,
    `.${UPDATE_CACHE_FILE}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  )
  try {
    await writeFile(tmp, `${JSON.stringify(cache, null, 2)}\n`, { mode: 0o600 })
    await rename(tmp, target)
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined)
    throw error
  }
}

/**
 * Runs `work` while holding `<dir>/update-check.lock`. Recovers locks older
 * than `staleMs` (default 60 seconds). Returns `false` if another worker holds
 * a fresh lock.
 */
export async function withUpdateLock(
  dir: string,
  work: () => Promise<void>,
  options: { now?: () => number; staleMs?: number } = {}
): Promise<boolean> {
  const now = options.now ?? Date.now
  const staleMs = options.staleMs ?? UPDATE_STALE_LOCK_MS
  await ensureDir(dir)
  const lockPath = join(dir, UPDATE_LOCK_FILE)

  const tryCreate = async (): Promise<boolean> => {
    try {
      await writeFile(lockPath, `${process.pid}\n`, {
        flag: 'wx',
        mode: 0o600,
      })
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        return false
      }
      throw error
    }
  }

  let acquired = await tryCreate()
  if (!acquired) {
    try {
      const info = await stat(lockPath)
      if (now() - info.mtimeMs >= staleMs) {
        await rm(lockPath, { force: true }).catch(() => undefined)
        acquired = await tryCreate()
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        acquired = await tryCreate()
      } else {
        throw error
      }
    }
  }
  if (!acquired) {
    return false
  }
  try {
    await work()
    return true
  } finally {
    await rm(lockPath, { force: true }).catch(() => undefined)
  }
}

/** Fetches and parses a release manifest JSON (`latest.json`). */
export async function fetchManifest(
  manifestUrl: string,
  options: {
    signal?: AbortSignal
    timeoutMs?: number
    fetch?: typeof globalThis.fetch
  } = {}
): Promise<ReleaseManifest> {
  const fetchFn = options.fetch ?? globalThis.fetch
  const timeout = AbortSignal.timeout(
    options.timeoutMs ?? UPDATE_FETCH_TIMEOUT_MS
  )
  const signal = options.signal
    ? AbortSignal.any([options.signal, timeout])
    : timeout
  const response = await fetchFn(manifestUrl, {
    headers: { accept: 'application/json' },
    signal,
  })
  if (!response.ok) {
    throw new Error(
      `Manifest request failed with status ${response.status} (${manifestUrl})`
    )
  }
  const data = (await response.json()) as Record<string, unknown>
  if (
    !data ||
    typeof data !== 'object' ||
    Array.isArray(data) ||
    typeof data.version !== 'string' ||
    !isValidSemver(data.version)
  ) {
    throw new Error(`Invalid release manifest from ${manifestUrl}`)
  }
  return {
    ...(data as unknown as ReleaseManifest),
    version: normalizeVersion(data.version),
  }
}

/**
 * Fetches the latest version string from `manifestUrl` (preferred when
 * configured, so update notices follow release-pipeline ordering) or from the
 * npm registry when only `npm` is configured.
 */
export async function fetchLatestVersion(
  update: UpdateOptions,
  options: {
    signal?: AbortSignal
    timeoutMs?: number
    fetch?: typeof globalThis.fetch
  } = {}
): Promise<string | undefined> {
  const fetchFn = options.fetch ?? globalThis.fetch
  if (update.manifestUrl) {
    const manifest = await fetchManifest(update.manifestUrl, options)
    return manifest.version
  }
  if (update.npm) {
    const timeout = AbortSignal.timeout(
      options.timeoutMs ?? UPDATE_FETCH_TIMEOUT_MS
    )
    const signal = options.signal
      ? AbortSignal.any([options.signal, timeout])
      : timeout
    const url = `https://registry.npmjs.org/${encodeURIComponent(update.npm)}/latest`
    const response = await fetchFn(url, {
      headers: { accept: 'application/json' },
      signal,
    })
    if (!response.ok) {
      throw new Error(
        `npm registry request failed with status ${response.status}`
      )
    }
    const data = (await response.json()) as { version?: unknown }
    if (typeof data?.version === 'string' && isValidSemver(data.version)) {
      return normalizeVersion(data.version)
    }
  }
  return undefined
}

/**
 * Runs the background update-check worker: acquires the lockfile, records
 * `lastAttemptedAt`, fetches the latest version with a short timeout, and
 * atomically writes `<dir>/update-check.json`. Silently ignores all errors.
 */
export async function runUpdateWorker(
  cli: CliOptions,
  envPrefix: string,
  env: Env,
  runtime: UpdateRuntime = {}
): Promise<void> {
  const update = cli.update
  if (!update) {
    return
  }
  await cleanupStaleStandaloneBackup(env, runtime)
  const dir = resolveDir(
    cli.name,
    frameworkVariables(envPrefix).config,
    env,
    runtime.platform
  ).dir
  if (!dir) {
    return
  }
  const now = runtime.now ?? Date.now
  const intervalMs = update.intervalMs ?? DEFAULT_UPDATE_INTERVAL_MS
  if (!shouldRefresh(readUpdateCacheSync(dir), intervalMs, now())) {
    return
  }
  try {
    await withUpdateLock(
      dir,
      async () => {
        const existing = readUpdateCacheSync(dir)
        if (!shouldRefresh(existing, intervalMs, now())) {
          return
        }
        const attemptedAt = new Date(now()).toISOString()
        await writeUpdateCacheAtomic(dir, {
          ...(existing?.latestVersion
            ? { latestVersion: existing.latestVersion }
            : {}),
          ...(existing?.lastSuccessfulAt
            ? { lastSuccessfulAt: existing.lastSuccessfulAt }
            : {}),
          lastAttemptedAt: attemptedAt,
        })
        const latestVersion = await fetchLatestVersion(update, {
          timeoutMs: UPDATE_FETCH_TIMEOUT_MS,
          fetch: runtime.fetch,
        })
        if (latestVersion) {
          await writeUpdateCacheAtomic(dir, {
            latestVersion,
            lastAttemptedAt: attemptedAt,
            lastSuccessfulAt: new Date(now()).toISOString(),
          })
        }
      },
      { now }
    )
  } catch {
    // Background update checks never fail loudly.
  }
}

/** Returns `process.execArgv` entries safe to forward to a detached Node worker. */
function safeExecArgv(): string[] {
  return process.execArgv.filter(
    (arg) =>
      !arg.startsWith('--inspect') &&
      !arg.startsWith('--debug') &&
      !arg.startsWith('--test')
  )
}

/**
 * Spawns a detached, unref'd self-worker using {@link INTERNAL_UPDATE_CHECK_ENV}.
 * Works identically under Node and inside single-file compiled executables.
 */
export function spawnUpdateWorker(
  env: Env,
  install: DetectedInstall,
  runtime: UpdateRuntime = {}
): void {
  if (runtime.spawnWorker) {
    runtime.spawnWorker(env, install)
    return
  }
  const execPath = runtime.execPath ?? process.execPath
  const argv1 = resolveArgv1(runtime)
  const args = install.isCompiled
    ? []
    : argv1
      ? [...safeExecArgv(), argv1]
      : undefined
  if (!args) {
    return
  }
  try {
    const child = spawn(execPath, args, {
      env: { ...env, [INTERNAL_UPDATE_CHECK_ENV]: '1' },
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    })
    child.on('error', () => undefined)
    child.unref()
  } catch {
    // Spawning failures never affect the user's command.
  }
}

/**
 * Evaluates whether update checks and `stderr` notices must be suppressed for
 * the current invocation.
 */
export function checkUpdateSuppression(params: {
  env: Env
  envPrefix: string
  mode: Mode
  stderrIsTTY: boolean
  updateCheckEnabled: boolean
  excludedCommand: boolean
}): UpdateSuppression {
  const {
    env,
    envPrefix,
    mode,
    stderrIsTTY,
    updateCheckEnabled,
    excludedCommand,
  } = params
  if (isSet(env.NO_UPDATE_NOTIFIER)) {
    return { suppressed: true, disabledBy: 'NO_UPDATE_NOTIFIER' }
  }
  const prefixVar = frameworkVariables(envPrefix).noUpdateNotifier
  if (isSet(env[prefixVar])) {
    return { suppressed: true, disabledBy: prefixVar }
  }
  if (isSet(env.CI)) {
    return { suppressed: true, disabledBy: 'CI' }
  }
  if (
    !updateCheckEnabled ||
    mode.format !== 'human' ||
    mode.agent ||
    !stderrIsTTY ||
    excludedCommand
  ) {
    return { suppressed: true }
  }
  return { suppressed: false }
}

/** Returns the package-manager upgrade command string for `npm` installs. */
export function packageManagerCommand(
  pm: PackageManager,
  pkg: string,
  version: string,
  local = false
): { bin: string; args: string[]; display: string } {
  const spec = `${pkg}@${version}`
  if (local) {
    const map: Record<PackageManager, [string, string[]]> = {
      npm: ['npm', ['install', spec]],
      pnpm: ['pnpm', ['add', spec]],
      yarn: ['yarn', ['add', spec]],
      bun: ['bun', ['add', spec]],
    }
    const [bin, args] = map[pm]
    return { bin, args, display: [bin, ...args].join(' ') }
  }
  const map: Record<PackageManager, [string, string[]]> = {
    npm: ['npm', ['install', '--global', spec]],
    pnpm: ['pnpm', ['add', '--global', spec]],
    yarn: ['yarn', ['global', 'add', spec]],
    bun: ['bun', ['add', '--global', spec]],
  }
  const [bin, args] = map[pm]
  return { bin, args, display: [bin, ...args].join(' ') }
}

/** Returns the ephemeral runner command string (`npx`, `pnpm dlx`, `yarn dlx`, `bunx`). */
export function ephemeralCommand(
  pm: PackageManager,
  pkg: string,
  version = 'latest'
): string {
  const spec = `${pkg}@${version}`
  switch (pm) {
    case 'pnpm':
      return `pnpm dlx ${spec}`
    case 'yarn':
      return `yarn dlx ${spec}`
    case 'bun':
      return `bunx ${spec}`
    default:
      return `npx ${spec}`
  }
}

/** Formats the 1-line `stderr` update notice tailored to the detected install method. */
export function formatUpdateNotice(
  cli: CliOptions,
  update: UpdateOptions,
  install: DetectedInstall,
  latestVersion: string
): string {
  const header = `${cli.name}: update available (${cli.version} -> ${latestVersion})`
  if (install.installMethod === 'homebrew') {
    const formula = update.homebrew ?? cli.name
    return `${header}; run "brew upgrade ${formula}" to update.`
  }
  if (install.installMethod === 'standalone') {
    if (update.command !== false) {
      const cmd = update.command ?? 'upgrade'
      return `${header}; run "${cli.name} ${cmd}" to update.`
    }
    return `${header}.`
  }
  if (install.installMethod === 'ephemeral') {
    if (update.npm) {
      const cmd = ephemeralCommand(install.packageManager ?? 'npm', update.npm)
      return `${header}; run "${cmd}" for the latest version.`
    }
    return `${header}.`
  }
  if (update.npm) {
    const { display } = packageManagerCommand(
      install.packageManager ?? 'npm',
      update.npm,
      'latest',
      install.isLocal
    )
    return `${header}; run "${display}" to update.`
  }
  return `${header}.`
}

/**
 * Resolves the {@link UpdateStatus} returned by `ctx.update()`. Reads the
 * local cache synchronously and never uses the network or throws.
 */
export function resolveUpdateStatus(params: {
  cli: CliOptions
  envPrefix: string
  env: Env
  mode: Mode
  stderrIsTTY: boolean
  dir: string | undefined
  cache?: UpdateCache | undefined
  cacheLoaded?: boolean
  runtime?: UpdateRuntime
}): UpdateStatus {
  const { cli, envPrefix, env, mode, stderrIsTTY, dir, runtime } = params
  const install = detectInstallFromRuntime(env, runtime)
  const cache = params.cacheLoaded ? params.cache : readUpdateCacheSync(dir)
  const latestVersion = cache?.latestVersion
  const updateAvailable =
    latestVersion !== undefined && isNewerVersion(latestVersion, cli.version)
  const suppression = checkUpdateSuppression({
    env,
    envPrefix,
    mode,
    stderrIsTTY,
    updateCheckEnabled: Boolean(cli.update),
    excludedCommand: false,
  })
  return {
    version: cli.version,
    installMethod: install.installMethod,
    ...(install.packageManager
      ? { packageManager: install.packageManager }
      : {}),
    updateAvailable,
    ...(latestVersion ? { latestVersion } : {}),
    ...(cache?.lastAttemptedAt
      ? { lastAttemptedAt: cache.lastAttemptedAt }
      : {}),
    ...(cache?.lastSuccessfulAt
      ? { lastSuccessfulAt: cache.lastSuccessfulAt }
      : {}),
    notifierDisabled: !cli.update || suppression.suppressed,
    ...(suppression.disabledBy ? { disabledBy: suppression.disabledBy } : {}),
  }
}

/**
 * Prints the 1-line `stderr` notice (when a newer version is cached) and
 * spawns the detached self-worker (when the cache is due for refresh).
 */
export async function finishUpdateCheck(params: {
  cli: CliOptions
  envPrefix: string
  env: Env
  mode: Mode
  stderrIsTTY: boolean
  dir: string | undefined
  session: Session
  updateCheckEnabled: boolean
  excludedCommand: boolean
  cache?: UpdateCache | undefined
  cacheLoaded?: boolean
  runtime?: UpdateRuntime
}): Promise<void> {
  const {
    cli,
    envPrefix,
    env,
    mode,
    stderrIsTTY,
    dir,
    session,
    updateCheckEnabled,
    excludedCommand,
    runtime,
  } = params
  const update = cli.update
  if (!update) {
    return
  }
  const suppression = checkUpdateSuppression({
    env,
    envPrefix,
    mode,
    stderrIsTTY,
    updateCheckEnabled,
    excludedCommand,
  })
  if (suppression.suppressed) {
    return
  }
  const install = detectInstallFromRuntime(env, runtime)
  const cache = params.cacheLoaded ? params.cache : readUpdateCacheSync(dir)
  if (
    cache?.latestVersion &&
    isNewerVersion(cache.latestVersion, cli.version)
  ) {
    session.log(formatUpdateNotice(cli, update, install, cache.latestVersion))
    await session.flush()
  }
  const now = (runtime?.now ?? Date.now)()
  const intervalMs = update.intervalMs ?? DEFAULT_UPDATE_INTERVAL_MS
  if (
    dir &&
    !isSet(env.CODEX_SANDBOX_NETWORK_DISABLED) &&
    shouldRefresh(cache, intervalMs, now)
  ) {
    spawnUpdateWorker(env, install, runtime)
  }
}

/**
 * Builds the `spawn` invocation for `defaultExecCommand`. When `command` is a
 * Windows `.cmd` or `.bat` wrapper, joins arguments into the command string
 * with an empty `args` array and `shell: true` so Node 24+ neither fails with
 * `EINVAL` nor emits `DEP0190`.
 */
export function buildExecSpawn(
  command: string,
  args: string[],
  platform: NodeJS.Platform = process.platform
): { command: string; args: string[]; shell: boolean } {
  if (!needsWindowsBatchShell(command, platform)) {
    return { command, args, shell: false }
  }
  const quoted = [command, ...args].map((part) =>
    /\s/.test(part) ? `"${part.replaceAll('"', '\\"')}"` : part
  )
  return { command: quoted.join(' '), args: [], shell: true }
}

/** Runs an external command and captures stdout/stderr without polluting the CLI's stdout. */
function defaultExecCommand(
  command: string,
  args: string[],
  options: { env: Env; signal?: AbortSignal }
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const spec = buildExecSpawn(command, args)
    const child = spawn(spec.command, spec.args, {
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      signal: options.signal,
      ...(spec.shell ? { shell: true } : {}),
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk
    })
    child.on('error', reject)
    child.on('close', (exitCode) => resolve({ exitCode, stdout, stderr }))
  })
}

/** Resolves the platform asset entry from a release manifest. */
function platformAsset(
  manifest: ReleaseManifest,
  targetVersion: string,
  platform: NodeJS.Platform,
  arch: string
): { asset: ReleaseAsset | undefined; platformKey: string } {
  const platformKey = `${platform === 'win32' ? 'windows' : platform}-${arch}`
  const fallbackKey = `${platform}-${arch}`
  let platforms: Record<string, ReleaseAsset> | undefined
  if (manifest.versions?.[targetVersion]?.platforms) {
    platforms = manifest.versions[targetVersion].platforms
  } else if (manifest.version === targetVersion) {
    platforms = manifest.platforms
  }
  const asset = platforms?.[platformKey] ?? platforms?.[fallbackKey]
  return { asset, platformKey }
}

/** Parses `{ data: ... }` JSON from a subprocess stdout, returning `undefined` on error. */
function parseJsonData<T>(stdout: string): T | undefined {
  try {
    const parsed = JSON.parse(stdout.trim()) as { data?: T }
    return parsed?.data
  } catch {
    return undefined
  }
}

/** Invokes a binary, falling back to `fallback` when the primary binary is `ENOENT`. */
async function execBinary(params: {
  binary: { command: string; prefixArgs: string[] }
  fallback?: { command: string; prefixArgs: string[] }
  args: string[]
  env: Env
  signal?: AbortSignal
  exec: NonNullable<UpdateRuntime['execCommand']>
}): Promise<CommandResult> {
  const { binary, fallback, args, env, signal, exec } = params
  try {
    return await exec(binary.command, [...binary.prefixArgs, ...args], {
      env,
      signal,
    })
  } catch (error) {
    if (
      fallback &&
      (error as NodeJS.ErrnoException).code === 'ENOENT' &&
      !signal?.aborted
    ) {
      return await exec(fallback.command, [...fallback.prefixArgs, ...args], {
        env,
        signal,
      })
    }
    throw error
  }
}

/**
 * Invokes the newly installed binary to refresh already-installed, managed,
 * unedited (`stale`) global skill copies without creating targets the user
 * never installed and without failing the upgrade on conflicts.
 */
async function refreshGlobalSkills(params: {
  cli: CliOptions
  binary: { command: string; prefixArgs: string[] }
  fallback?: { command: string; prefixArgs: string[] }
  env: Env
  signal?: AbortSignal
  exec: NonNullable<UpdateRuntime['execCommand']>
}): Promise<{ skills: UpgradedSkill[]; next: Next[] }> {
  const { cli, binary, fallback, env, signal, exec } = params
  const childEnv: Env = {
    ...env,
    NO_UPDATE_NOTIFIER: '1',
    DO_NOT_TRACK: '1',
  }
  const runChild = async (args: string[]): Promise<CommandResult> => {
    const timeout = AbortSignal.timeout(SKILL_REFRESH_TIMEOUT_MS)
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
    return await execBinary({
      binary,
      fallback,
      args,
      env: childEnv,
      signal: combined,
      exec,
    })
  }

  let statusRes: CommandResult
  try {
    statusRes = await runChild([
      'skills',
      'status',
      '--scope',
      'global',
      '--json',
    ])
  } catch {
    return {
      skills: [],
      next: [
        {
          by: 'agent',
          command: `${cli.name} skills status --scope global`,
          description: 'Check whether global agent skills need an update',
        },
      ],
    }
  }
  const statusData =
    statusRes.exitCode === 0
      ? parseJsonData<{ skills?: CopyStatus[] }>(statusRes.stdout)
      : undefined
  const copies = statusData?.skills
  if (!Array.isArray(copies)) {
    return { skills: [], next: [] }
  }

  const results: UpgradedSkill[] = []
  const next: Next[] = []

  for (const target of TARGETS) {
    const group = copies.filter((copy) => copy.target === target)
    if (
      group.length === 0 ||
      group.every((copy) => copy.status === 'missing')
    ) {
      continue
    }
    const conflicts = group.filter(
      (
        copy
      ): copy is CopyStatus & { status: 'edited' | 'unmanaged' | 'symlink' } =>
        copy.status === 'edited' ||
        copy.status === 'unmanaged' ||
        copy.status === 'symlink'
    )
    const stale = group.filter((copy) => copy.status === 'stale')
    const current = group.filter((copy) => copy.status === 'current')

    for (const copy of current) {
      results.push({
        name: copy.name,
        target: copy.target,
        path: copy.path,
        action: 'unchanged',
      })
    }
    for (const copy of conflicts) {
      results.push({
        name: copy.name,
        target: copy.target,
        path: copy.path,
        action: 'skipped',
        reason: copy.status,
      })
    }

    if (conflicts.length > 0) {
      for (const copy of stale) {
        results.push({
          name: copy.name,
          target: copy.target,
          path: copy.path,
          action: 'skipped',
          reason: conflicts[0]?.status,
        })
      }
      const hasNonSymlink = conflicts.some((copy) => copy.status !== 'symlink')
      if (hasNonSymlink) {
        next.push(
          {
            by: 'user',
            description: `Approve replacing skipped global "${target}" skill copies (edited or unmanaged), discarding local changes`,
          },
          {
            by: 'agent',
            command: `${cli.name} skills install --scope global --target ${target} --force`,
            description: 'Run after the user agrees',
          }
        )
      } else {
        next.push({
          by: 'agent',
          command: `${cli.name} skills status --scope global`,
          description: `Inspect symlinked global "${target}" skill copies`,
        })
      }
      continue
    }

    if (stale.length === 0) {
      continue
    }

    try {
      const installRes = await runChild([
        'skills',
        'install',
        '--scope',
        'global',
        '--target',
        target,
        '--json',
      ])
      const installed =
        installRes.exitCode === 0
          ? parseJsonData<{
              skills?: {
                name: string
                target: Target
                path: string
                action: 'installed' | 'updated' | 'unchanged'
              }[]
            }>(installRes.stdout)?.skills
          : undefined
      if (Array.isArray(installed)) {
        const installedByName = new Map(
          installed.map((item) => [item.name, item])
        )
        for (const copy of stale) {
          const item = installedByName.get(copy.name)
          results.push({
            name: copy.name,
            target: copy.target,
            path: copy.path,
            action: item?.action === 'unchanged' ? 'unchanged' : 'updated',
          })
        }
      } else {
        for (const copy of stale) {
          results.push({
            name: copy.name,
            target: copy.target,
            path: copy.path,
            action: 'skipped',
          })
        }
        next.push({
          by: 'agent',
          command: `${cli.name} skills install --scope global --target ${target}`,
          description: `Update global "${target}" skills`,
        })
      }
    } catch {
      for (const copy of stale) {
        results.push({
          name: copy.name,
          target: copy.target,
          path: copy.path,
          action: 'skipped',
        })
      }
      next.push({
        by: 'agent',
        command: `${cli.name} skills install --scope global --target ${target}`,
        description: `Update global "${target}" skills`,
      })
    }
  }

  return { skills: results, next }
}

/**
 * Checks whether the current working directory has stale project skills and
 * returns a `next` step pointing to `<cli> skills install`, without modifying
 * any project files.
 */
async function staleProjectNext(params: {
  cli: CliOptions
  binary?: { command: string; prefixArgs: string[] }
  fallback?: { command: string; prefixArgs: string[] }
  env: Env
  signal?: AbortSignal
  exec: NonNullable<UpdateRuntime['execCommand']>
}): Promise<Next | undefined> {
  const { cli, binary, fallback, env, signal, exec } = params
  if (!cli.skills) {
    return undefined
  }
  if (binary) {
    try {
      const timeout = AbortSignal.timeout(SKILL_REFRESH_TIMEOUT_MS)
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
      const res = await execBinary({
        binary,
        fallback,
        args: ['skills', 'status', '--scope', 'project', '--json'],
        env: { ...env, NO_UPDATE_NOTIFIER: '1', DO_NOT_TRACK: '1' },
        signal: combined,
        exec,
      })
      const skills =
        res.exitCode === 0
          ? parseJsonData<{ skills?: CopyStatus[] }>(res.stdout)?.skills
          : undefined
      if (Array.isArray(skills)) {
        return skills.some((copy) => copy.status === 'stale')
          ? {
              by: 'agent',
              command: `${cli.name} skills install`,
              description: 'Update the stale project skills in this directory',
            }
          : undefined
      }
    } catch {
      // Fall back to checking local manifests below.
    }
  }
  try {
    const { hasStaleProjectSkills } = await import('./skills.run.ts')
    if (await hasStaleProjectSkills(cli, skillsPath(cli.skills))) {
      return {
        by: 'agent',
        command: `${cli.name} skills install`,
        description: 'Update the stale project skills in this directory',
      }
    }
  } catch {
    // Ignore errors when probing optional project skills.
  }
  return undefined
}

/** Updates `<dir>/update-check.json` after a successful upgrade or manifest fetch. */
async function touchCache(
  dir: string | undefined,
  latestVersion: string,
  now: () => number
): Promise<void> {
  if (!dir || !isValidSemver(latestVersion)) {
    return
  }
  const timestamp = new Date(now()).toISOString()
  try {
    await writeUpdateCacheAtomic(dir, {
      latestVersion: normalizeVersion(latestVersion),
      lastAttemptedAt: timestamp,
      lastSuccessfulAt: timestamp,
    })
  } catch {
    // Cache writes never fail an upgrade.
  }
}

/**
 * Replaces a Windows standalone executable in place using the rename-aside
 * pattern: writes the verified binary to `tmpPath`, removes any stale `.old`
 * backup (falling back to a unique `<exe>.<pid>.<hex>.old` path when `.old`
 * is still locked by an earlier process), renames `targetPath` aside, moves
 * `tmpPath` into `targetPath`, rolls back on failure, and best-effort removes
 * the backup.
 */
async function swapStandaloneWindows(
  targetPath: string,
  tmpPath: string,
  bytes: Buffer,
  fs: StandaloneFs
): Promise<void> {
  let backupPath = standaloneBackupPath(targetPath)
  let movedAside = false
  try {
    await fs.writeFile(tmpPath, bytes)
    try {
      await fs.rm(backupPath, { force: true })
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code && LOCKED_FILE_CODES.has(code)) {
        backupPath = fallbackStandaloneBackupPath(targetPath)
      } else if (code !== 'ENOENT') {
        throw error
      }
    }
    try {
      await fs.rename(targetPath, backupPath)
      movedAside = true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error
      }
    }
    await fs.rename(tmpPath, targetPath)
  } catch (error) {
    let rollbackError: unknown
    if (movedAside) {
      try {
        await fs.rename(backupPath, targetPath)
      } catch (err) {
        rollbackError = err
      }
    }
    await fs.rm(tmpPath, { force: true }).catch(() => undefined)
    const detail = error instanceof Error ? error.message : String(error)
    const rollbackDetail = rollbackError
      ? ` Rollback from ${backupPath} also failed: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}.`
      : ''
    throw new CliError({
      code: 'upgrade_failed',
      message: `Could not replace ${targetPath}: ${detail}${rollbackDetail}`,
      cause: error,
    })
  }
  if (movedAside) {
    await tryRemoveBackupFile(backupPath, fs)
  }
}

/**
 * Downloads a standalone binary, verifies its SHA-256 checksum, and replaces
 * `targetPath` via a same-directory temp file and rename. On Windows
 * (`win32`), renames the running executable aside to `${targetPath}.old`
 * first, rolls back if moving the verified temp file into place fails, and
 * attempts best-effort cleanup of the backup.
 *
 * @see https://github.com/hugomrdias/agents/blob/main/packages/clipact/README.md#updates
 */
export async function replaceStandaloneBinary(params: {
  asset: ReleaseAsset
  targetPath: string
  platform?: NodeJS.Platform
  signal?: AbortSignal
  fetch?: typeof globalThis.fetch
  fs?: Partial<StandaloneFs>
  onPhase?: (phase: 'download' | 'verify' | 'install') => void
}): Promise<void> {
  const { asset, targetPath, signal, onPhase } = params
  const platform = params.platform ?? process.platform
  const fetchFn = params.fetch ?? globalThis.fetch
  const fs = resolveStandaloneFs(params.fs)
  if (!isAllowedUpdateUrl(asset.url)) {
    throw new CliError({
      code: 'upgrade_failed',
      message: `Release asset URL "${asset.url}" must use https: (http: is allowed only for loopback hosts).`,
      retryable: false,
    })
  }
  if (!SHA256_RE.test(asset.sha256)) {
    throw new CliError({
      code: 'upgrade_failed',
      message: `Invalid SHA-256 checksum in release manifest: "${asset.sha256}".`,
      retryable: false,
    })
  }
  onPhase?.('download')
  let response: Response
  try {
    response = await fetchFn(asset.url, { signal })
  } catch (error) {
    if (signal?.aborted) {
      throw signal.reason
    }
    throw new CliError({
      code: 'service_unavailable',
      message: `Could not download ${asset.url}: ${error instanceof Error ? error.message : String(error)}`,
      cause: error,
    })
  }
  if (!response.ok) {
    throw new CliError({
      code: 'upgrade_failed',
      message: `Download failed with HTTP ${response.status} for ${asset.url}.`,
    })
  }
  let bytes: Buffer
  try {
    bytes = Buffer.from(await response.arrayBuffer())
  } catch (error) {
    if (signal?.aborted) {
      throw signal.reason
    }
    throw new CliError({
      code: 'service_unavailable',
      message: `Could not download ${asset.url}: ${error instanceof Error ? error.message : String(error)}`,
      cause: error,
    })
  }
  onPhase?.('verify')
  const actual = createHash('sha256').update(bytes).digest('hex')
  const expected = asset.sha256.toLowerCase()
  if (actual !== expected) {
    throw new CliError({
      code: 'checksum_mismatch',
      message: `SHA-256 checksum mismatch for ${asset.url}: expected ${expected}, got ${actual}.`,
      retryable: false,
    })
  }
  if (signal?.aborted) {
    throw signal.reason
  }

  onPhase?.('install')
  const tmpPath = join(
    dirname(targetPath),
    `.${basename(targetPath)}.upgrade.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  )
  if (platform === 'win32') {
    await swapStandaloneWindows(targetPath, tmpPath, bytes, fs)
    return
  }

  let mode = 0o755
  try {
    const currentMode = (await fs.stat(targetPath)).mode & 0o777
    if (currentMode) {
      mode = currentMode | 0o100
    }
  } catch {
    // Use default 0o755 if stat fails.
  }
  try {
    await fs.writeFile(tmpPath, bytes, { mode })
    await fs.chmod(tmpPath, mode)
    await fs.rename(tmpPath, targetPath)
  } catch (error) {
    await fs.rm(tmpPath, { force: true }).catch(() => undefined)
    throw new CliError({
      code: 'upgrade_failed',
      message: `Could not replace ${targetPath}: ${error instanceof Error ? error.message : String(error)}`,
      cause: error,
    })
  }
}

/**
 * Creates the lazy `upgrade` command handler supporting `standalone`,
 * `homebrew`, `npm`, and `ephemeral` installations, `--dry-run`, optional
 * target version, and post-upgrade global skill refresh.
 *
 * @see https://github.com/hugomrdias/agents/blob/main/packages/clipact/README.md#updates
 */
export function upgradeHandler(
  cli: CliOptions,
  update: UpdateOptions,
  command: UpgradeCommand
): Handler {
  return defineHandler(command, async (ctx) => {
    const context = updateContexts.get(ctx)
    if (!context) {
      throw new TypeError('upgrade command needs a context from clipact')
    }
    const { env, dir, runtime } = context
    const execPath = runtime?.execPath ?? process.execPath
    const argv1 = resolveArgv1(runtime)
    const platform = runtime?.platform ?? process.platform
    const arch = runtime?.arch ?? process.arch
    const now = runtime?.now ?? Date.now
    const fetchFn = runtime?.fetch ?? globalThis.fetch
    const exec = runtime?.execCommand ?? defaultExecCommand

    let requestedVersion: string | undefined
    if (ctx.input.target !== undefined) {
      if (!isValidSemver(ctx.input.target)) {
        throw new CliError({
          code: 'invalid_input',
          message: `target: Expected a semantic version, such as 1.2.3.`,
          retryable: false,
          details: [
            {
              path: 'target',
              message: 'Expected a semantic version, such as 1.2.3',
            },
          ],
        })
      }
      requestedVersion = normalizeVersion(ctx.input.target)
    }

    const install = detectInstallFromRuntime(env, runtime)

    // 1. Ephemeral (npx / dlx): refuse with clear guidance.
    if (install.installMethod === 'ephemeral') {
      const pm = install.packageManager ?? 'npm'
      const cmd = update.npm
        ? ephemeralCommand(pm, update.npm, requestedVersion ?? 'latest')
        : undefined
      throw new CliError({
        code: 'upgrade_unsupported',
        message: `Cannot self-upgrade an ephemeral ${pm} run.${cmd ? ` Run "${cmd}" instead.` : ''}`,
        retryable: false,
        ...(cmd
          ? {
              next: [
                {
                  by: 'user',
                  command: cmd,
                  description: 'Run the target version directly',
                },
              ],
            }
          : {}),
      })
    }

    // 2. Homebrew: never mutate the Cellar.
    if (install.installMethod === 'homebrew') {
      let latestVersion: string | undefined = requestedVersion
      if (!latestVersion) {
        try {
          latestVersion = await fetchLatestVersion(update, {
            signal: ctx.signal,
            timeoutMs: UPGRADE_FETCH_TIMEOUT_MS,
            fetch: fetchFn,
          })
          if (latestVersion) {
            await touchCache(dir, latestVersion, now)
          }
        } catch {
          latestVersion = readUpdateCacheSync(dir)?.latestVersion
        }
      }
      const targetVersion = latestVersion ?? 'latest'
      const projectNext = await staleProjectNext({
        cli,
        env,
        signal: ctx.signal,
        exec,
      })
      if (
        !requestedVersion &&
        latestVersion &&
        !isNewerVersion(latestVersion, cli.version)
      ) {
        return ctx.ok(
          {
            status: 'up_to_date',
            installMethod: 'homebrew',
            currentVersion: cli.version,
            targetVersion: latestVersion,
          },
          projectNext ? { next: [projectNext] } : undefined
        )
      }
      const formula = update.homebrew ?? cli.name
      const brewCmd = `brew upgrade ${formula}`
      const next: Next[] = [
        {
          by: 'user',
          command: brewCmd,
          description: 'Upgrade using Homebrew',
        },
        ...(projectNext ? [projectNext] : []),
      ]
      return ctx.ok(
        {
          status: ctx.dryRun ? 'dry_run' : 'manual',
          installMethod: 'homebrew',
          currentVersion: cli.version,
          targetVersion,
          command: brewCmd,
        },
        { next }
      )
    }

    // 3. npm / pnpm / yarn / bun.
    if (install.installMethod === 'npm') {
      if (!update.npm) {
        throw new CliError({
          code: 'upgrade_unsupported',
          message: 'npm upgrades are not configured for this CLI.',
          retryable: false,
        })
      }
      const pm = install.packageManager ?? 'npm'
      let targetVersion = requestedVersion
      if (!targetVersion) {
        try {
          targetVersion = await fetchLatestVersion(update, {
            signal: ctx.signal,
            timeoutMs: UPGRADE_FETCH_TIMEOUT_MS,
            fetch: fetchFn,
          })
        } catch (error) {
          if (ctx.signal.aborted) {
            throw ctx.signal.reason
          }
          throw new CliError({
            code: 'service_unavailable',
            message: `Could not check the latest release: ${error instanceof Error ? error.message : String(error)}`,
            cause: error,
          })
        }
        if (!targetVersion) {
          throw new CliError({
            code: 'upgrade_failed',
            message: 'Could not determine the latest release version.',
          })
        }
        await touchCache(dir, targetVersion, now)
      }
      if (!requestedVersion && !isNewerVersion(targetVersion, cli.version)) {
        const projectNext = await staleProjectNext({
          cli,
          env,
          signal: ctx.signal,
          exec,
        })
        return ctx.ok(
          {
            status: 'up_to_date',
            installMethod: 'npm',
            packageManager: pm,
            currentVersion: cli.version,
            targetVersion,
          },
          projectNext ? { next: [projectNext] } : undefined
        )
      }

      const pmCmd = packageManagerCommand(
        pm,
        update.npm,
        targetVersion,
        install.isLocal
      )

      if (ctx.dryRun) {
        return ctx.ok({
          status: 'dry_run',
          installMethod: 'npm',
          packageManager: pm,
          currentVersion: cli.version,
          targetVersion,
          command: pmCmd.display,
        })
      }

      // Never mutate a local project's package.json/lockfile automatically.
      if (install.isLocal) {
        const projectNext = await staleProjectNext({
          cli,
          env,
          signal: ctx.signal,
          exec,
        })
        return ctx.ok(
          {
            status: 'manual',
            installMethod: 'npm',
            packageManager: pm,
            currentVersion: cli.version,
            targetVersion,
            command: pmCmd.display,
          },
          {
            next: [
              {
                by: 'user',
                command: pmCmd.display,
                description: `Upgrade the local ${pm} dependency`,
              },
              ...(projectNext ? [projectNext] : []),
            ],
          }
        )
      }

      ctx.progress({ phase: 'upgrade', message: `Running ${pmCmd.display}` })
      const spawnBin = spawnPackageManagerBin(pm, platform)
      let result: CommandResult
      try {
        result = await exec(spawnBin, pmCmd.args, { env, signal: ctx.signal })
      } catch (error) {
        if (ctx.signal.aborted) {
          throw ctx.signal.reason
        }
        throw new CliError({
          code: 'upgrade_failed',
          message: `Failed to run "${pmCmd.display}": ${error instanceof Error ? error.message : String(error)}`,
          cause: error,
          next: [
            {
              by: 'user',
              command: pmCmd.display,
              description: 'Run the package manager upgrade manually',
            },
          ],
        })
      }
      if (result.exitCode !== 0) {
        const detail = (result.stderr || result.stdout).trim().split('\n')[0]
        throw new CliError({
          code: 'upgrade_failed',
          message: `Package manager exited with code ${result.exitCode ?? 'unknown'}: ${pmCmd.display}${detail ? ` (${detail})` : ''}.`,
          next: [
            {
              by: 'user',
              command: pmCmd.display,
              description: 'Run the package manager upgrade manually',
            },
          ],
        })
      }

      await touchCache(dir, targetVersion, now)
      const pathBinary = { command: cli.name, prefixArgs: [] }
      const newBinary = argv1
        ? { command: execPath, prefixArgs: [argv1] }
        : pathBinary
      const fallback = argv1 ? pathBinary : undefined
      const next: Next[] = []
      let skills: UpgradedSkill[] | undefined
      if (cli.skills) {
        ctx.progress({
          phase: 'skills',
          message: 'Refreshing installed global skills',
        })
        const refreshed = await refreshGlobalSkills({
          cli,
          binary: newBinary,
          fallback,
          env,
          signal: ctx.signal,
          exec,
        })
        if (refreshed.skills.length > 0) {
          skills = refreshed.skills
        }
        next.push(...refreshed.next)
        const projectNext = await staleProjectNext({
          cli,
          binary: newBinary,
          fallback,
          env,
          signal: ctx.signal,
          exec,
        })
        if (projectNext) {
          next.push(projectNext)
        }
      }
      return ctx.ok(
        {
          status: 'upgraded',
          installMethod: 'npm',
          packageManager: pm,
          currentVersion: cli.version,
          targetVersion,
          command: pmCmd.display,
          ...(skills ? { skills } : {}),
        },
        next.length > 0 ? { next } : undefined
      )
    }

    // 4. Standalone compiled executable.
    if (!update.manifestUrl) {
      throw new CliError({
        code: 'upgrade_unsupported',
        message:
          'Standalone self-upgrade requires update.manifestUrl to be configured.',
        retryable: false,
      })
    }

    ctx.progress({ phase: 'check', message: 'Fetching release manifest' })
    let manifest: ReleaseManifest
    try {
      manifest = await fetchManifest(update.manifestUrl, {
        signal: ctx.signal,
        timeoutMs: UPGRADE_FETCH_TIMEOUT_MS,
        fetch: fetchFn,
      })
    } catch (error) {
      if (ctx.signal.aborted) {
        throw ctx.signal.reason
      }
      throw new CliError({
        code: 'service_unavailable',
        message: `Could not fetch release manifest: ${error instanceof Error ? error.message : String(error)}`,
        cause: error,
      })
    }
    await touchCache(dir, manifest.version, now)

    const targetVersion = requestedVersion ?? manifest.version
    const targetPath = await resolveTargetPath(execPath, runtime)

    if (!requestedVersion && !isNewerVersion(targetVersion, cli.version)) {
      if (platform === 'win32' && !ctx.dryRun) {
        await cleanupStandaloneBackup(targetPath, { fs: runtime?.fs })
      }
      const projectNext = await staleProjectNext({
        cli,
        env,
        signal: ctx.signal,
        exec,
      })
      return ctx.ok(
        {
          status: 'up_to_date',
          installMethod: 'standalone',
          currentVersion: cli.version,
          targetVersion,
          path: targetPath,
        },
        projectNext ? { next: [projectNext] } : undefined
      )
    }

    const { asset, platformKey } = platformAsset(
      manifest,
      targetVersion,
      platform,
      arch
    )
    if (!asset) {
      throw new CliError({
        code: 'upgrade_unsupported',
        message: `No release asset for ${platformKey} at version ${targetVersion} in the release manifest.`,
        retryable: false,
      })
    }

    if (ctx.dryRun) {
      return ctx.ok({
        status: 'dry_run',
        installMethod: 'standalone',
        currentVersion: cli.version,
        targetVersion,
        path: targetPath,
      })
    }

    await replaceStandaloneBinary({
      asset,
      targetPath,
      platform,
      signal: ctx.signal,
      fetch: fetchFn,
      fs: runtime?.fs,
      onPhase: (phase) => {
        if (phase === 'download') {
          ctx.progress({
            phase,
            message: `Downloading ${cli.name} ${targetVersion}`,
          })
        } else if (phase === 'verify') {
          ctx.progress({ phase, message: 'Verifying SHA-256 checksum' })
        } else {
          ctx.progress({ phase, message: `Replacing ${targetPath}` })
        }
      },
    })

    const next: Next[] = []
    let skills: UpgradedSkill[] | undefined
    if (cli.skills) {
      ctx.progress({
        phase: 'skills',
        message: 'Refreshing installed global skills',
      })
      const newBinary = { command: targetPath, prefixArgs: [] }
      const refreshed = await refreshGlobalSkills({
        cli,
        binary: newBinary,
        env,
        signal: ctx.signal,
        exec,
      })
      if (refreshed.skills.length > 0) {
        skills = refreshed.skills
      }
      next.push(...refreshed.next)
      const projectNext = await staleProjectNext({
        cli,
        binary: newBinary,
        env,
        signal: ctx.signal,
        exec,
      })
      if (projectNext) {
        next.push(projectNext)
      }
    }

    const output: UpgradeOutput = {
      status: 'upgraded',
      installMethod: 'standalone',
      currentVersion: cli.version,
      targetVersion,
      path: targetPath,
      ...(skills ? { skills } : {}),
    }
    return ctx.ok(output, next.length > 0 ? { next } : undefined)
  })
}
