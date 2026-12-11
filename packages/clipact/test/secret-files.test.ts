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
  input: z.strictObject({
    target: z.string().optional().describe('Target profile'),
    label: z.string().default('default').describe('Grant label'),
    grant: z
      .string()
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

const login = defineCommand({
  name: 'login',
  description: 'Log in with a token file or stdin',
  input: z.strictObject({
    sessionKey: z.string().describe('Session key'),
    backup: z
      .string()
      .default('hidden-default')
      .optional()
      .describe('Backup key'),
  }),
  secrets: ['sessionKey', 'backup'],
  secretFiles: ['sessionKey', 'backup'],
  output: z.object({ sessionKey: z.string(), hasBackup: z.boolean() }),
  handler: async (): Promise<{ default: Handler }> => ({
    default: defineHandler(login, ({ input, ok }) =>
      ok({
        sessionKey: input.sessionKey,
        hasBackup: input.backup !== undefined,
      })
    ),
  }),
})

const envOnly = defineCommand({
  name: 'env-only',
  description: 'Env-only secret command',
  input: z.strictObject({ token: z.string().describe('Token') }),
  env: { token: 'ACME_TOKEN' },
  secrets: ['token'],
  output: z.object({ ok: z.boolean() }),
  handler: async (): Promise<{ default: Handler }> => ({
    default: defineHandler(envOnly, ({ ok }) => ok({ ok: true })),
  }),
})

const mixed = defineCommand({
  name: 'mixed',
  description: 'Mixed secret transports command',
  input: z.strictObject({
    grant: z.string().describe('Grant token'),
    apiKey: z.string().describe('API key'),
  }),
  env: { grant: 'ACME_GRANT', apiKey: 'ACME_API_KEY' },
  secrets: ['grant', 'apiKey'],
  secretFiles: ['grant'],
  output: z.object({ ok: z.boolean() }),
  handler: async (): Promise<{ default: Handler }> => ({
    default: defineHandler(mixed, ({ ok }) => ok({ ok: true })),
  }),
})

const cli = defineCli({
  name: 'acme',
  version: '1.0.0',
  commands: [
    defineGroup({
      name: 'grants',
      description: 'Manage grants',
      commands: [importGrant, login, envOnly, mixed],
    }),
  ],
  telemetry: {
    sender: new URL('./fixtures/telemetry-sender.ts', import.meta.url),
  },
})

/** Creates a temp file with `content` and returns its path. */
async function tempFile(name: string, content: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'clipact-sf-'))
  const file = join(dir, name)
  await writeFile(file, content)
  return file
}

/** Creates a readable stream that stays open without emitting data or EOF. */
function openStdin(): Readable {
  return new Readable({
    read() {
      // Kept open to verify non-blocking errors and signal abort.
    },
  })
}

/** Returns `error.details` after asserting the output contract. */
function detailsOf(result: Awaited<ReturnType<typeof invoke>>) {
  return (
    assertContract(result).error as { details: Record<string, unknown>[] }
  ).details
}

describe('secretFiles', () => {
  test('definitions are valid', () => assertDefinitions(cli))

  test('reads files, trims a single trailing newline, and supports file-only secrets', async () => {
    for (const [name, content, expected] of [
      ['lf.txt', 'fgr1_lf\n', 'fgr1_lf'],
      ['crlf.txt', 'fgr1_crlf\r\n', 'fgr1_crlf'],
      ['bare.txt', 'fgr1_bare', 'fgr1_bare'],
      ['multi.txt', 'line1\nline2\n\n', 'line1\nline2\n'],
      ['spaces.txt', '  padded  \n', '  padded  '],
    ] as const) {
      const file = await tempFile(name, content)
      const res = await invoke(cli, ['grants', 'import', '--grant-file', file])
      assert.equal(
        (assertContract(res).data as { grant: string }).grant,
        expected
      )
    }

    const file = await tempFile('session.key', 'sess_secret\n')
    const res = await invoke(cli, [
      'grants',
      'login',
      `--session-key-file=${file}`,
    ])
    assert.deepEqual(assertContract(res).data, {
      sessionKey: 'sess_secret',
      hasBackup: true,
    })

    assert.deepEqual(detailsOf(await invoke(cli, ['grants', 'login'])), [
      {
        path: 'sessionKey',
        message: 'Required; pass --session-key-file <path> (- for stdin)',
      },
    ])

    assert.deepEqual(detailsOf(await invoke(cli, ['grants', 'import'])), [
      {
        path: 'grant',
        message:
          'Required; pass --grant-file <path> (- for stdin) or set ACME_GRANT',
      },
    ])
  })

  test('reads stdin with "-", decodes chunked UTF-8, and rejects TTY stdin', async () => {
    const bytes = Buffer.from('token-é-🔑\r\n', 'utf8')
    const chunked = Readable.from([bytes.subarray(0, 7), bytes.subarray(7)])
    const res = await invoke(cli, ['grants', 'import', '--grant-file=-'], {
      stdin: chunked,
    })
    assert.equal(
      (assertContract(res).data as { grant: string }).grant,
      'token-é-🔑'
    )

    const onTty = await invoke(
      cli,
      ['grants', 'import', '--grant-file', '-', '--json'],
      { tty: true, stdin: openStdin() }
    )
    assert.deepEqual(detailsOf(onTty), [
      {
        path: 'grant',
        source: 'flag',
        message:
          '--grant-file - cannot read from a terminal; pipe stdin or pass a file path',
      },
    ])
  })

  test('combines --input with secret files when only one reads stdin', async () => {
    const secretFile = await tempFile('grant.txt', 'fgr1_file\n')
    const fromInputStdin = await invoke(
      cli,
      ['grants', 'import', '--input', '-', '--grant-file', secretFile],
      { stdin: '{"target":"profile-a"}' }
    )
    assert.deepEqual(assertContract(fromInputStdin).data, {
      label: 'default',
      target: 'profile-a',
      grant: 'fgr1_file',
    })

    const inputFile = await tempFile('input.json', '{"target":"profile-b"}')
    const fromSecretStdin = await invoke(
      cli,
      ['grants', 'import', '--input', inputFile, '--grant-file', '-'],
      { stdin: 'fgr1_stdin\n' }
    )
    assert.deepEqual(assertContract(fromSecretStdin).data, {
      label: 'default',
      target: 'profile-b',
      grant: 'fgr1_stdin',
    })
  })

  test('redacts secrets in --debug and confirmation_required replays', async () => {
    const secret = 'fgr1_super_redacted_value'
    const file = await tempFile('secret.txt', `${secret}\n`)

    const cases: [
      string[],
      Record<string, string>,
      string | undefined,
      string,
    ][] = [
      [['--grant-file', file], {}, undefined, `file:${file}`],
      [['--grant-file', '-'], {}, `${secret}\n`, 'stdin'],
      [[], { ACME_GRANT: secret }, undefined, 'env:ACME_GRANT'],
    ]
    for (const [extra, env, stdin, source] of cases) {
      const res = await invoke(cli, ['grants', 'import', ...extra, '--debug'], {
        env,
        stdin,
      })
      assert.ok(res.stderr.includes(`grant = <redacted> (${source})`), source)
      assert.ok(!res.stderr.includes(secret), source)
    }

    const gated = await invoke(cli, [
      'grants',
      'import',
      '--label',
      'prod',
      '--grant-file',
      file,
    ])
    const json = assertContract(gated)
    assert.equal((json.error as { code: string }).code, 'confirmation_required')
    assert.ok(!(gated.stdout + gated.stderr).includes(secret))
    const next = json.next as { by: string; command?: string }[]
    assert.equal(next[0]?.by, 'user')
    assert.equal(next[1]?.by, 'agent')
    assert.ok(next[1]?.command?.includes('--grant-file'))
    assert.ok(next[1]?.command?.includes('--yes'))
  })

  test('still rejects secret value flags and --input JSON keys', async () => {
    const cases: [string[], string | undefined, unknown][] = [
      [
        ['grants', 'import', '--grant', 'nope'],
        undefined,
        {
          path: 'grant',
          source: 'flag',
          message:
            'Secret values are read only from ACME_GRANT or --grant-file <path> (- for stdin)',
        },
      ],
      [
        ['grants', 'login', '--session-key', 'nope'],
        undefined,
        {
          path: 'sessionKey',
          source: 'flag',
          message:
            'Secret values are read only from --session-key-file <path> (- for stdin)',
        },
      ],
      [
        ['grants', 'import', '--input', '-'],
        '{"grant":"nope"}',
        {
          path: 'grant',
          source: 'input',
          message:
            'Secret values are read only from ACME_GRANT or --grant-file <path> (- for stdin)',
        },
      ],
    ]
    for (const [args, stdin, expected] of cases) {
      assert.deepEqual(detailsOf(await invoke(cli, args, { stdin })), [
        expected,
      ])
    }

    const typo = detailsOf(
      await invoke(cli, ['grants', 'import', '--grant-fil', 'x'])
    )
    assert.ok(
      typo.some((i) => String(i.message).includes('did you mean --grant-file?'))
    )
  })

  test('enforces single-stdin and multi-source conflict rules without blocking', async () => {
    assert.deepEqual(
      detailsOf(
        await invoke(
          cli,
          ['grants', 'import', '--input', '-', '--grant-file', '-'],
          { stdin: openStdin() }
        )
      ),
      [
        {
          path: 'grant',
          source: 'flag',
          message:
            'Only one source can read stdin; "-" is also used by --input',
        },
      ]
    )

    assert.deepEqual(
      detailsOf(
        await invoke(cli, ['grants', 'import', '-', '--grant-file', '-'], {
          stdin: openStdin(),
        })
      ),
      [
        {
          path: 'grant',
          source: 'flag',
          message:
            'Only one source can read stdin; "-" is also used as an argument',
        },
      ]
    )

    assert.deepEqual(
      detailsOf(
        await invoke(
          cli,
          ['grants', 'login', '--session-key-file', '-', '--backup-file', '-'],
          { stdin: openStdin() }
        )
      ),
      [
        {
          path: 'sessionKey',
          source: 'flag',
          message:
            'Only one source can read stdin; "-" is also used by --backup-file',
        },
        {
          path: 'backup',
          source: 'flag',
          message:
            'Only one source can read stdin; "-" is also used by --session-key-file',
        },
      ]
    )

    const file = await tempFile('dup.txt', 'from-file\n')
    for (const target of [file, '-']) {
      assert.deepEqual(
        detailsOf(
          await invoke(cli, ['grants', 'import', '--grant-file', target], {
            env: { ACME_GRANT: 'from-env' },
            stdin: openStdin(),
          })
        ),
        [
          {
            path: 'grant',
            source: 'flag',
            message: 'Given both as --grant-file and in ACME_GRANT',
          },
        ]
      )
    }

    // Empty env counts as unset, so --grant-file succeeds.
    const emptyEnv = await invoke(
      cli,
      ['grants', 'import', '--grant-file', file],
      { env: { ACME_GRANT: '' } }
    )
    assert.equal(
      (assertContract(emptyEnv).data as { grant: string }).grant,
      'from-file'
    )

    assert.deepEqual(
      detailsOf(
        await invoke(cli, [
          'grants',
          'import',
          '--grant-file',
          file,
          '--grant-file',
          file,
        ])
      ),
      [
        {
          path: 'grant',
          source: 'flag',
          message: '--grant-file was given more than once',
        },
      ]
    )
  })

  test('rejects unreadable, empty, malformed, and control-character inputs', async () => {
    const missing = detailsOf(
      await invoke(cli, ['grants', 'import', '--grant-file', '/no/such/file'])
    )
    assert.equal(missing.length, 1)
    assert.match(String(missing[0]?.message), /^Cannot read \/no\/such\/file:/)

    const emptyFile = await tempFile('empty.txt', '\r\n')
    const badChars = await tempFile('ctrl.txt', 'fgr1_ctrl_val\u001b[31m\n')
    const cases: [string[], string | undefined, unknown][] = [
      [
        ['grants', 'import', '--grant-file', emptyFile],
        undefined,
        {
          path: 'grant',
          source: `file:${emptyFile}`,
          message: 'Secret value is empty',
        },
      ],
      [
        ['grants', 'import', '--grant-file', '-'],
        '\n',
        { path: 'grant', source: 'stdin', message: 'Secret value is empty' },
      ],
      [
        ['grants', 'import', '--grant-file'],
        undefined,
        {
          path: 'grant',
          source: 'flag',
          message: '--grant-file requires a value',
        },
      ],
      [
        ['grants', 'import', '--grant-file='],
        undefined,
        {
          path: 'grant',
          source: 'flag',
          message: '--grant-file requires a value',
        },
      ],
      [
        ['grants', 'import', '--no-grant-file'],
        undefined,
        {
          path: 'grant',
          source: 'flag',
          message: '--no-grant-file is only valid for boolean flags',
        },
      ],
      [
        ['grants', 'import', '--grant-file', badChars],
        undefined,
        {
          path: 'grant',
          source: `file:${badChars}`,
          message: 'Contains control characters',
        },
      ],
    ]
    for (const [args, stdin, expected] of cases) {
      const res = await invoke(cli, args, { stdin })
      assert.deepEqual(detailsOf(res), [expected])
      assert.ok(!(res.stdout + res.stderr).includes('fgr1_ctrl_val'))
    }
  })

  test('respects ctx.signal on stdin, file reads, and SIGTERM in a real process', async () => {
    const controller = new AbortController()
    const pending = invoke(cli, ['grants', 'import', '--grant-file', '-'], {
      stdin: openStdin(),
      signal: controller.signal,
    })
    controller.abort('SIGTERM')
    const abortedStdin = await pending
    assert.equal(abortedStdin.signal, 'SIGTERM')
    assert.equal(
      (assertContract(abortedStdin).error as { code: string }).code,
      'interrupted'
    )

    const file = await tempFile('aborted.txt', 'val\n')
    const preAborted = new AbortController()
    preAborted.abort('SIGINT')
    const abortedFile = await invoke(
      cli,
      ['grants', 'import', '--grant-file', file],
      { signal: preAborted.signal }
    )
    assert.equal(abortedFile.signal, 'SIGINT')

    const proc = await exec(SECRET_BIN, ['import', '--grant-file', '-'], {
      env: { ACME_TEST_READY: '1' },
      keepStdinOpen: true,
      kill: { signal: 'SIGTERM', when: 'signal handlers ready' },
      timeoutMs: 5000,
    })
    assert.equal(proc.signal, 'SIGTERM')
    assert.equal(
      (assertContract(proc).error as { code: string }).code,
      'interrupted'
    )
  })

  test('publishes secretFiles in schema, help, completions, and telemetry', async () => {
    const importSchema = (
      assertContract(await invoke(cli, ['schema', 'grants', 'import'])) as {
        data: Record<string, unknown>
      }
    ).data
    assert.deepEqual(importSchema.secrets, ['grant'])
    assert.deepEqual(importSchema.secretFiles, { grant: '--grant-file' })
    const grantProps = (
      importSchema.input as {
        properties?: Record<string, Record<string, unknown>>
      }
    ).properties?.grant as Record<string, unknown>
    assert.equal('examples' in grantProps, false)

    const loginSchema = (
      assertContract(await invoke(cli, ['schema', 'grants', 'login'])) as {
        data: Record<string, unknown>
      }
    ).data
    const backupProps = (
      loginSchema.input as {
        properties?: Record<string, Record<string, unknown>>
      }
    ).properties?.backup as Record<string, unknown>
    assert.equal('default' in backupProps, false)

    const envOnlySchema = (
      assertContract(await invoke(cli, ['schema', 'grants', 'env-only'])) as {
        data: Record<string, unknown>
      }
    ).data
    assert.deepEqual(envOnlySchema.secretFiles, {})

    for (const env of [{}, { AI_AGENT: '1' }]) {
      const bothHelp = (
        await invoke(cli, ['grants', 'import', '--help'], { env })
      ).stdout
      assert.match(
        bothHelp,
        /Usage:\n {2}acme grants import \[target\] \[flags\]/
      )
      assert.match(
        bothHelp,
        /--grant-file <path> +Grant token \(secret; file or - for stdin; required; env: ACME_GRANT\)/
      )
      assert.match(
        bothHelp,
        /--input <path> +Read input fields as a JSON object from a file, or - for stdin/
      )
      assert.doesNotMatch(bothHelp, /Environment:/)
      assert.doesNotMatch(bothHelp, /<file\|->/)

      const mixedHelp = (
        await invoke(cli, ['grants', 'mixed', '--help'], { env })
      ).stdout
      assert.match(
        mixedHelp,
        /--grant-file <path> +Grant token \(secret; file or - for stdin; required; env: ACME_GRANT\)/
      )
      assert.match(
        mixedHelp,
        /Environment:\n {2}ACME_API_KEY +API key \(secret, required\)\n/
      )
      assert.doesNotMatch(mixedHelp, /Environment:\n[\s\S]*ACME_GRANT/)
    }

    const envOnlyHelp = (await invoke(cli, ['grants', 'env-only', '--help']))
      .stdout
    assert.match(
      envOnlyHelp,
      /Environment:\n {2}ACME_TOKEN +Token \(secret, required\)/
    )

    const fileOnlyHelp = (await invoke(cli, ['grants', 'login', '--help']))
      .stdout
    assert.match(
      fileOnlyHelp,
      /Usage:\n {2}acme grants login --session-key-file <path> \[flags\]/
    )
    assert.match(
      fileOnlyHelp,
      /--session-key-file <path> +Session key \(secret; file or - for stdin; required\)/
    )
    assert.doesNotMatch(fileOnlyHelp, /Environment:/)
    assert.doesNotMatch(fileOnlyHelp, /<file\|->/)

    const offered = (
      await invoke(cli, ['__complete', 'grants', 'import', '--'])
    ).stdout
      .split('\n')
      .map((line) => line.split('\t')[0])
    assert.ok(offered.includes('--grant-file'))
    assert.ok(!offered.includes('--grant'))
    assert.equal(
      (
        await invoke(cli, [
          '__complete',
          'grants',
          'import',
          '--grant-file',
          '',
        ])
      ).stdout,
      ':files\n'
    )

    const file = await tempFile('tel.txt', 'fgr1_telemetry_secret\n')
    const run = await invoke(cli, ['grants', 'import', '--grant-file', file])
    assertContract(run)
    assert.deepEqual(run.telemetry[0]?.flags, ['grant-file'])
    assert.ok(!JSON.stringify(run.telemetry).includes('fgr1_telemetry_secret'))
    assert.ok(!JSON.stringify(run.telemetry).includes(file))
  })
})
