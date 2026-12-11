import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import * as z from 'zod'
import {
  defineCli,
  defineCommand,
  defineGroup,
  defineHandler,
  type Handler,
} from '../src/index.ts'
import {
  assertContract,
  assertDefinitions,
  exec,
  invoke,
} from '../src/testing.ts'

const SECRET_BIN = fileURLToPath(
  new URL('./fixtures/secret-bin.ts', import.meta.url)
)

const importGrant = defineCommand({
  name: 'import',
  description: 'Import a grant token',
  examples: ['acme grants import --grant-file -'],
  input: z.strictObject({
    target: z.string().optional().describe('Target profile or path'),
    label: z.string().default('default').describe('Grant label'),
    grant: z
      .string()
      .default('should-never-appear')
      .meta({ examples: ['secret-example'] })
      .describe('Grant token'),
  }),
  positionals: ['target'],
  env: { grant: 'ACME_GRANT' },
  secrets: ['grant'],
  secretFiles: ['grant'],
  confirm: (input) =>
    input.label === 'prod' ? 'Overwrites production grant.' : undefined,
  output: z.object({
    label: z.string(),
    target: z.string().optional(),
    grant: z.string(),
  }),
  handler: async (): Promise<{ default: Handler }> => ({
    default: defineHandler(importGrant, ({ input, ok }) =>
      ok({ label: input.label, target: input.target, grant: input.grant })
    ),
  }),
})

const requiredImport = defineCommand({
  name: 'require',
  description: 'Import a required grant token',
  input: z.strictObject({
    target: z.string().optional().describe('Target path'),
    grant: z.string().describe('Grant token'),
  }),
  positionals: ['target'],
  env: { grant: 'ACME_GRANT' },
  secrets: ['grant'],
  secretFiles: ['grant'],
  output: z.object({ target: z.string().optional(), grant: z.string() }),
  handler: async (): Promise<{ default: Handler }> => ({
    default: defineHandler(requiredImport, ({ input, ok }) =>
      ok({ target: input.target, grant: input.grant })
    ),
  }),
})

const fileOnly = defineCommand({
  name: 'login',
  description: 'Log in with a token file or stdin',
  input: z.strictObject({
    sessionKey: z.string().describe('Session key'),
  }),
  secrets: ['sessionKey'],
  secretFiles: ['sessionKey'],
  output: z.object({ length: z.number(), value: z.string() }),
  handler: async (): Promise<{ default: Handler }> => ({
    default: defineHandler(fileOnly, ({ input, ok }) =>
      ok({ length: input.sessionKey.length, value: input.sessionKey })
    ),
  }),
})

const optionalFileOnly = defineCommand({
  name: 'optional',
  description: 'Optional secret file',
  input: z.strictObject({
    token: z.string().optional().describe('Optional token'),
  }),
  secrets: ['token'],
  secretFiles: ['token'],
  output: z.object({ hasToken: z.boolean() }),
  handler: async (): Promise<{ default: Handler }> => ({
    default: defineHandler(optionalFileOnly, ({ input, ok }) =>
      ok({ hasToken: input.token !== undefined })
    ),
  }),
})

const pairSecrets = defineCommand({
  name: 'pair',
  description: 'Accept two secret files',
  input: z.strictObject({
    apiKey: z.string().describe('API key'),
    apiSecret: z.string().describe('API secret'),
  }),
  env: { apiKey: 'ACME_API_KEY', apiSecret: 'ACME_API_SECRET' },
  secrets: ['apiKey', 'apiSecret'],
  secretFiles: ['apiKey', 'apiSecret'],
  output: z.object({ apiKey: z.string(), apiSecret: z.string() }),
  handler: async (): Promise<{ default: Handler }> => ({
    default: defineHandler(pairSecrets, ({ input, ok }) =>
      ok({ apiKey: input.apiKey, apiSecret: input.apiSecret })
    ),
  }),
})

const envOnly = defineCommand({
  name: 'env-only',
  description: 'Env-only secret command',
  input: z.strictObject({
    token: z.string().describe('Token'),
  }),
  env: { token: 'ACME_TOKEN' },
  secrets: ['token'],
  output: z.object({ ok: z.boolean() }),
  handler: async (): Promise<{ default: Handler }> => ({
    default: defineHandler(envOnly, ({ ok }) => ok({ ok: true })),
  }),
})

const cli = defineCli({
  name: 'acme',
  version: '1.0.0',
  commands: [
    defineGroup({
      name: 'grants',
      description: 'Manage grants',
      commands: [
        importGrant,
        requiredImport,
        fileOnly,
        optionalFileOnly,
        pairSecrets,
        envOnly,
      ],
    }),
  ],
  telemetry: {
    sender: new URL('./fixtures/telemetry-sender.ts', import.meta.url),
  },
})

/** Creates a temp file with the given contents and returns its path. */
async function tempFile(name: string, content: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'clipact-secret-file-'))
  const file = join(dir, name)
  await writeFile(file, content)
  return file
}

/** Creates a readable stream that stays open without emitting data or EOF. */
function openStdin(): Readable {
  return new Readable({
    read() {
      // Intentionally left open to verify non-blocking errors and signal abort.
    },
  })
}

describe('secretFiles', () => {
  test('definitions are valid', () => {
    assertDefinitions(cli)
  })

  test('reads a secret from a file and trims a single trailing newline', async () => {
    const lf = await tempFile('lf.txt', 'fgr1_secret_lf\n')
    const crlf = await tempFile('crlf.txt', 'fgr1_secret_crlf\r\n')
    const bare = await tempFile('bare.txt', 'fgr1_secret_bare')
    const doubleNewline = await tempFile('double.txt', 'line1\nline2\n\n')
    const spaces = await tempFile('spaces.txt', '  padded secret  \n')

    for (const [file, expected] of [
      [lf, 'fgr1_secret_lf'],
      [crlf, 'fgr1_secret_crlf'],
      [bare, 'fgr1_secret_bare'],
      [doubleNewline, 'line1\nline2\n'],
      [spaces, '  padded secret  '],
    ] as const) {
      const result = await invoke(cli, [
        'grants',
        'require',
        '--grant-file',
        file,
      ])
      assert.equal(
        (assertContract(result).data as { grant: string }).grant,
        expected
      )
    }

    const eq = await invoke(cli, ['grants', 'require', `--grant-file=${lf}`])
    assert.equal(
      (assertContract(eq).data as { grant: string }).grant,
      'fgr1_secret_lf'
    )
  })

  test('reads a secret from stdin with "-" and supports chunked UTF-8', async () => {
    const result = await invoke(cli, ['grants', 'require', '--grant-file=-'], {
      stdin: 'fgr1_from_stdin\r\n',
    })
    assert.equal(
      (assertContract(result).data as { grant: string }).grant,
      'fgr1_from_stdin'
    )

    const bytes = Buffer.from('token-é-🔑\n', 'utf8')
    const chunked = Readable.from([bytes.subarray(0, 7), bytes.subarray(7)])
    const utf8 = await invoke(cli, ['grants', 'require', '--grant-file', '-'], {
      stdin: chunked,
    })
    assert.equal(
      (assertContract(utf8).data as { grant: string }).grant,
      'token-é-🔑'
    )

    const onTty = await invoke(
      cli,
      ['grants', 'require', '--grant-file', '-', '--json'],
      { tty: true, stdin: openStdin() }
    )
    assert.deepEqual(
      (assertContract(onTty).error as { details: unknown[] }).details,
      [
        {
          path: 'grant',
          source: 'flag',
          message:
            '--grant-file - cannot read from a terminal; pipe stdin or pass a file path',
        },
      ]
    )
  })

  test('supports file-only secrets without an env mapping and optional secrets', async () => {
    const file = await tempFile('session.key', 'sess_camel_secret\n')
    const fromFile = await invoke(cli, [
      'grants',
      'login',
      '--session-key-file',
      file,
    ])
    assert.deepEqual(assertContract(fromFile).data, {
      length: 'sess_camel_secret'.length,
      value: 'sess_camel_secret',
    })

    const fromStdin = await invoke(
      cli,
      ['grants', 'login', '--session-key-file', '-'],
      { stdin: 'sess_stdin\n' }
    )
    assert.equal(
      (assertContract(fromStdin).data as { value: string }).value,
      'sess_stdin'
    )

    const missing = await invoke(cli, ['grants', 'login'])
    assert.deepEqual(
      (assertContract(missing).error as { details: unknown[] }).details,
      [
        {
          path: 'sessionKey',
          message: 'Required; pass --session-key-file <file|->',
        },
      ]
    )

    const optionalOmitted = await invoke(cli, ['grants', 'optional'])
    assert.deepEqual(assertContract(optionalOmitted).data, { hasToken: false })
  })

  test('combines --input - with a secret file path and --input <file> with secret stdin', async () => {
    const secretFile = await tempFile('grant.txt', 'fgr1_file_secret\n')
    const withInputStdin = await invoke(
      cli,
      ['grants', 'require', '--input', '-', '--grant-file', secretFile],
      { stdin: '{"target":"profile-a"}' }
    )
    assert.deepEqual(assertContract(withInputStdin).data, {
      target: 'profile-a',
      grant: 'fgr1_file_secret',
    })

    const inputFile = await tempFile('input.json', '{"target":"profile-b"}')
    const withSecretStdin = await invoke(
      cli,
      ['grants', 'require', '--input', inputFile, '--grant-file', '-'],
      { stdin: 'fgr1_stdin_secret\n' }
    )
    assert.deepEqual(assertContract(withSecretStdin).data, {
      target: 'profile-b',
      grant: 'fgr1_stdin_secret',
    })
  })

  test('redacts secrets in --debug with file:<path>, stdin, and env sources', async () => {
    const secret = 'fgr1_super_redacted_secret'
    const file = await tempFile('secret.txt', `${secret}\n`)

    const fromFile = await invoke(cli, [
      'grants',
      'require',
      '--grant-file',
      file,
      '--debug',
    ])
    assert.match(
      fromFile.stderr,
      new RegExp(
        `grant = <redacted> \\(file:${file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\)`
      )
    )
    assert.doesNotMatch(fromFile.stderr, new RegExp(secret))

    const fromStdin = await invoke(
      cli,
      ['grants', 'require', '--grant-file', '-', '--debug'],
      { stdin: `${secret}\n` }
    )
    assert.match(fromStdin.stderr, /grant = <redacted> \(stdin\)/)
    assert.doesNotMatch(fromStdin.stderr, new RegExp(secret))

    const fromEnv = await invoke(cli, ['grants', 'require', '--debug'], {
      env: { ACME_GRANT: secret },
    })
    assert.match(fromEnv.stderr, /grant = <redacted> \(env:ACME_GRANT\)/)
    assert.doesNotMatch(fromEnv.stderr, new RegExp(secret))
  })

  test('keeps secret values out of confirmation_required next commands', async () => {
    const secret = 'fgr1_never_in_next'
    const file = await tempFile('prod.txt', `${secret}\n`)
    const result = await invoke(cli, [
      'grants',
      'import',
      '--label',
      'prod',
      '--grant-file',
      file,
    ])
    const json = assertContract(result)
    assert.equal((json.error as { code: string }).code, 'confirmation_required')
    assert.doesNotMatch(result.stdout + result.stderr, new RegExp(secret))
    const next = json.next as { by: string; command?: string }[]
    assert.equal(next[0]?.by, 'user')
    assert.equal(next[0]?.command, undefined)
    assert.equal(next[1]?.by, 'agent')
    assert.ok(next[1]?.command?.includes('--grant-file'))
    assert.ok(next[1]?.command?.includes('--yes'))
  })

  test('still rejects regular secret value flags and --input JSON keys', async () => {
    const byFlag = await invoke(cli, ['grants', 'require', '--grant', 'nope'])
    assert.deepEqual(
      (assertContract(byFlag).error as { details: unknown[] }).details,
      [
        {
          path: 'grant',
          source: 'flag',
          message:
            'Secret values are read only from ACME_GRANT or --grant-file <file|->',
        },
      ]
    )

    const fileOnlyFlag = await invoke(cli, [
      'grants',
      'login',
      '--session-key',
      'nope',
    ])
    assert.deepEqual(
      (assertContract(fileOnlyFlag).error as { details: unknown[] }).details,
      [
        {
          path: 'sessionKey',
          source: 'flag',
          message:
            'Secret values are read only from --session-key-file <file|->',
        },
      ]
    )

    const byInput = await invoke(cli, ['grants', 'require', '--input', '-'], {
      stdin: '{"grant":"nope"}',
    })
    assert.deepEqual(
      (assertContract(byInput).error as { details: unknown[] }).details,
      [
        {
          path: 'grant',
          source: 'input',
          message:
            'Secret values are read only from ACME_GRANT or --grant-file <file|->',
        },
      ]
    )

    const typo = await invoke(cli, ['grants', 'require', '--grant-fil', 'x'])
    const typoDetails = (
      assertContract(typo).error as { details: { message: string }[] }
    ).details
    assert.ok(
      typoDetails.some((issue) =>
        issue.message.includes('did you mean --grant-file?')
      )
    )
  })

  test('enforces the single-stdin rule without blocking on open stdin', async () => {
    const never = openStdin()

    const withInput = await invoke(
      cli,
      ['grants', 'require', '--input', '-', '--grant-file', '-'],
      { stdin: never }
    )
    assert.deepEqual(
      (assertContract(withInput).error as { details: unknown[] }).details,
      [
        {
          path: 'grant',
          source: 'flag',
          message:
            'Only one source can read stdin; "-" is also used by --input',
        },
      ]
    )

    const withPositional = await invoke(
      cli,
      ['grants', 'require', '-', '--grant-file', '-'],
      { stdin: never }
    )
    assert.deepEqual(
      (assertContract(withPositional).error as { details: unknown[] }).details,
      [
        {
          path: 'grant',
          source: 'flag',
          message:
            'Only one source can read stdin; "-" is also used as an argument',
        },
      ]
    )

    const twoSecrets = await invoke(
      cli,
      ['grants', 'pair', '--api-key-file', '-', '--api-secret-file', '-'],
      { stdin: never }
    )
    assert.deepEqual(
      (assertContract(twoSecrets).error as { details: unknown[] }).details,
      [
        {
          path: 'apiSecret',
          source: 'flag',
          message:
            'Only one source can read stdin; "-" is also used by --api-key-file',
        },
      ]
    )
  })

  test('rejects secrets provided through more than one source', async () => {
    const file = await tempFile('dup.txt', 'from-file\n')
    const envAndFile = await invoke(
      cli,
      ['grants', 'require', '--grant-file', file],
      { env: { ACME_GRANT: 'from-env' } }
    )
    assert.deepEqual(
      (assertContract(envAndFile).error as { details: unknown[] }).details,
      [
        {
          path: 'grant',
          source: 'flag',
          message: 'Given both as --grant-file and in ACME_GRANT',
        },
      ]
    )

    // Stdin conflict with env fails immediately without blocking on open stdin.
    const never = openStdin()
    const envAndStdin = await invoke(
      cli,
      ['grants', 'require', '--grant-file', '-'],
      { env: { ACME_GRANT: 'from-env' }, stdin: never }
    )
    assert.deepEqual(
      (assertContract(envAndStdin).error as { details: unknown[] }).details,
      [
        {
          path: 'grant',
          source: 'flag',
          message: 'Given both as --grant-file and in ACME_GRANT',
        },
      ]
    )

    // An empty environment variable counts as unset, so --grant-file succeeds.
    const emptyEnv = await invoke(
      cli,
      ['grants', 'require', '--grant-file', file],
      { env: { ACME_GRANT: '' } }
    )
    assert.equal(
      (assertContract(emptyEnv).data as { grant: string }).grant,
      'from-file'
    )

    const repeatedFlag = await invoke(cli, [
      'grants',
      'require',
      '--grant-file',
      file,
      '--grant-file',
      file,
    ])
    assert.deepEqual(
      (assertContract(repeatedFlag).error as { details: unknown[] }).details,
      [
        {
          path: 'grant',
          source: 'flag',
          message: '--grant-file was given more than once',
        },
      ]
    )
  })

  test('reports unreadable files, empty secrets, malformed flags, and control characters', async () => {
    const missingFile = await invoke(cli, [
      'grants',
      'require',
      '--grant-file',
      '/no/such/clipact-secret.txt',
    ])
    const missingDetails = (
      assertContract(missingFile).error as {
        details: { path: string; source?: string; message: string }[]
      }
    ).details
    assert.equal(missingDetails.length, 1)
    assert.equal(missingDetails[0]?.path, 'grant')
    assert.equal(missingDetails[0]?.source, 'flag')
    assert.match(
      missingDetails[0]?.message ?? '',
      /^Cannot read \/no\/such\/clipact-secret\.txt:/
    )

    const emptyFile = await tempFile('empty.txt', '\r\n')
    const fromEmptyFile = await invoke(cli, [
      'grants',
      'require',
      '--grant-file',
      emptyFile,
    ])
    assert.deepEqual(
      (assertContract(fromEmptyFile).error as { details: unknown[] }).details,
      [
        {
          path: 'grant',
          source: `file:${emptyFile}`,
          message: 'Secret value is empty',
        },
      ]
    )

    const fromEmptyStdin = await invoke(
      cli,
      ['grants', 'require', '--grant-file', '-'],
      { stdin: '\n' }
    )
    assert.deepEqual(
      (assertContract(fromEmptyStdin).error as { details: unknown[] }).details,
      [
        {
          path: 'grant',
          source: 'stdin',
          message: 'Secret value is empty',
        },
      ]
    )

    const noValue = await invoke(cli, ['grants', 'require', '--grant-file'])
    assert.deepEqual(
      (assertContract(noValue).error as { details: unknown[] }).details,
      [
        {
          path: 'grant',
          source: 'flag',
          message: '--grant-file requires a value',
        },
      ]
    )

    const emptyFlagValue = await invoke(cli, [
      'grants',
      'require',
      '--grant-file=',
    ])
    assert.deepEqual(
      (assertContract(emptyFlagValue).error as { details: unknown[] }).details,
      [
        {
          path: 'grant',
          source: 'flag',
          message: '--grant-file requires a value',
        },
      ]
    )

    const negated = await invoke(cli, ['grants', 'require', '--no-grant-file'])
    assert.deepEqual(
      (assertContract(negated).error as { details: unknown[] }).details,
      [
        {
          path: 'grant',
          source: 'flag',
          message: '--no-grant-file is only valid for boolean flags',
        },
      ]
    )

    const badChars = await tempFile(
      'ctrl.txt',
      'fgr1_ctrl_value\u001b[31mred\n'
    )
    const ctrl = await invoke(cli, [
      'grants',
      'require',
      '--grant-file',
      badChars,
    ])
    assert.deepEqual(
      (assertContract(ctrl).error as { details: unknown[] }).details,
      [
        {
          path: 'grant',
          source: `file:${badChars}`,
          message: 'Contains control characters',
        },
      ]
    )
    assert.doesNotMatch(ctrl.stdout + ctrl.stderr, /fgr1_ctrl_value/)
  })

  test('respects ctx.signal when aborted while reading stdin or a file', async () => {
    const controller = new AbortController()
    const never = openStdin()
    const pending = invoke(cli, ['grants', 'require', '--grant-file', '-'], {
      stdin: never,
      signal: controller.signal,
    })
    controller.abort('SIGTERM')
    const interrupted = await pending
    assert.equal(interrupted.signal, 'SIGTERM')
    assert.equal(
      (assertContract(interrupted).error as { code: string }).code,
      'interrupted'
    )

    const file = await tempFile('aborted.txt', 'val\n')
    const preAborted = new AbortController()
    preAborted.abort('SIGINT')
    const abortedFile = await invoke(
      cli,
      ['grants', 'require', '--grant-file', file],
      { signal: preAborted.signal }
    )
    assert.equal(abortedFile.signal, 'SIGINT')
    assert.equal(
      (assertContract(abortedFile).error as { code: string }).code,
      'interrupted'
    )
  })

  test('SIGTERM while waiting for --grant-file - on an open stdin ends the process', async () => {
    const result = await exec(SECRET_BIN, ['import', '--grant-file', '-'], {
      env: { ACME_TEST_READY: '1' },
      keepStdinOpen: true,
      kill: { signal: 'SIGTERM', when: 'signal handlers ready' },
      timeoutMs: 5000,
    })
    assert.equal(result.signal, 'SIGTERM')
    assert.equal(
      (assertContract(result).error as { code: string }).code,
      'interrupted'
    )
  })

  test('publishes secretFiles in schema and omits secret defaults and examples', async () => {
    const withFiles = (
      assertContract(await invoke(cli, ['schema', 'grants', 'import'])) as {
        data: Record<string, unknown>
      }
    ).data
    assert.deepEqual(withFiles.secrets, ['grant'])
    assert.deepEqual(withFiles.secretFiles, { grant: '--grant-file' })
    const grantSchema = (
      withFiles.input as {
        properties?: Record<string, Record<string, unknown>>
      }
    ).properties?.grant as Record<string, unknown>
    assert.equal('default' in grantSchema, false)
    assert.equal('examples' in grantSchema, false)

    const withoutFiles = (
      assertContract(await invoke(cli, ['schema', 'grants', 'env-only'])) as {
        data: Record<string, unknown>
      }
    ).data
    assert.deepEqual(withoutFiles.secrets, ['token'])
    assert.deepEqual(withoutFiles.secretFiles, {})
  })

  test('renders secret file flags in help, usage, completions, and telemetry', async () => {
    const bothHelp = await invoke(cli, ['grants', 'require', '--help'])
    assert.match(
      bothHelp.stdout,
      /Usage:\n {2}acme grants require \[target\] \[flags\]/
    )
    assert.match(
      bothHelp.stdout,
      /--grant-file <file\|-> +Grant token \(secret; file or stdin; required; env: ACME_GRANT\)/
    )
    assert.match(
      bothHelp.stdout,
      /ACME_GRANT +Grant token \(secret, required; or --grant-file <file\|->\)/
    )

    const fileOnlyHelp = await invoke(cli, ['grants', 'login', '--help'])
    assert.match(
      fileOnlyHelp.stdout,
      /Usage:\n {2}acme grants login --session-key-file <file\|->/
    )
    assert.match(
      fileOnlyHelp.stdout,
      /--session-key-file <file\|-> +Session key \(secret; file or stdin; required\)/
    )
    assert.doesNotMatch(fileOnlyHelp.stdout, /Environment:/)

    const optionalHelp = await invoke(cli, ['grants', 'optional', '--help'])
    assert.match(
      optionalHelp.stdout,
      /Usage:\n {2}acme grants optional \[flags\]/
    )
    assert.match(
      optionalHelp.stdout,
      /--token-file <file\|-> +Optional token \(secret; file or stdin\)/
    )

    const completeFlags = await invoke(cli, [
      '__complete',
      'grants',
      'require',
      '--',
    ])
    const offered = completeFlags.stdout
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split('\t')[0])
    assert.ok(offered.includes('--grant-file'))
    assert.ok(!offered.includes('--grant'))

    const completeValue = await invoke(cli, [
      '__complete',
      'grants',
      'require',
      '--grant-file',
      '',
    ])
    assert.equal(completeValue.stdout, ':files\n')

    const file = await tempFile('telemetry.txt', 'fgr1_telemetry_secret\n')
    const run = await invoke(cli, ['grants', 'require', '--grant-file', file])
    assertContract(run)
    assert.equal(run.telemetry.length, 1)
    assert.deepEqual(run.telemetry[0]?.flags, ['grant-file'])
    assert.ok(!JSON.stringify(run.telemetry).includes('fgr1_telemetry_secret'))
    assert.ok(!JSON.stringify(run.telemetry).includes(file))
  })
})
