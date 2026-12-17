import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { describe, test } from 'node:test'
import * as z from 'zod'
import { leaves } from '../src/define.ts'
import { RESULT_SCHEMA } from '../src/discovery.ts'
import {
  BUILTIN_ERROR_CODES,
  type Command,
  defineCli,
  defineCommand,
  defineHandler,
} from '../src/index.ts'
import {
  assertContract,
  assertDefinitions,
  invoke,
  schemas,
} from '../src/testing.ts'
import { cli } from './fixtures/cli.ts'

const KEY = { ACME_PRIVATE_KEY: 'secret-key-value' }

/** Asserts the contract and a successful result, and returns its `data`. */
function dataOf(
  result: Parameters<typeof assertContract>[0]
): Record<string, unknown> {
  const json = assertContract(result)
  assert.ok('data' in json, `expected data: ${result.stdout}`)
  return json.data as Record<string, unknown>
}

describe('results', () => {
  test('writes one JSON result with defaults, positionals, and next steps', async () => {
    const result = await invoke(cli, ['artifacts', 'put', './a.txt'], {
      env: KEY,
    })
    assert.deepEqual(assertContract(result), {
      data: { ref: 'ref-2', url: 'https://example.com/./a.txt' },
      next: [
        {
          by: 'agent',
          command: 'acme artifacts get ref-2',
          description: 'Inspect it',
        },
      ],
    })
    assert.equal(result.exitCode, 0)
  })

  test('converts flag values to the schema types', async () => {
    const result = await invoke(
      cli,
      ['artifacts', 'put', 'a', '--copies', '3', '--tags', 'x', '--tags=y'],
      { env: KEY }
    )
    const data = dataOf(result)
    assert.equal(data.ref, 'ref-3')
    assert.deepEqual(data.tags, ['x', 'y'])
  })

  test('assigns variadic positionals and boolean flags', async () => {
    const result = await invoke(cli, [
      'artifacts',
      'label',
      'id1',
      'a',
      'b',
      '--force',
    ])
    assert.deepEqual(assertContract(result), {
      data: { id: 'id1', labels: ['a', 'b'], force: true },
    })
  })

  test('accepts positional fields as flags', async () => {
    const result = await invoke(cli, ['artifacts', 'get', '--id', 'x1'])
    assert.equal(dataOf(result).id, 'x1')
  })

  test('accepts framework flags before the command path', async () => {
    const result = await invoke(cli, ['--json', 'artifacts', 'get', 'x'])
    assert.equal(dataOf(result).id, 'x')
  })

  test('renders human output and next steps on the right streams', async () => {
    const result = await invoke(
      cli,
      ['artifacts', 'put', 'a', '--format', 'human'],
      {
        env: KEY,
      }
    )
    assert.equal(result.stdout, 'ref: ref-2\nurl: https://example.com/a\n')
    assert.match(
      result.stderr,
      /Next:\n {2}Inspect it\n {4}acme artifacts get ref-2/
    )
    assert.equal(result.exitCode, 0)
  })
})

describe('input validation', () => {
  test('reports every problem at once with field names and sources', async () => {
    const result = await invoke(
      cli,
      ['artifacts', 'put', '--copies', '9', '--entri', 'x', '--no-entry'],
      { env: { ...KEY, ACME_NETWORK: 'testnet' } }
    )
    const json = assertContract(result)
    const error = json.error as {
      code: string
      details: unknown[]
      retryable: boolean
    }
    assert.equal(error.code, 'invalid_input')
    assert.equal(error.retryable, false)
    assert.deepEqual(error.details, [
      {
        path: '--entri',
        source: 'flag',
        message: 'Unknown flag; did you mean --entry?',
      },
      {
        path: 'entry',
        source: 'flag',
        message: '--no-entry is only valid for boolean flags',
      },
      { path: 'path', message: 'Required; pass <path> or --path' },
      {
        path: 'copies',
        source: 'flag',
        message: 'Too big: expected number to be <=5',
      },
      {
        path: 'network',
        source: 'env:ACME_NETWORK',
        message: 'Invalid option: expected one of "mainnet"|"calibration"',
        expected: ['mainnet', 'calibration'],
      },
    ])
  })

  test('lists the allowed values of enum fields and array items', async () => {
    const command: Command = defineCommand({
      name: 'paint',
      description: 'Paint something',
      input: z.strictObject({
        color: z
          .enum(['red', 'blue'])
          .refine((color) => color !== 'blue', 'Blue is sold out'),
        accents: z.array(z.enum(['gold', 'silver'])).optional(),
      }),
      handler: async () => ({
        default: defineHandler(command, ({ ok }) => ok({})),
      }),
    })
    const paint = defineCli({
      name: 'acme',
      version: '1.0.0',
      commands: [command],
    })
    const invalid = assertContract(
      await invoke(paint, [
        'paint',
        '--color',
        'green',
        '--accents',
        'gold',
        '--accents',
        'bronze',
      ])
    )
    assert.deepEqual(
      (invalid.error as { details: { path: string; expected?: unknown }[] })
        .details,
      [
        {
          path: 'color',
          source: 'flag',
          message: 'Invalid option: expected one of "red"|"blue"',
          expected: ['red', 'blue'],
        },
        {
          path: 'accents.1',
          source: 'flag',
          message: 'Invalid option: expected one of "gold"|"silver"',
          expected: ['gold', 'silver'],
        },
      ]
    )
    // A member of the enum that fails another rule has nothing to list.
    const refused = assertContract(
      await invoke(paint, ['paint', '--color', 'blue'])
    )
    assert.deepEqual((refused.error as { details: unknown }).details, [
      { path: 'color', source: 'flag', message: 'Blue is sold out' },
    ])
  })

  test('rejects a value outside the schema range', async () => {
    const result = await invoke(
      cli,
      ['artifacts', 'put', 'a', '--copies', '9'],
      { env: KEY }
    )
    const error = assertContract(result).error as {
      details: unknown[]
      message: string
    }
    assert.deepEqual(error.details, [
      {
        path: 'copies',
        source: 'flag',
        message: 'Too big: expected number to be <=5',
      },
    ])
    assert.equal(error.message, 'copies: Too big: expected number to be <=5.')
  })

  test('rejects extra positionals', async () => {
    const result = await invoke(cli, ['artifacts', 'get', 'a', 'b'])
    const error = assertContract(result).error as { details: unknown[] }
    assert.deepEqual(error.details, [
      { path: 'b', source: 'positional', message: 'Unexpected argument' },
    ])
  })

  test('prints usage for humans and full help for agents on stderr', async () => {
    const human = await invoke(cli, ['artifacts', 'get', '--format', 'human'])
    assert.match(human.stderr, /Usage: acme artifacts get <id>/)
    assert.equal(human.stdout, '')
    const agent = await invoke(cli, ['artifacts', 'get'], {
      env: { AI_AGENT: 'codex' },
    })
    assert.match(agent.stderr, /Full schema: acme schema artifacts get/)
    assertContract(agent)
  })
})

describe('secrets and environment', () => {
  test('reads secrets only from the environment', async () => {
    const result = await invoke(cli, [
      'artifacts',
      'put',
      'a',
      '--private-key',
      'k',
    ])
    const error = assertContract(result).error as { details: unknown[] }
    assert.deepEqual(error.details, [
      {
        path: 'privateKey',
        source: 'flag',
        message: 'Secret values are read only from ACME_PRIVATE_KEY',
      },
    ])
  })

  test('explains how to supply a missing secret', async () => {
    const result = await invoke(cli, ['artifacts', 'put', 'a'])
    const error = assertContract(result).error as { details: unknown[] }
    assert.deepEqual(error.details, [
      { path: 'privateKey', message: 'Required; set ACME_PRIVATE_KEY' },
    ])
  })

  test('redacts secrets in debug output', async () => {
    const result = await invoke(cli, ['artifacts', 'put', 'a', '--debug'], {
      env: KEY,
    })
    assert.match(
      result.stderr,
      /privateKey = <redacted> \(env:ACME_PRIVATE_KEY\)/
    )
    assert.match(result.stderr, /copies = 2 \(default\)/)
    assert.doesNotMatch(result.stderr + result.stdout, /secret-key-value/)
  })
})

describe('--input', () => {
  test('merges JSON from stdin with flags', async () => {
    const result = await invoke(
      cli,
      ['artifacts', 'put', '--input', '-', '--entry', 'i.html'],
      {
        env: KEY,
        stdin: '{"path":"site","copies":4}',
      }
    )
    assert.equal(dataOf(result).ref, 'ref-4')
  })

  test('reads a file and rejects fields given twice', async () => {
    const file = join(tmpdir(), `clipact-input-${process.pid}.json`)
    await writeFile(file, '{"path":"site","copies":4,"privateKey":"k"}')
    const result = await invoke(
      cli,
      ['artifacts', 'put', 'a', '--input', file],
      { env: KEY }
    )
    const error = assertContract(result).error as { details: unknown[] }
    assert.deepEqual(error.details, [
      {
        path: 'path',
        source: 'input',
        message: 'Given both in --input and as an argument',
      },
      {
        path: 'privateKey',
        source: 'input',
        message: 'Secret values are read only from ACME_PRIVATE_KEY',
      },
    ])
  })

  test('rejects stdin used twice', async () => {
    const result = await invoke(
      cli,
      ['artifacts', 'put', '-', '--input', '-'],
      {
        env: KEY,
        stdin: '{}',
      }
    )
    const error = assertContract(result).error as {
      details: { path: string }[]
    }
    assert.ok(error.details.some((issue) => issue.path === '--input'))
  })
})

describe('confirmation and dry runs', () => {
  const mainnet = { ...KEY, ACME_NETWORK: 'mainnet' }

  test('requires --yes without a human and returns user approval then agent rerun', async () => {
    const result = await invoke(cli, ['artifacts', 'put', 'my file.txt'], {
      env: mainnet,
    })
    assert.deepEqual(assertContract(result), {
      error: {
        code: 'confirmation_required',
        message: 'Spends mainnet funds for 2 copies. Confirm with --yes.',
        retryable: false,
        details: { reason: 'Spends mainnet funds for 2 copies.' },
      },
      next: [
        {
          by: 'user',
          description: 'Approve: Spends mainnet funds for 2 copies.',
        },
        {
          by: 'agent',
          command: "acme artifacts put 'my file.txt' --yes",
          description: 'Run after the user agrees',
        },
      ],
    })
  })

  test('places --yes before -- and quotes single quotes in the agent rerun step', async () => {
    const result = await invoke(
      cli,
      ['artifacts', 'put', '--', "it's a file.txt"],
      { env: mainnet }
    )
    assert.deepEqual(assertContract(result).next, [
      {
        by: 'user',
        description: 'Approve: Spends mainnet funds for 2 copies.',
      },
      {
        by: 'agent',
        command: "acme artifacts put --yes -- 'it'\\''s a file.txt'",
        description: 'Run after the user agrees',
      },
    ])
  })

  test('agent detection never skips confirmation', async () => {
    const result = await invoke(cli, ['artifacts', 'put', 'a'], {
      env: { ...mainnet, CLAUDECODE: '1' },
    })
    assert.equal(
      (assertContract(result).error as { code: string }).code,
      'confirmation_required'
    )
  })

  test('runs with --yes or --dry-run', async () => {
    const yes = await invoke(cli, ['artifacts', 'put', 'a', '--yes'], {
      env: mainnet,
    })
    assert.ok('data' in assertContract(yes))
    const dry = await invoke(cli, ['artifacts', 'put', 'a', '--dry-run'], {
      env: mainnet,
    })
    assert.equal(dataOf(dry).ref, 'dry-run')
  })

  test('rejects --yes and --dry-run on commands that do not support them', async () => {
    const result = await invoke(cli, [
      'artifacts',
      'get',
      'a',
      '--yes',
      '--dry-run',
    ])
    const error = assertContract(result).error as {
      details: { path: string }[]
    }
    assert.deepEqual(
      error.details.map((issue) => issue.path),
      ['--yes', '--dry-run']
    )
  })
})

describe('errors', () => {
  test('renders a CliError with its next steps', async () => {
    const result = await invoke(cli, ['artifacts', 'put', 'broke'], {
      env: KEY,
    })
    assert.deepEqual(assertContract(result), {
      error: {
        code: 'insufficient_funds',
        message: 'The payer cannot cover the lockup.',
        retryable: false,
      },
      next: [
        { by: 'user', command: 'acme auth fund', description: 'Add funds' },
      ],
    })
    assert.match(result.stderr, /^acme: The payer cannot cover the lockup\.\n$/)
  })

  test('marks transient errors retryable only for safe commands', async () => {
    const read = await invoke(cli, ['artifacts', 'get', 'busy'])
    assert.deepEqual(assertContract(read).error, {
      code: 'rate_limited',
      message: 'Slow down.',
      retryable: true,
      retryAfterSeconds: 3,
    })
    const write = await invoke(cli, ['artifacts', 'put', 'slow'], { env: KEY })
    assert.equal(
      (assertContract(write).error as { retryable: boolean }).retryable,
      false
    )
  })

  test('maps third-party errors with the lazy mapError hook', async () => {
    const result = await invoke(cli, ['artifacts', 'get', 'missing'])
    assert.deepEqual(assertContract(result).error, {
      code: 'not_found',
      message: 'No artifact missing',
      retryable: false,
    })
  })

  test('turns unexpected errors into internal_error', async () => {
    const result = await invoke(cli, ['artifacts', 'get', 'boom'])
    const json = assertContract(result)
    assert.equal((json.error as { code: string }).code, 'internal_error')
    assert.doesNotMatch(result.stderr, /at .*get\.run\.ts/)
    const debug = await invoke(cli, ['artifacts', 'get', 'boom', '--debug'])
    assert.match(debug.stderr, /get\.run\.ts/)
  })

  test('strict mode flags contract violations', async () => {
    for (const [kind, message] of [
      ['output', /output does not match the schema/],
      ['code', /"undeclared" is not declared/],
      ['retryable', /neither readOnly nor idempotent/],
    ] as const) {
      const result = await invoke(cli, ['broken', kind])
      const error = assertContract(result).error as {
        code: string
        message: string
      }
      assert.equal(error.code, 'internal_error')
      assert.match(error.message, message)
    }
  })

  test('suggests the closest command and lists the commands', async () => {
    const result = await invoke(cli, ['artifact', 'put'])
    const json = assertContract(result)
    const error = json.error as { message: string; details: unknown }
    assert.equal(
      error.message,
      'Unknown command "acme artifact". Did you mean "artifacts"?'
    )
    assert.deepEqual(error.details, [
      {
        path: 'command',
        message: 'Unknown command "artifact"',
        expected: leaves(cli.root).map((leaf) => leaf.path),
      },
    ])
    assert.deepEqual(json.next, [
      {
        by: 'agent',
        command: 'acme artifacts --help',
        description: 'Show help for "artifacts"',
      },
      {
        by: 'agent',
        command: 'acme schema --list',
        description: 'List all commands with descriptions',
      },
    ])
  })

  test('points an unknown command in a group to the group schema', async () => {
    const json = assertContract(await invoke(cli, ['artifacts', 'nope']))
    assert.deepEqual(
      (json.error as { details: { expected: unknown }[] }).details[0]?.expected,
      ['artifacts put', 'artifacts get', 'artifacts ls', 'artifacts label']
    )
    assert.deepEqual(json.next, [
      {
        by: 'agent',
        command: 'acme schema artifacts',
        description: 'List the "artifacts" commands with descriptions',
      },
    ])
  })

  test('a group without a command is a usage error in every mode', async () => {
    const machine = await invoke(cli, ['artifacts'])
    assert.equal(machine.exitCode, 1)
    const json = assertContract(machine)
    assert.deepEqual(json, {
      error: {
        code: 'invalid_input',
        message: 'Missing command after "acme artifacts".',
        retryable: false,
        details: [
          {
            path: 'command',
            message: 'Missing command',
            expected: [
              'artifacts put',
              'artifacts get',
              'artifacts ls',
              'artifacts label',
            ],
          },
        ],
      },
      next: [
        {
          by: 'agent',
          command: 'acme schema artifacts',
          description: 'List the "artifacts" commands with descriptions',
        },
      ],
    })

    const human = await invoke(cli, ['artifacts', '--format', 'human'])
    assert.equal(human.exitCode, 1)
    assert.equal(human.stdout, '')
    assert.match(human.stderr, /Commands:\n {2}artifacts put/)
    assert.match(
      human.stderr,
      /Error: Missing command after "acme artifacts"\. \(invalid_input\)/
    )

    const help = await invoke(cli, ['artifacts', '--help', '--format', 'human'])
    assert.equal(help.exitCode, 0)
    assert.match(help.stdout, /Commands:\n {2}artifacts put/)
  })

  test('the root without a command is a usage error in every mode', async () => {
    const json = assertContract(await invoke(cli, []))
    assert.deepEqual(json.error, {
      code: 'invalid_input',
      message: 'Missing command after "acme".',
      retryable: false,
      details: [
        {
          path: 'command',
          message: 'Missing command',
          expected: leaves(cli.root).map((leaf) => leaf.path),
        },
      ],
    })
    assert.deepEqual(json.next, [
      {
        by: 'agent',
        command: 'acme schema --list',
        description: 'List all commands with descriptions',
      },
    ])

    const human = await invoke(cli, ['--format', 'human'])
    assert.equal(human.exitCode, 1)
    assert.equal(human.stdout, '')
    assert.match(human.stderr, /Usage:\n {2}acme <command> \[flags\]/)
  })
})

describe('modes', () => {
  test('uses human output on a terminal and JSON for agents', async () => {
    const human = await invoke(cli, ['artifacts', 'get', 'x'], { tty: true })
    assert.equal(human.stdout, 'id: x\nsize: 42\n')
    const agent = await invoke(cli, ['artifacts', 'get', 'x'], {
      tty: true,
      env: { GEMINI_CLI: '1' },
    })
    assert.equal(dataOf(agent).id, 'x')
    const antigravity = await invoke(cli, ['artifacts', 'get', 'x'], {
      tty: true,
      env: { ANTIGRAVITY_AGENT: '1' },
    })
    assert.equal(dataOf(antigravity).id, 'x')
    const forced = await invoke(cli, ['artifacts', 'get', 'x', '--no-agent'], {
      tty: true,
      env: { GEMINI_CLI: '1' },
    })
    assert.equal(forced.stdout, 'id: x\nsize: 42\n')
    const envDisabled = await invoke(cli, ['artifacts', 'get', 'x'], {
      tty: true,
      env: { ANTIGRAVITY_AGENT: '1', ACME_AGENT: '0' },
    })
    assert.equal(envDisabled.stdout, 'id: x\nsize: 42\n')
    const formatOverride = await invoke(
      cli,
      ['artifacts', 'get', 'x', '--format', 'human'],
      {
        tty: true,
        env: { ANTIGRAVITY_AGENT: '1' },
      }
    )
    assert.equal(formatOverride.stdout, 'id: x\nsize: 42\n')
  })

  test('honors framework variables and rejects invalid values', async () => {
    const human = await invoke(cli, ['artifacts', 'get', 'x'], {
      env: { ACME_OUTPUT: 'human' },
    })
    assert.equal(human.stdout, 'id: x\nsize: 42\n')
    const invalid = await invoke(cli, ['artifacts', 'get', 'x'], {
      env: { ACME_OUTPUT: 'yaml', ACME_AGENT: 'maybe' },
    })
    assert.deepEqual(
      (assertContract(invalid).error as { details: unknown }).details,
      [
        {
          path: 'ACME_AGENT',
          source: 'env:ACME_AGENT',
          message: 'Expected 1, 0, true, or false',
        },
        {
          path: 'ACME_OUTPUT',
          source: 'env:ACME_OUTPUT',
          message: 'Expected json or human',
        },
      ]
    )
    const help = await invoke(cli, ['--help'], { env: { ACME_OUTPUT: 'yaml' } })
    assert.equal(help.exitCode, 0)
  })

  test('rejects conflicting format flags', async () => {
    const result = await invoke(cli, [
      'artifacts',
      'get',
      'x',
      '--json',
      '--format',
      'human',
    ])
    assert.equal(
      (assertContract(result).error as { code: string }).code,
      'invalid_input'
    )
  })
})

describe('discovery', () => {
  test('prints the version and help without loading handlers', async () => {
    const version = await invoke(cli, ['--version'])
    assert.equal(version.stdout, '1.2.3\n')
    const help = await invoke(cli, ['--help'])
    assert.match(help.stdout, /^acme 1\.2\.3: Example publishing CLI/)
    assert.match(
      help.stdout,
      /artifacts put {2,}Publish a file and return a link/
    )
  })

  test('renders command help in human and agent styles', async () => {
    const human = await invoke(cli, ['artifacts', 'put', '--help'])
    assert.match(
      human.stdout,
      /Usage:\n {2}acme artifacts put <path> \[flags\]/
    )
    assert.match(
      human.stdout,
      /--network <mainnet\|calibration> +Target network \(default: "calibration"; env: ACME_NETWORK\)/
    )
    assert.match(
      human.stdout,
      /--input <path> +Read input fields as a JSON object from a file, or - for stdin/
    )
    assert.match(
      human.stdout,
      /ACME_PRIVATE_KEY +Signing key \(secret, required\)/
    )
    assert.match(human.stdout, /Global flags:/)
    const agent = await invoke(cli, ['artifacts', 'put', '-h'], {
      env: { AI_AGENT: '1' },
    })
    assert.match(
      agent.stdout,
      /^acme artifacts put: Publish a file and return a link\n\nExamples:/
    )
    assert.match(
      agent.stdout,
      /--input <path> +Read input fields as a JSON object from a file, or - for stdin/
    )
    assert.match(
      agent.stdout,
      /Output fields: ref \(string\), url \(string\), tags \(array\)/
    )
    assert.match(agent.stdout, /Error codes: insufficient_funds, invalid_input/)
    assert.match(agent.stdout, /May require confirmation depending on input/)
  })

  test('lists commands and describes one command', async () => {
    const list = dataOf(await invoke(cli, ['schema', '--list']))
    assert.deepEqual(
      (list.commands as { command: string }[]).map((c) => c.command),
      [
        'artifacts put',
        'artifacts get',
        'artifacts ls',
        'artifacts label',
        'operations wait',
        'broken',
      ]
    )
    assert.deepEqual(
      (list.result as { $defs: Record<string, unknown> }).$defs.error,
      (RESULT_SCHEMA.$defs as Record<string, unknown>).error
    )
    const put = dataOf(await invoke(cli, ['schema', 'artifacts', 'put']))
    assert.equal(put.command, 'artifacts put')
    assert.deepEqual(put.positionals, ['path'])
    assert.deepEqual(put.secrets, ['privateKey'])
    assert.deepEqual(put.env, {
      network: 'ACME_NETWORK',
      privateKey: 'ACME_PRIVATE_KEY',
    })
    assert.deepEqual(put.confirm, { when: 'conditional' })
    assert.equal((put.input as { type: string }).type, 'object')
    assert.equal((put.output as { type: string }).type, 'object')
    const errors = put.errors as Record<
      string,
      { description: string | null; details: { type?: string } | null }
    >
    assert.deepEqual(Object.keys(errors), [
      'insufficient_funds',
      'invalid_input',
      'confirmation_required',
      'interrupted',
      'internal_error',
      'rate_limited',
      'service_unavailable',
      'timeout',
    ])
    assert.deepEqual(errors.insufficient_funds, {
      description: 'The payer cannot cover the storage lockup.',
      details: null,
    })
    assert.equal(errors.invalid_input?.details?.type, 'array')
  })

  test('schema rejects a path past a command', async () => {
    const extra = assertContract(
      await invoke(cli, ['schema', 'artifacts', 'put', 'extra'])
    )
    assert.equal((extra.error as { code: string }).code, 'invalid_input')
  })

  test('schema shows help like any command', async () => {
    for (const flag of ['--help', '-h']) {
      const result = await invoke(cli, ['schema', flag])
      assert.equal(result.exitCode, 0, flag)
      assert.match(result.stdout, /^acme schema: JSON Schema for a command/)
      assert.match(
        result.stdout,
        /Usage:\n {2}acme schema \[command\.\.\.\] \[flags\]/
      )
      assert.match(result.stdout, /--list/)
    }
  })

  test('schema describes itself but stays out of command lists', async () => {
    const own = dataOf(await invoke(cli, ['schema', 'schema']))
    assert.equal(own.command, 'schema')
    assert.deepEqual(own.positionals, ['command'])
    assert.equal(own.readOnly, true)
    const list = dataOf(await invoke(cli, ['schema']))
    assert.ok(
      !(list.commands as { command: string }[]).some((c) =>
        c.command.startsWith('schema')
      )
    )
    const help = await invoke(cli, ['--help'])
    const commands = help.stdout.split('Built-in:')[0] as string
    assert.doesNotMatch(commands, /^ {2}schema/m)
    assert.match(help.stdout, /Built-in:\n {2}schema \[command\.\.\.\]/)
  })

  test('schema prints one JSON object, pretty in human mode', async () => {
    const json = await invoke(cli, ['schema', 'artifacts', 'get'])
    assert.equal(json.stdout.trim().split('\n').length, 1)
    assert.equal(json.stderr, '')
    const human = await invoke(cli, [
      'schema',
      'artifacts',
      'get',
      '--format',
      'human',
    ])
    assert.equal(human.stdout, `${JSON.stringify(json.json?.data, null, 2)}\n`)
  })

  test('schema rejects unknown commands and flags', async () => {
    const unknown = assertContract(await invoke(cli, ['schema', 'nope']))
    assert.equal(
      (unknown.error as { message: string }).message,
      'Unknown command "acme nope".'
    )
    const flag = assertContract(await invoke(cli, ['schema', '--yes']))
    assert.equal((flag.error as { code: string }).code, 'invalid_input')
  })

  test('schema reports an unknown path in the deepest group it matched', async () => {
    const expected = [
      'artifacts put',
      'artifacts get',
      'artifacts ls',
      'artifacts label',
    ]
    const unknown = assertContract(
      await invoke(cli, ['schema', 'artifacts', 'nope'])
    )
    assert.deepEqual(unknown, {
      error: {
        code: 'invalid_input',
        message: 'Unknown command "acme artifacts nope".',
        retryable: false,
        details: [
          { path: 'command', message: 'Unknown command "nope"', expected },
        ],
      },
      next: [
        {
          by: 'agent',
          command: 'acme schema artifacts',
          description: 'List the "artifacts" commands with descriptions',
        },
      ],
    })
    const typo = assertContract(
      await invoke(cli, ['schema', 'artifacts', 'lst'])
    )
    assert.equal(
      (typo.error as { message: string }).message,
      'Unknown command "acme artifacts lst". Did you mean "ls"?'
    )
    assert.deepEqual(
      (typo.next as { command: string }[]).map((step) => step.command),
      ['acme artifacts ls --help', 'acme schema artifacts']
    )
  })

  test('schema rejects words after a command', async () => {
    const extra = assertContract(
      await invoke(cli, ['schema', 'artifacts', 'put', 'extra'])
    )
    const error = extra.error as {
      code: string
      message: string
      details: { expected: string[] }[]
    }
    assert.equal(error.code, 'invalid_input')
    assert.equal(
      error.message,
      'Unknown command "acme artifacts put extra". Did you mean "put"?'
    )
    assert.deepEqual(error.details[0]?.expected, [
      'artifacts put',
      'artifacts get',
      'artifacts ls',
      'artifacts label',
    ])
    assert.deepEqual(
      (extra.next as { command: string }[]).map((step) => step.command),
      ['acme artifacts put --help', 'acme schema artifacts']
    )
  })

  test('a CLI command named schema replaces the built-in', async () => {
    const command: Command = defineCommand({
      name: 'schema',
      description: 'Custom schema',
      handler: async () => ({
        default: defineHandler(command, ({ ok }) => ok({ custom: true })),
      }),
    })
    const custom = defineCli({
      name: 'acme',
      version: '1.0.0',
      commands: [command],
    })
    assert.deepEqual(assertContract(await invoke(custom, ['schema'])), {
      data: { custom: true },
    })
    const help = await invoke(custom, ['--help'])
    assert.match(help.stdout, /Commands:\n {2}schema +Custom schema/)
  })

  test('schema works with invalid framework variables', async () => {
    const result = await invoke(cli, ['schema', 'artifacts', 'get'], {
      env: { ACME_AGENT: 'maybe' },
    })
    assert.ok('data' in assertContract(result))
  })

  test('definitions are valid and schemas are stable', () => {
    assertDefinitions(cli)
    assert.deepEqual(Object.keys(schemas(cli)), [
      'artifacts put',
      'artifacts get',
      'artifacts ls',
      'artifacts label',
      'operations wait',
      'broken',
    ])
  })
})

describe('interruption', () => {
  test('reports the checkpoint next steps and the signal to re-raise', async () => {
    const controller = new AbortController()
    const pending = invoke(cli, ['operations', 'wait'], {
      signal: controller.signal,
    })
    setTimeout(() => controller.abort('SIGTERM'), 20)
    const result = await pending
    assert.equal(result.signal, 'SIGTERM')
    assert.deepEqual(result.json, {
      error: {
        code: 'interrupted',
        message: 'Interrupted by SIGTERM.',
        retryable: false,
      },
      next: [
        {
          by: 'agent',
          command: 'acme operations resume op_1',
          description: 'Resume the operation',
        },
      ],
    })
    assert.match(
      result.stderr,
      /acme: started op_1; if interrupted, run: acme operations resume op_1/
    )
  })
})

describe('input hardening', () => {
  test('accepts only decimal numbers', async () => {
    for (const value of ['0x2', ' 2', '', '2px']) {
      const result = await invoke(
        cli,
        ['artifacts', 'put', 'a', `--copies=${value}`],
        { env: KEY }
      )
      assert.equal(
        (assertContract(result).error as { code: string }).code,
        'invalid_input',
        value
      )
    }
    const scientific = await invoke(
      cli,
      ['artifacts', 'put', 'a', '--copies', '3e0'],
      { env: KEY }
    )
    assert.equal(dataOf(scientific).ref, 'ref-3')
  })

  test('rejects control characters on the command line but not in --input', async () => {
    const flag = await invoke(cli, ['artifacts', 'put', 'a\u001b[31m'], {
      env: KEY,
    })
    assert.deepEqual(
      (assertContract(flag).error as { details: unknown }).details,
      [
        {
          path: 'path',
          source: 'positional',
          message: 'Contains control characters',
        },
      ]
    )
    const input = await invoke(cli, ['artifacts', 'put', '--input', '-'], {
      env: KEY,
      stdin: JSON.stringify({ path: 'line\u0007bell' }),
    })
    assert.ok('data' in assertContract(input))
  })

  test('reports only the cause when --input cannot be used', async () => {
    const result = await invoke(cli, ['artifacts', 'put', '--input', '-'], {
      env: KEY,
      stdin: '{',
    })
    const error = assertContract(result).error as {
      message: string
      details: unknown[]
    }
    assert.deepEqual(error.details, [
      { path: '--input', source: 'input', message: 'Not valid JSON' },
    ])
    assert.equal(error.message, '--input: Not valid JSON.')
  })

  test('does not double punctuation', async () => {
    const result = await invoke(cli, ['artifacts', 'get', 'x', '--idd', 'y'])
    assert.equal(
      (assertContract(result).error as { message: string }).message,
      '--idd: Unknown flag; did you mean --id?'
    )
  })

  test('an interruption while waiting for --input on stdin ends the command', async () => {
    const controller = new AbortController()
    const never = new PassThrough()
    setTimeout(() => controller.abort('SIGTERM'), 20)
    const result = await invoke(cli, ['artifacts', 'put', '--input', '-'], {
      env: KEY,
      stdin: never,
      signal: controller.signal,
    })
    assert.equal(result.signal, 'SIGTERM')
    assert.equal(
      (result.json?.error as { code: string } | undefined)?.code,
      'interrupted'
    )
  })

  test('agents get group help on stderr after a routing error', async () => {
    const result = await invoke(cli, ['artifacts', 'pt'], {
      env: { AI_AGENT: 'codex' },
    })
    assertContract(result)
    assert.match(result.stderr, /Commands:\n {2}artifacts put/)
  })
})

describe('review fixes', () => {
  test('switches with a value are rejected, so --yes=false never approves', async () => {
    const result = await invoke(cli, ['artifacts', 'put', 'a', '--yes=false'], {
      env: { ...KEY, ACME_NETWORK: 'mainnet' },
    })
    const error = assertContract(result).error as {
      code: string
      details: unknown
    }
    assert.equal(error.code, 'invalid_input')
    assert.deepEqual(error.details, [
      { path: '--yes', source: 'flag', message: '--yes does not take a value' },
    ])
    for (const flag of ['--dry-run=0', '--debug=1', '--json=true']) {
      const other = await invoke(cli, ['artifacts', 'put', 'a', flag], {
        env: KEY,
      })
      assert.equal(
        (assertContract(other).error as { code: string }).code,
        'invalid_input',
        flag
      )
    }
  })

  test('decodes multi-byte characters split across stdin chunks', async () => {
    const bytes = Buffer.from(JSON.stringify({ path: 'café' }))
    const split = bytes.indexOf(0xc3) + 1 // between the two bytes of "é"
    const stdin = Readable.from([
      bytes.subarray(0, split),
      bytes.subarray(split),
    ])
    const result = await invoke(cli, ['artifacts', 'put', '--input', '-'], {
      env: KEY,
      stdin,
    })
    assert.equal(dataOf(result).url, 'https://example.com/café')
  })

  test('schema accepts --format with a separate value', async () => {
    for (const args of [
      ['schema', '--format', 'json'],
      ['schema', '--format', 'json', 'artifacts', 'get'],
      ['--format', 'json', 'schema', 'artifacts', 'get'],
    ]) {
      const result = await invoke(cli, args)
      assert.ok('data' in assertContract(result), args.join(' '))
    }
    const human = await invoke(cli, [
      'schema',
      'artifacts',
      'get',
      '--format',
      'human',
    ])
    assert.equal(JSON.parse(human.stdout).command, 'artifacts get')
  })
})

describe('result integrity', () => {
  test('returns a bare array as data and formats it for humans', async () => {
    const result = await invoke(cli, ['artifacts', 'ls'])
    assert.deepEqual(assertContract(result), {
      data: [{ id: 'a1' }, { id: 'a2' }],
    })
    const human = await invoke(cli, ['artifacts', 'ls', '--format', 'human'])
    assert.equal(
      human.stdout,
      `${JSON.stringify([{ id: 'a1' }, { id: 'a2' }], null, 2)}\n`
    )
  })

  test('strict mode checks details against the registry schema', async () => {
    const loose = await invoke(cli, ['broken', 'details'], { strict: false })
    assert.deepEqual(assertContract(loose).error, {
      code: 'invalid_input',
      message: 'Bad input.',
      retryable: false,
      details: { reason: 'not a list of issues' },
    })
    const strict = assertContract(await invoke(cli, ['broken', 'details']))
    assert.match(
      (strict.error as { message: string }).message,
      /^Contract violation: details of "invalid_input" do not match the schema/
    )
  })

  test('rejects a registry entry that redefines a built-in code', () => {
    assert.throws(
      () =>
        defineCli({
          name: 'acme',
          version: '1.0.0',
          commands: [],
          errors: { timeout: { description: 'Mine.' } },
        }),
      /Error code "timeout" is built in/
    )
  })

  test('assertDefinitions reports codes missing from the registry', () => {
    const command = defineCommand({
      name: 'x',
      description: 'X',
      errors: ['unknown_code'],
      handler: async () => ({ default: undefined }),
    })
    const unregistered = defineCli({
      name: 'acme',
      version: '1.0.0',
      commands: [command],
    })
    assert.throws(
      () => assertDefinitions(unregistered),
      /error code "unknown_code" is not in the CLI's errors registry/
    )
  })

  test('assertDefinitions reports outputs that are not objects and unconvertible details', () => {
    const command = defineCommand({
      name: 'x',
      description: 'X',
      output: z.string(),
      errors: ['big'],
      handler: async () => ({ default: undefined }),
    })
    const invalid = defineCli({
      name: 'acme',
      version: '1.0.0',
      commands: [command],
      errors: {
        big: { description: 'Big.', details: z.object({ n: z.bigint() }) },
      },
    })
    assert.throws(
      () => assertDefinitions(invalid),
      (error: Error) =>
        /"x": output must be an object or an array schema/.test(
          error.message
        ) && /"big": the details schema cannot be converted/.test(error.message)
    )
  })

  test('strict mode rejects data that is not an object or an array', async () => {
    const command: Command = defineCommand({
      name: 'x',
      description: 'X',
      handler: async () => ({
        default: defineHandler(command, ({ ok }) => ok('text' as never)),
      }),
    })
    const scalar = defineCli({
      name: 'acme',
      version: '1.0.0',
      commands: [command],
    })
    const strict = assertContract(await invoke(scalar, ['x']))
    assert.equal(
      (strict.error as { message: string }).message,
      'Contract violation: data must be an object or an array.'
    )
    const loose = await invoke(scalar, ['x'], { strict: false })
    assert.throws(
      () => assertContract(loose),
      /"data" must be an object or an array/
    )
  })

  test('assertContract checks the fields of error and next', () => {
    const run = (json: unknown, exitCode: number) => ({
      exitCode,
      signal: null,
      stdout: `${JSON.stringify(json)}\n`,
      stderr: '',
      json: json as Record<string, unknown>,
    })
    assert.throws(
      () => assertContract(run({ error: { code: 'x', message: 'X.' } }, 1)),
      /error must have "retryable"/
    )
    assert.throws(
      () =>
        assertContract(
          run(
            { error: { code: 'x', message: 'X.', retryable: false, ok: 1 } },
            1
          )
        ),
      /error has an unknown key "ok"/
    )
    assert.throws(
      () => assertContract(run({ data: {}, next: [{ by: 'agent' }] }, 0)),
      /next\[0\] must have "description"/
    )
  })

  test('the registry is exposed once, and an own skills command owns skill_conflict', () => {
    const skills = new URL('./fixtures/skills/', import.meta.url)
    const builtIn = defineCli({
      name: 'acme',
      version: '1.0.0',
      commands: [],
      skills,
    })
    assert.ok('skill_conflict' in builtIn.errors)
    assert.ok('timeout' in builtIn.errors)
    assert.ok(Object.isFrozen(BUILTIN_ERROR_CODES))

    const command = defineCommand({
      name: 'skills',
      description: 'My skills',
      errors: ['skill_conflict'],
      handler: async () => ({ default: undefined }),
    })
    const own = defineCli({
      name: 'acme',
      version: '1.0.0',
      commands: [command],
      skills,
      errors: { skill_conflict: { description: 'Mine.' } },
    })
    assert.equal(own.errors.skill_conflict?.description, 'Mine.')
    assert.equal(own.errors.skill_conflict?.details, undefined)
  })

  test('a result that cannot be serialized becomes internal_error', async () => {
    const result = await invoke(cli, ['broken', 'bigint'], { strict: false })
    const json = assertContract(result)
    assert.equal(result.exitCode, 1)
    assert.equal((json.error as { code: string }).code, 'internal_error')
    assert.match(
      (json.error as { message: string }).message,
      /serialize a BigInt/
    )
  })
})
