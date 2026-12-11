import type { Env } from './agent.ts'
import {
  type CliOptions,
  type Command,
  defineCommand,
  type Handler,
  type InstallMethod,
  type PackageManager,
  type UpdateOptions,
} from './define.ts'
import { fromJsonSchema, type JsonSchemaNode } from './json-schema.ts'
import type { UpdateRuntime } from './update.run.ts'

/** Internal environment variable that runs the detached update-check worker. */
export const INTERNAL_UPDATE_CHECK_ENV = 'CLIPACT_INTERNAL_UPDATE_CHECK'

/** Default interval between background update checks: 24 hours. */
export const DEFAULT_UPDATE_INTERVAL_MS = 24 * 60 * 60 * 1000

/** Cache file inside the CLI's folder holding the latest known release version. */
export const UPDATE_CACHE_FILE = 'update-check.json'

/** Lockfile guarding writes to {@link UPDATE_CACHE_FILE}. */
export const UPDATE_LOCK_FILE = 'update-check.lock'

/** Default timeout for background update checks (milliseconds). */
export const UPDATE_FETCH_TIMEOUT_MS = 3_000

/** Age after which an existing {@link UPDATE_LOCK_FILE} is treated as stale (milliseconds). */
export const UPDATE_STALE_LOCK_MS = 60_000

/**
 * The invocation details that the framework's `upgrade` handler needs, keyed
 * by handler context. Not exported from the package.
 */
export const updateContexts: WeakMap<object, UpdateContext> = new WeakMap()

/**
 * Optional runtime overrides attached to an {@link Io} instance by tests so
 * `cli.execute` can exercise every install method deterministically.
 */
export const updateRuntimes: WeakMap<object, UpdateRuntime> = new WeakMap()

/** What the `upgrade` handler needs from the invocation. */
export interface UpdateContext {
  env: Env
  envPrefix: string
  /** The CLI's folder, or `undefined` when there is none. */
  dir: string | undefined
  /** Runtime overrides used by tests. */
  runtime?: UpdateRuntime
}

/** Parsed SemVer 2.0.0 version components. */
export interface ParsedSemver {
  major: number
  minor: number
  patch: number
  prerelease: (string | number)[]
}

const SEMVER_RE =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/

/**
 * Parses a SemVer 2.0.0 string (with an optional leading `v`), or returns
 * `undefined` when the string is not valid semver.
 *
 * @see https://semver.org
 */
export function parseSemver(version: string): ParsedSemver | undefined {
  const match = SEMVER_RE.exec(version.trim())
  if (!match) {
    return undefined
  }
  const prerelease = match[4]
    ? match[4]
        .split('.')
        .map((part) => (/^\d+$/.test(part) ? Number(part) : part))
    : []
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease,
  }
}

/** Returns `true` when `version` is a valid SemVer 2.0.0 string (with optional leading `v`). */
export function isValidSemver(version: string): boolean {
  return parseSemver(version) !== undefined
}

/** Strips a leading `v` and whitespace from a version string. */
export function normalizeVersion(version: string): string {
  return version.trim().replace(/^v/, '')
}

/**
 * Compares two SemVer 2.0.0 strings according to SemVer precedence rules.
 * Returns `-1`, `0`, or `1`, or `undefined` if either string is not valid semver.
 *
 * @see https://semver.org/#spec-item-11
 */
export function compareSemver(a: string, b: string): -1 | 0 | 1 | undefined {
  const left = parseSemver(a)
  const right = parseSemver(b)
  if (!left || !right) {
    return undefined
  }
  for (const [l, r] of [
    [left.major, right.major],
    [left.minor, right.minor],
    [left.patch, right.patch],
  ] as const) {
    if (l !== r) {
      return l < r ? -1 : 1
    }
  }
  const lp = left.prerelease
  const rp = right.prerelease
  if (lp.length === 0 && rp.length === 0) {
    return 0
  }
  // A normal version has higher precedence than a pre-release version.
  if (lp.length === 0) {
    return 1
  }
  if (rp.length === 0) {
    return -1
  }
  const len = Math.max(lp.length, rp.length)
  for (let i = 0; i < len; i++) {
    const li = lp[i]
    const ri = rp[i]
    if (li === undefined) {
      return -1
    }
    if (ri === undefined) {
      return 1
    }
    if (li === ri) {
      continue
    }
    if (typeof li === 'number' && typeof ri === 'number') {
      return li < ri ? -1 : 1
    }
    // Numeric identifiers always have lower precedence than non-numeric ones.
    if (typeof li === 'number') {
      return -1
    }
    if (typeof ri === 'number') {
      return 1
    }
    return li < ri ? -1 : 1
  }
  return 0
}

/** Returns `true` when `candidate` is strictly newer than `current` under SemVer 2.0.0. */
export function isNewerVersion(candidate: string, current: string): boolean {
  return compareSemver(candidate, current) === 1
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])
const NPM_PACKAGE_NAME_RE =
  /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/i

/**
 * Returns `true` when `raw` is an `https:` URL, or an `http:` URL targeting a
 * loopback host (`localhost`, `127.0.0.1`, or `::1`).
 */
export function isAllowedUpdateUrl(raw: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return false
  }
  if (parsed.protocol === 'https:') {
    return true
  }
  return parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname)
}

/** Validates the `update` option passed to `defineCli`. */
export function validateUpdateOptions(update: UpdateOptions): void {
  if (update.npm !== undefined && !NPM_PACKAGE_NAME_RE.test(update.npm)) {
    throw new TypeError(
      `update.npm "${update.npm}" must be a valid npm package name`
    )
  }
  if (
    update.intervalMs !== undefined &&
    (!Number.isFinite(update.intervalMs) || update.intervalMs <= 0)
  ) {
    throw new TypeError('update.intervalMs must be a positive finite number')
  }
  if (
    typeof update.command === 'string' &&
    (!update.command.trim() || /\s/.test(update.command))
  ) {
    throw new TypeError(
      `update.command "${update.command}" must be a single non-empty word or false`
    )
  }
  if (update.manifestUrl !== undefined) {
    let parsed: URL
    try {
      parsed = new URL(update.manifestUrl)
    } catch {
      throw new TypeError(
        `update.manifestUrl "${update.manifestUrl}" must be a valid https: URL`
      )
    }
    if (!isAllowedUpdateUrl(parsed.href)) {
      throw new TypeError(
        `update.manifestUrl "${update.manifestUrl}" must use https: (http: is allowed only for loopback hosts)`
      )
    }
  }
}

/** Input of the built-in `upgrade` command. */
export interface UpgradeInput {
  /** Target version to install; defaults to the latest release. */
  target?: string
}

/** One global skill copy refreshed or skipped after an upgrade. */
export interface UpgradedSkill {
  name: string
  target: 'agents' | 'claude'
  path: string
  action: 'updated' | 'unchanged' | 'skipped'
  reason?: 'edited' | 'unmanaged' | 'symlink'
}

/** Output of the built-in `upgrade` command. */
export interface UpgradeOutput {
  status: 'upgraded' | 'up_to_date' | 'dry_run' | 'manual'
  installMethod: InstallMethod
  packageManager?: PackageManager
  currentVersion: string
  targetVersion: string
  command?: string
  path?: string
  skills?: UpgradedSkill[]
}

const upgradeInput = fromJsonSchema<UpgradeInput>({
  type: 'object',
  properties: {
    target: {
      type: 'string',
      description: 'Target version to install (defaults to the latest release)',
    },
  },
  additionalProperties: false,
})

const skillItemSchema: JsonSchemaNode = {
  type: 'object',
  properties: {
    name: { type: 'string' },
    target: { type: 'string', enum: ['agents', 'claude'] },
    path: { type: 'string' },
    action: { type: 'string', enum: ['updated', 'unchanged', 'skipped'] },
    reason: { type: 'string', enum: ['edited', 'unmanaged', 'symlink'] },
  },
  required: ['name', 'target', 'path', 'action'],
  additionalProperties: false,
}

const upgradeOutput = fromJsonSchema<UpgradeOutput>({
  type: 'object',
  properties: {
    status: {
      type: 'string',
      enum: ['upgraded', 'up_to_date', 'dry_run', 'manual'],
      description: 'Outcome of the upgrade',
    },
    installMethod: {
      type: 'string',
      enum: ['homebrew', 'standalone', 'ephemeral', 'npm'],
      description: 'Detected installation method',
    },
    packageManager: {
      type: 'string',
      enum: ['npm', 'pnpm', 'yarn', 'bun'],
      description: 'Package manager managing the installation',
    },
    currentVersion: {
      type: 'string',
      description: 'Version running before the upgrade',
    },
    targetVersion: {
      type: 'string',
      description: 'Resolved target version',
    },
    command: {
      type: 'string',
      description: 'Package manager command to run or that ran',
    },
    path: {
      type: 'string',
      description: 'Path of the standalone executable',
    },
    skills: {
      type: 'array',
      items: skillItemSchema,
      description: 'Global agent skills refreshed or skipped after upgrading',
    },
  },
  required: ['status', 'installMethod', 'currentVersion', 'targetVersion'],
  additionalProperties: false,
})

/** The built-in `upgrade` command. */
export type UpgradeCommand = Command<typeof upgradeInput, typeof upgradeOutput>

/** Formats an {@link UpgradeOutput} for human mode. */
function formatUpgrade(data: UpgradeOutput): string {
  const lines: string[] = []
  if (data.status === 'up_to_date') {
    lines.push(`Already up to date (${data.currentVersion}).`)
  } else if (data.status === 'dry_run') {
    if (data.command) {
      lines.push(
        `Would upgrade ${data.currentVersion} -> ${data.targetVersion} via ${data.installMethod}: ${data.command}`
      )
    } else if (data.path) {
      lines.push(
        `Would upgrade ${data.currentVersion} -> ${data.targetVersion} (${data.path}).`
      )
    } else {
      lines.push(
        `Would upgrade ${data.currentVersion} -> ${data.targetVersion}.`
      )
    }
  } else if (data.status === 'manual') {
    const owner =
      data.installMethod === 'homebrew'
        ? 'Homebrew'
        : (data.packageManager ?? 'your package manager')
    lines.push(
      `Managed by ${owner} (${data.currentVersion} -> ${data.targetVersion}).`
    )
    if (data.command) {
      lines.push(`Run: ${data.command}`)
    }
  } else {
    lines.push(`Upgraded ${data.currentVersion} -> ${data.targetVersion}.`)
  }
  for (const skill of data.skills ?? []) {
    const detail = skill.reason ? ` (${skill.reason})` : ''
    lines.push(
      `skill ${skill.action}: ${skill.name} (${skill.target})${detail}`
    )
  }
  return lines.join('\n')
}

/** Loads the upgrade handler from `update.run.ts` only when the command runs. */
function lazy(create: (run: typeof import('./update.run.ts')) => Handler) {
  return async () => ({ default: create(await import('./update.run.ts')) })
}

/**
 * Builds the lazy `upgrade` command for a CLI configured with `update`.
 *
 * @see https://github.com/hugomrdias/agents/blob/main/packages/clipact/README.md#updates
 */
export function upgradeCommand(
  cli: CliOptions,
  update: UpdateOptions,
  name: string
): UpgradeCommand {
  const command: UpgradeCommand = defineCommand({
    name,
    description: 'Upgrade this CLI to the latest or a specific version',
    examples: [`${cli.name} ${name}`, `${cli.name} ${name} --dry-run`],
    input: upgradeInput,
    positionals: ['target'],
    output: upgradeOutput,
    errors: ['upgrade_unsupported', 'upgrade_failed', 'checksum_mismatch'],
    idempotent: true,
    dryRun: true,
    human: formatUpgrade,
    handler: lazy((run) => run.upgradeHandler(cli, update, command)),
  })
  return command
}
