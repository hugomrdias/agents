import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { Readable, Writable } from 'node:stream'
import type { Env } from './agent.ts'
import type { Cli, Outcome } from './cli.ts'
import { leaves, type TelemetryEvent } from './define.ts'
import { commandSchema, globalsSchemaData } from './discovery.ts'
import { resolveGlobalsSpec } from './globals.ts'
import type { OutputStream } from './io.ts'
import { frameworkVariables } from './mode.ts'
import { JSON_SCHEMA_TARGET, resolveSpec } from './spec.ts'

/** Captured output of one invocation. */
export interface RunResult {
  /** `null` when the process ended by a signal. */
  exitCode: number | null
  signal: string | null
  stdout: string
  stderr: string
  /** stdout parsed as JSON when it is one JSON value. */
  json: Record<string, unknown> | undefined
}

/** Options for {@link invoke}. */
export interface InvokeOptions {
  /**
   * Environment for framework variables, command `env` fallbacks, and
   * globals; empty by default so the test runner's agent variables do not
   * leak in. `process.env` is never read.
   */
  env?: Env
  /** Text to read from stdin, or a stream, such as one that never ends. */
  stdin?: string | NodeJS.ReadableStream
  /** Pretend stdin, stdout, and stderr are terminals. */
  tty?: boolean
  signal?: AbortSignal
  /** Validate outputs and error codes against the definitions; on by default. */
  strict?: boolean
}

/** A stream that collects writes into a string. */
class Capture extends Writable implements OutputStream {
  text = ''
  isTTY: boolean

  /** Creates a capture with the given TTY flag. */
  constructor(isTTY: boolean) {
    super()
    this.isTTY = isTTY
  }

  /** Appends a chunk. */
  override _write(
    chunk: Buffer | string,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void
  ): void {
    this.text += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    callback()
  }
}

/** Parses stdout as one JSON value, or returns `undefined`. */
function parseJson(stdout: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(stdout)
  } catch {
    return undefined
  }
}

/**
 * Runs a CLI in process with captured streams and strict contract checks.
 * Telemetry events are collected in `telemetry` instead of being sent.
 */
export async function invoke(
  cli: Cli,
  args: string[],
  options: InvokeOptions = {}
): Promise<RunResult & { outcome: Outcome; telemetry: TelemetryEvent[] }> {
  const tty = options.tty === true
  const stdout = new Capture(tty)
  const stderr = new Capture(tty)
  const stdin = Object.assign(
    typeof options.stdin === 'object'
      ? options.stdin
      : Readable.from(options.stdin === undefined ? [] : [options.stdin]),
    { isTTY: tty }
  )
  const telemetry: TelemetryEvent[] = []
  const outcome = await cli.execute(
    args,
    { env: options.env ?? {}, stdin, stdout, stderr },
    {
      signal: options.signal,
      strict: options.strict ?? true,
      telemetry: (event) => telemetry.push(event),
      updateCheck: false,
    }
  )
  return {
    exitCode: outcome.signal ? null : outcome.exitCode,
    signal: outcome.signal ?? null,
    stdout: stdout.text,
    stderr: stderr.text,
    json: parseJson(stdout.text),
    outcome,
    telemetry,
  }
}

/** Options for {@link exec}. */
export interface ExecOptions {
  /** Added to a minimal environment containing only `PATH`, `DO_NOT_TRACK=1`, and `NO_UPDATE_NOTIFIER=1`, such as globals and secrets. */
  env?: Env
  stdin?: string
  /** Sends this signal once stderr contains `when`, or after `afterMs`. */
  kill?: { signal: NodeJS.Signals; when?: string; afterMs?: number }
  /** Leave stdin open instead of closing it after `stdin` is written. */
  keepStdinOpen?: boolean
  timeoutMs?: number
}

/**
 * Spawns a CLI entry file with Node, without a TTY, and captures its output.
 * `DO_NOT_TRACK=1` and `NO_UPDATE_NOTIFIER=1` keep tests from sending
 * telemetry or spawning update checks; override them in `env`.
 */
export function exec(
  bin: string,
  args: string[],
  options: ExecOptions = {}
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, ...args], {
      env: {
        PATH: process.env.PATH,
        DO_NOT_TRACK: '1',
        NO_UPDATE_NOTIFIER: '1',
        ...options.env,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: options.timeoutMs ?? 10_000,
    })
    let stdout = ''
    let stderr = ''
    let killed = false
    if (options.kill?.afterMs !== undefined) {
      const { signal, afterMs } = options.kill
      setTimeout(() => {
        killed = true
        child.kill(signal)
      }, afterMs)
    }
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk
      const when = options.kill?.when
      if (when && !killed && stderr.includes(when)) {
        killed = true
        child.kill(options.kill?.signal)
      }
    })
    child.on('error', reject)
    child.on('close', (exitCode, signal) => {
      resolve({ exitCode, signal, stdout, stderr, json: parseJson(stdout) })
    })
    if (options.keepStdinOpen) {
      child.stdin.write(options.stdin ?? '')
      child.on('close', () => child.stdin.destroy())
    } else {
      child.stdin.end(options.stdin ?? '')
    }
  })
}

/** Keys a result may have; exactly one of `data` and `error` comes first. */
const ENVELOPE_KEYS = ['data', 'error', 'next']

/** Keys of `error`, with a check for each value. */
const ERROR_FIELDS: Record<string, (value: unknown) => boolean> = {
  code: (value) => typeof value === 'string',
  message: (value) => typeof value === 'string',
  retryable: (value) => typeof value === 'boolean',
  retryAfterSeconds: (value) => typeof value === 'number' && value >= 0,
  details: () => true,
}

/** Keys of a `next` step, with a check for each value. */
const NEXT_FIELDS: Record<string, (value: unknown) => boolean> = {
  by: (value) => value === 'agent' || value === 'user',
  description: (value) => typeof value === 'string',
  command: (value) => typeof value === 'string',
}

/** Asserts that `value` is an object with the `required` keys and only valid `fields`. */
function assertFields(
  value: unknown,
  fields: Record<string, (value: unknown) => boolean>,
  required: string[],
  name: string
): void {
  assert.ok(
    value !== null && typeof value === 'object' && !Array.isArray(value),
    `${name} must be an object`
  )
  for (const key of required) {
    assert.ok(key in value, `${name} must have "${key}"`)
  }
  for (const [key, field] of Object.entries(value)) {
    assert.ok(key in fields, `${name} has an unknown key "${key}"`)
    assert.ok(fields[key]?.(field), `${name}.${key} is invalid`)
  }
}

/**
 * Asserts the output contract: stdout is exactly one compact JSON object
 * that matches the result envelope schema, with exactly one of `data` and
 * `error` as its first key; the exit code is 0 with `data` and 1 with
 * `error`; stdout has no ANSI codes; and stderr has no JSON results. Returns
 * the parsed result.
 *
 * @see https://github.com/hugomrdias/agents/blob/main/docs/agent-cli/guidelines.md#output-contract
 */
export function assertContract(result: RunResult): Record<string, unknown> {
  const lines = result.stdout.split('\n')
  assert.equal(lines.length, 2, `stdout must be one line:\n${result.stdout}`)
  assert.equal(lines[1], '', 'stdout must end with one newline')
  assert.ok(
    !result.stdout.includes('\u001b['),
    'stdout must not contain ANSI codes'
  )
  const json = result.json
  assert.ok(
    json && typeof json === 'object' && !Array.isArray(json),
    'stdout must be a JSON object'
  )
  const keys = Object.keys(json)
  assert.ok(
    keys[0] === 'data' || keys[0] === 'error',
    'the first key must be "data" or "error"'
  )
  assert.ok(
    !('data' in json && 'error' in json),
    'a result has exactly one of "data" and "error"'
  )
  assert.deepEqual(
    keys.filter((key) => !ENVELOPE_KEYS.includes(key)),
    [],
    'a result has no keys besides "data", "error", and "next"'
  )
  if ('data' in json) {
    assert.ok(
      json.data !== null && typeof json.data === 'object',
      '"data" must be an object or an array'
    )
  } else {
    assertFields(
      json.error,
      ERROR_FIELDS,
      ['code', 'message', 'retryable'],
      'error'
    )
  }
  if ('next' in json) {
    assert.ok(Array.isArray(json.next), '"next" must be an array')
    for (const [index, step] of json.next.entries()) {
      assertFields(step, NEXT_FIELDS, ['by', 'description'], `next[${index}]`)
    }
  }
  if (result.signal === null) {
    assert.equal(
      result.exitCode,
      'error' in json ? 1 : 0,
      'exit code must be 0 with "data" and 1 with "error"'
    )
  }
  for (const line of result.stderr.split('\n')) {
    if (line.startsWith('{')) {
      assert.equal(
        parseJson(line),
        undefined,
        'stderr must not contain JSON results'
      )
    }
  }
  return json
}

/**
 * Resolves every command definition and the globals, checks that each error
 * code is in the CLI's registry, that no environment variable is used by
 * both the globals and a command or a framework variable, and converts every
 * output and `details` schema to JSON Schema; throws one error listing all
 * problems.
 */
export function assertDefinitions(cli: Cli): void {
  const problems: string[] = []
  // Each variable claimed so far, and who claimed it.
  const owners = new Map<string, string>()
  for (const variable of Object.values(frameworkVariables(cli.envPrefix))) {
    owners.set(variable, 'a framework variable')
  }
  if (cli.options.globals) {
    try {
      for (const field of resolveGlobalsSpec(cli.options.globals).fields) {
        const variable = field.env as string
        const owner = owners.get(variable)
        if (owner) {
          problems.push(
            `Invalid globals: ${variable} of "${field.name}" is also ${owner}`
          )
        }
        owners.set(variable, `the global "${field.name}"`)
      }
    } catch (error) {
      problems.push((error as Error).message)
    }
  }
  for (const [code, definition] of Object.entries(cli.errors)) {
    try {
      definition.details?.['~standard'].jsonSchema.output(JSON_SCHEMA_TARGET)
    } catch (error) {
      problems.push(
        `Invalid error "${code}": the details schema cannot be converted to JSON Schema: ${(error as Error).message}`
      )
    }
  }
  for (const { path, command } of leaves(cli.root)) {
    try {
      // Output schemas convert lazily; convert them here to catch problems.
      const spec = resolveSpec(command, path)
      const type = spec.outputJsonSchema?.type
      if (type !== undefined && type !== 'object' && type !== 'array') {
        problems.push(
          `Invalid definition for "${path}": output must be an object or an array schema`
        )
      }
      for (const field of spec.fields) {
        const owner = field.env && owners.get(field.env)
        if (owner) {
          problems.push(
            `Invalid definition for "${path}": ${field.env} of "${field.name}" is also ${owner}`
          )
        }
      }
      for (const code of spec.errors) {
        if (!(code in cli.errors)) {
          problems.push(
            `Invalid definition for "${path}": error code "${code}" is not in the CLI's errors registry`
          )
        }
      }
    } catch (error) {
      problems.push((error as Error).message)
    }
  }
  assert.deepEqual(problems, [], 'command definitions must be valid')
}

/** Returns every command's `schema` output keyed by path, for snapshot tests. */
export function schemas(cli: Cli): Record<string, Record<string, unknown>> {
  return Object.fromEntries(
    leaves(cli.root).map(({ path, command }) => [
      path,
      commandSchema(resolveSpec(command, path), cli.errors),
    ])
  )
}

/**
 * Returns the `globals` block of `schema --list` (each field's variable, the
 * secret fields, and the input JSON Schema) for snapshot tests, or
 * `undefined` for a CLI without globals.
 */
export function globalsSchema(cli: Cli): Record<string, unknown> | undefined {
  return globalsSchemaData(cli.options)
}
