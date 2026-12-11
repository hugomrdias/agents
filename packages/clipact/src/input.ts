import { StringDecoder } from 'node:string_decoder'
import { parseArgs } from 'node:util'
import type { StandardSchemaV1 } from '@standard-schema/spec'
import { type Env, parseBoolean } from './agent.ts'
import { CliError, type InputIssue } from './errors.ts'
import type { GlobalsSpec } from './globals.ts'
import type { Io } from './io.ts'
import { closest, FRAMEWORK_FLAGS } from './route.ts'
import type { CommandSpec, FieldKind, FieldSpec } from './spec.ts'

/** Framework values read while parsing a command's arguments. */
export interface FrameworkValues {
  input: string | undefined
  yes: boolean
  dryRun: boolean
}

/** Values collected from every source, where each came from, and the problems found. */
interface Collected {
  values: Record<string, unknown>
  sources: Record<string, string>
  issues: InputIssue[]
}

/** Validated input and where each value came from. */
export interface ResolvedInput {
  value: Record<string, unknown>
  sources: Record<string, string>
  framework: FrameworkValues
}

/**
 * Parses arguments, merges `--input` JSON, secret files, and environment
 * fallbacks, and validates the result against the command's input schema. All
 * problems are reported at once as one `invalid_input` error.
 *
 * @see https://github.com/hugomrdias/agents/blob/main/docs/agent-cli/framework-design.md#execution-pipeline
 */
export async function resolveInput(
  spec: CommandSpec,
  args: string[],
  io: Io,
  signal: AbortSignal
): Promise<ResolvedInput> {
  const collected: Collected = { values: {}, sources: {}, issues: [] }
  const { values, sources, issues } = collected
  const { framework, secretFiles, hasPositionalStdin } = parseCommandArgs(
    spec,
    args,
    collected
  )

  if (
    checkStdinConflicts(
      spec,
      framework,
      hasPositionalStdin,
      secretFiles,
      issues
    )
  ) {
    // `--input -` conflicted on stdin, so every field it would supply would look missing.
    throw invalidInput(issues)
  }
  if (framework.input !== undefined) {
    const merged = await mergeInputJson(
      spec,
      framework.input,
      io,
      signal,
      collected
    )
    if (!merged) {
      // Every field would also be reported missing; report only the cause.
      throw invalidInput(issues)
    }
  }
  await applySecretFiles(spec, secretFiles, io, signal, collected)
  applyEnv(
    spec.fields,
    io.env,
    collected,
    new Set(issues.map((issue) => issue.path))
  )
  rejectControlCharacters(collected)

  const flagged = new Set(issues.map((issue) => issue.path))
  const result = await spec.input['~standard'].validate(values)
  if (result.issues) {
    for (const issue of result.issues) {
      const path = issuePath(issue)
      const field = path.split('.')[0] ?? ''
      if (flagged.has(field)) {
        continue
      }
      const fieldSpec = spec.byName.get(field)
      const message =
        fieldSpec && values[field] === undefined && path === field
          ? missingMessage(fieldSpec)
          : issue.message
      const source = sources[field]
      const expected = rejectedEnum(fieldSpec, values[field], path)
      issues.push({
        path,
        ...(source ? { source } : {}),
        message,
        ...(expected ? { expected } : {}),
      })
    }
  }
  if (issues.length > 0 || !('value' in result)) {
    throw invalidInput(issues)
  }

  const value = result.value as Record<string, unknown>
  for (const field of spec.fields) {
    if (!(field.name in sources) && value[field.name] !== undefined) {
      sources[field.name] = 'default'
    }
  }
  return { value, sources, framework }
}

/** Validated globals, where each value came from, and the problems found. */
export interface ResolvedGlobals {
  value: Record<string, unknown>
  sources: Record<string, string>
  /** Issues name the environment variable, such as `ACME_API_URL`, as their path. */
  issues: InputIssue[]
}

/**
 * Reads the CLI's globals from their environment variables and validates
 * them against the globals schema. Returns the issues instead of throwing,
 * so they are reported together with invalid framework variables.
 *
 * @see https://github.com/hugomrdias/agents/blob/main/docs/agent-cli/framework-design.md#environment-variables-and-secrets
 */
export async function resolveGlobals(
  spec: GlobalsSpec,
  env: Env
): Promise<ResolvedGlobals> {
  const collected: Collected = { values: {}, sources: {}, issues: [] }
  const { values, sources, issues } = collected
  applyEnv(spec.fields, env, collected)
  rejectControlCharacters(collected)

  const flagged = new Set(issues.map((issue) => issue.path))
  const result = await spec.globals.input['~standard'].validate(values)
  if (result.issues) {
    for (const issue of result.issues) {
      const path = issuePath(issue)
      const field = path.split('.')[0] ?? ''
      if (flagged.has(field)) {
        continue
      }
      const fieldSpec = spec.fields.find(
        (candidate) => candidate.name === field
      )
      const source = sources[field]
      const expected = rejectedEnum(fieldSpec, values[field], path)
      issues.push({
        path,
        ...(source ? { source } : {}),
        message:
          fieldSpec && values[field] === undefined && path === field
            ? `Required; set ${fieldSpec.env}`
            : issue.message,
        ...(expected ? { expected } : {}),
      })
    }
  }
  // Globals have no flags, so issues name the variable instead of the field.
  for (const issue of issues) {
    const [field = '', ...rest] = issue.path.split('.')
    const variable = spec.fields.find(
      (candidate) => candidate.name === field
    )?.env
    if (variable) {
      issue.path = [variable, ...rest].join('.')
    }
  }
  const value =
    'value' in result ? (result.value as Record<string, unknown>) : {}
  for (const field of spec.fields) {
    if (!(field.name in sources) && value[field.name] !== undefined) {
      sources[field.name] = 'default'
    }
  }
  return { value, sources, issues }
}

/** Joins a Standard Schema issue path with dots, such as `tags.1`. */
function issuePath(issue: StandardSchemaV1.Issue): string {
  return (issue.path ?? [])
    .map((part) => (typeof part === 'object' ? String(part.key) : String(part)))
    .join('.')
}

/** Creates the `invalid_input` error from all input issues. */
export function invalidInput(issues: InputIssue[]): CliError {
  const [first] = issues
  const summary = first
    ? `${first.path ? `${first.path}: ` : ''}${first.message}`
    : 'Invalid input'
  const more = issues.length > 1 ? ` (and ${issues.length - 1} more)` : ''
  const end = /[.?!]$/.test(summary) && !more ? '' : '.'
  return new CliError({
    code: 'invalid_input',
    message: `${summary}${more}${end}`,
    retryable: false,
    details: issues,
  })
}

/** Reads flags and positionals into `values`, reporting unknown or malformed ones. */
function parseCommandArgs(
  spec: CommandSpec,
  args: string[],
  collected: Collected
): {
  framework: FrameworkValues
  secretFiles: Map<string, string>
  hasPositionalStdin: boolean
} {
  const { values, sources, issues } = collected
  const framework: FrameworkValues = {
    input: undefined,
    yes: false,
    dryRun: false,
  }
  const secretFiles = new Map<string, string>()
  const seenSecretFiles = new Set<string>()
  const frameworkFlags = new Map(
    FRAMEWORK_FLAGS.filter((flag) => flag.when?.(spec.command) ?? true).map(
      (flag) => [flag.name, flag]
    )
  )
  const options: Record<string, { type: 'string' | 'boolean' }> = {}
  for (const flag of frameworkFlags.values()) {
    options[flag.name] = { type: flag.value ? 'string' : 'boolean' }
  }
  for (const field of spec.fields) {
    options[field.flag] = {
      type: field.kind === 'boolean' ? 'boolean' : 'string',
    }
    if (field.secretFileFlag) {
      options[field.secretFileFlag] = { type: 'string' }
    }
  }

  const { tokens } = parseArgs({
    args,
    options,
    strict: false,
    allowPositionals: true,
    allowNegative: true,
    tokens: true,
  })

  const flagIssue = (path: string, message: string) =>
    issues.push({ path, source: 'flag', message })
  const positionals: string[] = []
  // An unknown flag probably takes a value; skip it instead of reporting it twice.
  let skipIndex = -1
  for (const token of tokens) {
    if (token.kind === 'positional') {
      if (token.index !== skipIndex) {
        positionals.push(token.value)
      }
      continue
    }
    if (token.kind !== 'option') {
      continue
    }
    const negated = token.rawName.startsWith('--no-')
    const frameworkFlag = frameworkFlags.get(token.name)
    if (frameworkFlag) {
      if (negated && !frameworkFlag.negatable) {
        flagIssue(token.rawName, 'Unknown flag')
      } else if (!frameworkFlag.value && token.value !== undefined) {
        // `--yes=false` must not approve anything; switches take no value.
        flagIssue(token.rawName, `${token.rawName} does not take a value`)
      } else if (frameworkFlag.value) {
        if (token.value === undefined) {
          flagIssue(token.rawName, 'Requires a value')
        } else if (token.name === 'input') {
          framework.input = token.value
        }
      } else if (token.name === 'yes') {
        framework.yes = true
      } else if (token.name === 'dry-run') {
        framework.dryRun = true
      }
      continue
    }

    const secretFileField = spec.bySecretFileFlag.get(token.name)
    if (secretFileField) {
      const { name, secretFileFlag } = secretFileField
      if (negated) {
        flagIssue(
          name,
          `--no-${secretFileFlag} is only valid for boolean flags`
        )
        secretFiles.delete(name)
      } else if (!token.value) {
        flagIssue(name, `--${secretFileFlag} requires a value`)
        secretFiles.delete(name)
      } else if (seenSecretFiles.has(name)) {
        flagIssue(name, `--${secretFileFlag} was given more than once`)
        secretFiles.delete(name)
      } else {
        secretFiles.set(name, token.value)
      }
      seenSecretFiles.add(name)
      continue
    }

    const field = spec.byFlag.get(token.name)
    if (!field) {
      if (token.value === undefined) {
        skipIndex = token.index + 1
      }
      const suggestion = closest(
        token.name,
        Object.keys(options).filter((name) => !spec.byFlag.get(name)?.secret)
      )
      flagIssue(
        token.rawName,
        suggestion
          ? `Unknown flag; did you mean --${suggestion}?`
          : 'Unknown flag'
      )
      continue
    }
    if (field.secret) {
      flagIssue(field.name, secretTransportMessage(field))
      continue
    }
    let value: unknown
    if (field.kind === 'boolean') {
      value = negated
        ? false
        : token.value === undefined
          ? true
          : coerce('boolean', token.value)
    } else if (negated) {
      flagIssue(
        field.name,
        `--no-${field.flag} is only valid for boolean flags`
      )
      continue
    } else if (token.value === undefined) {
      flagIssue(field.name, `--${field.flag} requires a value`)
      continue
    } else if (field.kind === 'array') {
      const list = (values[field.name] as unknown[] | undefined) ?? []
      list.push(coerce(field.itemKind, token.value))
      value = list
    } else if (field.name in values) {
      flagIssue(field.name, `--${field.flag} was given more than once`)
      continue
    } else {
      value = coerce(field.kind, token.value)
    }
    values[field.name] = value
    sources[field.name] = 'flag'
  }

  assignPositionals(spec, positionals, collected)
  return {
    framework,
    secretFiles,
    hasPositionalStdin: positionals.includes('-'),
  }
}

/**
 * Enforces the single-stdin rule across `--input -`, `-` positionals, and
 * `--<field>-file -`. Removes conflicted secrets from `secretFiles` and returns
 * `true` when `--input -` itself conflicted and must not be read.
 */
function checkStdinConflicts(
  spec: CommandSpec,
  framework: FrameworkValues,
  hasPositionalStdin: boolean,
  secretFiles: Map<string, string>,
  issues: InputIssue[]
): boolean {
  const sources: { path: string; label: string; secret?: string }[] = []
  if (framework.input === '-') {
    sources.push({ path: '--input', label: 'by --input' })
  }
  if (hasPositionalStdin) {
    sources.push({ path: '-', label: 'as an argument' })
  }
  for (const [name, location] of secretFiles) {
    if (location === '-') {
      const field = spec.byName.get(name) as FieldSpec
      sources.push({
        path: name,
        label: `by --${field.secretFileFlag}`,
        secret: name,
      })
    }
  }
  if (sources.length <= 1) {
    return false
  }
  if (framework.input === '-' && hasPositionalStdin) {
    issues.push({
      path: '--input',
      source: 'flag',
      message:
        'Only one source can read stdin; "-" is also used as an argument',
    })
  }
  for (const entry of sources) {
    if (!entry.secret) {
      continue
    }
    secretFiles.delete(entry.secret)
    const other = sources.find((candidate) => candidate !== entry)
    if (other) {
      issues.push({
        path: entry.path,
        source: 'flag',
        message: `Only one source can read stdin; "-" is also used ${other.label}`,
      })
    }
  }
  return framework.input === '-'
}

/** Assigns positional arguments to the command's positional fields in order. */
function assignPositionals(
  spec: CommandSpec,
  positionals: string[],
  { values, sources, issues }: Collected
): void {
  let index = 0
  for (const field of spec.positionals) {
    if (index >= positionals.length) {
      break
    }
    const taken = field.variadic
      ? positionals.slice(index)
      : [positionals[index] as string]
    index += taken.length
    if (field.name in values) {
      issues.push({
        path: field.name,
        source: 'positional',
        message: `Given both as an argument and as --${field.flag}`,
      })
      continue
    }
    values[field.name] = field.variadic
      ? taken.map((item) => coerce(field.itemKind, item))
      : coerce(field.kind, taken[0] as string)
    sources[field.name] = 'positional'
  }
  for (const extra of positionals.slice(index)) {
    issues.push({
      path: extra,
      source: 'positional',
      message: 'Unexpected argument',
    })
  }
}

/** Merges the `--input` JSON object, rejecting fields also given as arguments. */
async function mergeInputJson(
  spec: CommandSpec,
  location: string,
  io: Io,
  signal: AbortSignal,
  { values, sources, issues }: Collected
): Promise<boolean> {
  const text = await readLocation('--input', location, io, signal, issues)
  if (text === undefined) {
    return false
  }
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    issues.push({ path: '--input', source: 'input', message: 'Not valid JSON' })
    return false
  }
  if (typeof json !== 'object' || json === null || Array.isArray(json)) {
    issues.push({
      path: '--input',
      source: 'input',
      message: 'Must be a JSON object',
    })
    return false
  }
  for (const [key, value] of Object.entries(json)) {
    const field = spec.byName.get(key)
    if (field?.secret) {
      issues.push({
        path: key,
        source: 'input',
        message: secretTransportMessage(field),
      })
    } else if (key in values) {
      issues.push({
        path: key,
        source: 'input',
        message: `Given both in --input and as ${sources[key] === 'positional' ? 'an argument' : `--${field?.flag ?? key}`}`,
      })
    } else {
      values[key] = value
      sources[key] = 'input'
    }
  }
  return true
}

/**
 * Reads secret values supplied through `--<field>-file <path>` flags (or `-`
 * for stdin), respecting `signal`, trimming one trailing newline (`\r?\n`),
 * and rejecting secrets also provided via their environment variable or from
 * a TTY.
 */
async function applySecretFiles(
  spec: CommandSpec,
  secretFiles: Map<string, string>,
  io: Io,
  signal: AbortSignal,
  collected: Collected
): Promise<void> {
  const { issues } = collected
  for (const [name, location] of secretFiles) {
    const field = spec.byName.get(name) as FieldSpec
    if (field.env && io.env[field.env]) {
      issues.push({
        path: field.name,
        source: 'flag',
        message: `Given both as --${field.secretFileFlag} and in ${field.env}`,
      })
      continue
    }
    if (location === '-' && io.stdin.isTTY) {
      issues.push({
        path: field.name,
        source: 'flag',
        message: `--${field.secretFileFlag} - cannot read from a terminal; pipe stdin or pass a file path`,
      })
      continue
    }
    const raw = await readLocation(field.name, location, io, signal, issues)
    if (raw === undefined) {
      continue
    }
    const trimmed = raw.replace(/\r?\n$/, '')
    const source = location === '-' ? 'stdin' : `file:${location}`
    if (trimmed === '') {
      issues.push({
        path: field.name,
        source,
        message: 'Secret value is empty',
      })
      continue
    }
    assignTextValue(field, trimmed, source, collected)
  }
}

/**
 * Reads UTF-8 text from stdin (`-`) or a file path, respecting `signal`.
 * On I/O failure, records an issue on `path` and returns `undefined`.
 */
async function readLocation(
  path: string,
  location: string,
  io: Io,
  signal: AbortSignal,
  issues: InputIssue[]
): Promise<string | undefined> {
  try {
    if (location === '-') {
      return await readStream(io.stdin, signal)
    }
    // Loaded on use, so commands without --input or secret files never pay for node:fs.
    const { readFile } = await import('node:fs/promises')
    return await readFile(location, { encoding: 'utf8', signal })
  } catch (error) {
    if (signal.aborted) {
      throw signal.reason
    }
    issues.push({
      path,
      source: 'flag',
      message: `Cannot read ${location === '-' ? 'stdin' : location}: ${(error as Error).message}`,
    })
    return undefined
  }
}

/** Fills missing fields from their environment variables. */
function applyEnv(
  fields: FieldSpec[],
  env: Env,
  collected: Collected,
  skip?: Set<string>
): void {
  const { values } = collected
  for (const field of fields) {
    if (!field.env || field.name in values || skip?.has(field.name)) {
      continue
    }
    const raw = env[field.env]
    if (raw === undefined || raw === '') {
      continue
    }
    assignTextValue(field, raw, `env:${field.env}`, collected)
  }
}

/** Coerces a text value from an environment variable, file, or stdin into `values`. */
function assignTextValue(
  field: FieldSpec,
  raw: string,
  source: string,
  { values, sources, issues }: Collected
): void {
  let value: unknown
  if (field.kind === 'array') {
    value = raw.split(',').map((item) => coerce(field.itemKind, item.trim()))
  } else if (field.kind === 'boolean') {
    value = parseBoolean(raw)
    if (value === undefined) {
      issues.push({
        path: field.name,
        source,
        message: 'Expected true, false, 1, or 0',
      })
      return
    }
  } else {
    value = coerce(field.kind, raw)
  }
  values[field.name] = value
  sources[field.name] = source
}

/** Converts a string to a field's JSON type, leaving it unchanged if it does not fit. */
function coerce(kind: FieldKind, raw: string): unknown {
  if (kind === 'number' || kind === 'integer') {
    // Decimal only: Number() would also accept "0x10", " 5 ", and "".
    return DECIMAL.test(raw) ? Number(raw) : raw
  }
  if (kind === 'boolean') {
    return parseBoolean(raw) ?? raw
  }
  if (kind === 'object' || kind === 'array') {
    try {
      return JSON.parse(raw)
    } catch {
      return raw
    }
  }
  return raw
}

/** A decimal number such as `5`, `-1.5`, or `2e3`. */
const DECIMAL = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/

/** C0 controls except tab, line feed, and carriage return, plus DEL. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: detects control characters
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/

/**
 * Rejects control characters (such as ANSI escapes or NUL) in values from
 * flags, positionals, secret files or stdin, and environment variables, a
 * common sign of a garbled command line or wrong file. `--input` JSON is
 * exempt; it can encode any text.
 */
function rejectControlCharacters({ values, sources, issues }: Collected): void {
  for (const [name, source] of Object.entries(sources)) {
    if (source === 'input') {
      continue
    }
    const items = ([] as unknown[]).concat(values[name])
    if (items.some((item) => typeof item === 'string' && CONTROL.test(item))) {
      issues.push({
        path: name,
        source,
        message: 'Contains control characters',
      })
    }
  }
}

/** Reads a stream to a string, giving up when `signal` aborts. */
function readStream(
  stream: NodeJS.ReadableStream,
  signal: AbortSignal
): Promise<string> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    // Decodes across chunk boundaries so split multi-byte characters survive.
    const decoder = new StringDecoder('utf8')
    let text = ''
    const onData = (chunk: string | Buffer) => {
      text += typeof chunk === 'string' ? chunk : decoder.write(chunk)
    }
    const cleanup = () => {
      stream.off('data', onData)
      stream.off('end', onEnd)
      stream.off('error', onError)
      signal.removeEventListener('abort', onAbort)
    }
    const onEnd = () => {
      cleanup()
      resolve(text + decoder.end())
    }
    const onError = (error: Error) => {
      cleanup()
      reject(error)
    }
    const onAbort = () => {
      cleanup()
      stream.pause()
      reject(signal.reason)
    }
    stream.on('data', onData)
    stream.once('end', onEnd)
    stream.once('error', onError)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Returns the members of a field's enum when the value at `path`, the field
 * itself or one of its array items, is not one of them.
 */
function rejectedEnum(
  field: FieldSpec | undefined,
  value: unknown,
  path: string
): unknown[] | undefined {
  if (!field?.enum) {
    return undefined
  }
  const rest = path.slice(field.name.length + 1)
  let rejected: unknown
  if (field.kind !== 'array') {
    rejected = rest === '' ? value : undefined
  } else if (rest !== '' && Array.isArray(value)) {
    rejected = value[Number(rest)]
  }
  return rejected === undefined || field.enum.includes(rejected)
    ? undefined
    : field.enum
}

/** Describes the only transports accepted for a secret field. */
function secretTransportMessage(field: FieldSpec): string {
  const transports = [
    field.env,
    field.secretFileFlag && `--${field.secretFileFlag} <path> (- for stdin)`,
  ].filter(Boolean)
  return `Secret values are read only from ${transports.join(' or ')}`
}

/** Explains how to supply a missing required field. */
function missingMessage(field: FieldSpec): string {
  if (field.secret) {
    const how = [
      field.secretFileFlag &&
        `pass --${field.secretFileFlag} <path> (- for stdin)`,
      field.env && `set ${field.env}`,
    ].filter(Boolean)
    return `Required; ${how.join(' or ')}`
  }
  const how = field.positional
    ? `pass <${field.name}> or --${field.flag}`
    : `pass --${field.flag}`
  return `Required; ${how}${field.env ? ` or set ${field.env}` : ''}`
}
