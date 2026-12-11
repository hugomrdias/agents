import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { describe, test } from 'node:test'
import * as z from 'zod'
import {
  defineCli,
  defineCommand,
  defineHandler,
  type Handler,
} from '../src/index.ts'
import { invoke } from '../src/testing.ts'
import { cli as fixtureCli } from './fixtures/cli.ts'

/** Creates a fake TTY `PassThrough` stream and records `setRawMode` calls. */
function fakeTty(): {
  stream: PassThrough & { isTTY: true; setRawMode: (mode: boolean) => void }
  rawModes: boolean[]
} {
  const rawModes: boolean[] = []
  const stream = Object.assign(new PassThrough(), {
    isTTY: true as const,
    setRawMode: (mode: boolean) => {
      rawModes.push(mode)
    },
  })
  return { stream, rawModes }
}

const ask = defineCommand({
  name: 'ask',
  description: 'Ask for a value',
  input: z.strictObject({
    secret: z.boolean().default(false),
    progress: z.boolean().default(false),
    twice: z.boolean().default(false),
  }),
  output: z.object({
    answer: z.string().nullable(),
    second: z.string().nullable().optional(),
  }),
  handler: async (): Promise<{ default: Handler }> => ({
    default: defineHandler(ask, async (ctx) => {
      if (ctx.input.progress) {
        ctx.progress({ phase: 'wait', message: 'Waiting for approval' })
      }
      const answer = await ctx.prompt('Token: ', { secret: ctx.input.secret })
      if (ctx.input.twice) {
        const second = await ctx.prompt('Second: ', {
          secret: ctx.input.secret,
        })
        return ctx.ok({ answer: answer ?? null, second: second ?? null })
      }
      return ctx.ok({ answer: answer ?? null })
    }),
  }),
})

const promptCli = defineCli({
  name: 'acme',
  version: '1.0.0',
  commands: [ask],
})

const telemetryPromptCli = defineCli({
  name: 'acme',
  version: '1.0.0',
  commands: [ask],
  telemetry: { sender: 'file:///dev/null' },
})

describe('ctx.prompt', () => {
  test('reads a line, unended text at EOF, empty line, and EOF', async () => {
    const line = await invoke(promptCli, ['ask'], {
      tty: true,
      stdin: 'fgr1_abc\n',
    })
    assert.equal(line.exitCode, 0)
    assert.deepEqual(line.outcome.result, { data: { answer: 'fgr1_abc' } })
    assert.match(line.stderr, /Token: /)

    const unended = await invoke(promptCli, ['ask'], {
      tty: true,
      stdin: 'fgr1_no_newline',
    })
    assert.equal(unended.exitCode, 0)
    assert.deepEqual(unended.outcome.result, {
      data: { answer: 'fgr1_no_newline' },
    })

    const blank = await invoke(promptCli, ['ask'], {
      tty: true,
      stdin: '\n',
    })
    assert.equal(blank.exitCode, 0)
    assert.deepEqual(blank.outcome.result, { data: { answer: '' } })

    const eof = await invoke(promptCli, ['ask'], {
      tty: true,
      stdin: '',
    })
    assert.equal(eof.exitCode, 0)
    assert.deepEqual(eof.outcome.result, { data: { answer: null } })
  })

  test('secret: true hides input from stderr and ends with a newline', async () => {
    const line = await invoke(promptCli, ['ask', '--secret'], {
      tty: true,
      stdin: 'fgr1_super_secret\n',
    })
    assert.equal(line.exitCode, 0)
    assert.deepEqual(line.outcome.result, {
      data: { answer: 'fgr1_super_secret' },
    })
    assert.equal(line.stderr, 'Token: \n')
    assert.ok(!line.stderr.includes('fgr1_super_secret'))

    const eof = await invoke(promptCli, ['ask', '--secret'], {
      tty: true,
      stdin: '',
    })
    assert.equal(eof.exitCode, 0)
    assert.deepEqual(eof.outcome.result, { data: { answer: null } })
    assert.equal(eof.stderr, 'Token: \n')
  })

  test('returns undefined without touching streams when not interactive', async () => {
    const open = new PassThrough()
    const nonTty = await invoke(promptCli, ['ask'], {
      tty: false,
      stdin: open,
    })
    assert.equal(nonTty.exitCode, 0)
    assert.deepEqual(nonTty.json, { data: { answer: null } })
    assert.equal(nonTty.stderr, '')

    const agent = await invoke(promptCli, ['ask'], {
      tty: true,
      stdin: open,
      env: { CLAUDECODE: '1' },
    })
    assert.equal(agent.exitCode, 0)
    assert.deepEqual(agent.json, { data: { answer: null } })
    assert.equal(agent.stderr, '')

    const ci = await invoke(promptCli, ['ask'], {
      tty: true,
      stdin: open,
      env: { CI: '1' },
    })
    assert.equal(ci.exitCode, 0)
    assert.deepEqual(ci.outcome.result, { data: { answer: null } })
    assert.equal(ci.stderr, '')
  })

  test('clears an active progress status line before showing the prompt', async () => {
    const result = await invoke(promptCli, ['ask', '--progress'], {
      tty: true,
      stdin: 'ok\n',
    })
    assert.equal(result.exitCode, 0)
    assert.deepEqual(result.outcome.result, { data: { answer: 'ok' } })
    // Status line was cleared (\r\x1b[2K) before the prompt appeared; on
    // non-dumb terminals readline may also emit cursor and clear CSI escapes.
    assert.match(
      result.stderr,
      // biome-ignore lint/suspicious/noControlCharactersInRegex: matches terminal clear and cursor escapes
      /\r\x1b\[2K(?:\x1b\[[0-9;]*[A-Za-z])*Token: /
    )
  })

  test('Ctrl+C on a TTY aborts with SIGINT, restores raw mode, and skips telemetry', async () => {
    for (const args of [['ask'], ['ask', '--secret']]) {
      const { stream: input, rawModes } = fakeTty()
      const stderr = Object.assign(new PassThrough(), { isTTY: true as const })
      let stderrText = ''
      let sent = false
      stderr.on('data', (chunk: Buffer) => {
        stderrText += chunk.toString()
        if (!sent && stderrText.includes('Token: ')) {
          sent = true
          input.write('\x03')
        }
      })
      const stdout = Object.assign(new PassThrough(), { isTTY: true as const })
      const telemetry: unknown[] = []
      const outcome = await telemetryPromptCli.execute(
        args,
        { env: {}, stdin: input, stdout, stderr },
        { strict: true, telemetry: (event) => telemetry.push(event) }
      )
      assert.equal(outcome.signal, 'SIGINT')
      assert.deepEqual(outcome.result, {
        error: {
          code: 'interrupted',
          message: 'Interrupted by SIGINT.',
          retryable: false,
        },
      })
      assert.deepEqual(rawModes, [true, false])
      assert.equal(telemetry.length, 0)
      assert.match(
        stderrText,
        // biome-ignore lint/suspicious/noControlCharactersInRegex: matches optional readline cursor escape
        /Token: (?:\x1b\[[0-9;]*[A-Za-z])*\n.*Interrupted by SIGINT\./
      )
    }
  })

  test('Ctrl+D on a TTY resolves undefined', async () => {
    const { stream: input, rawModes } = fakeTty()
    const stderr = Object.assign(new PassThrough(), { isTTY: true as const })
    let stderrText = ''
    let sent = false
    stderr.on('data', (chunk: Buffer) => {
      stderrText += chunk.toString()
      if (!sent && stderrText.includes('Token: ')) {
        sent = true
        input.write('\x04')
      }
    })
    const stdout = Object.assign(new PassThrough(), { isTTY: true as const })
    const outcome = await promptCli.execute(
      ['ask', '--secret'],
      { env: {}, stdin: input, stdout, stderr },
      { strict: true }
    )
    assert.equal(outcome.exitCode, 0)
    assert.equal(outcome.signal, undefined)
    assert.deepEqual(outcome.result, { data: { answer: null } })
    assert.deepEqual(rawModes, [true, false])
  })

  test('aborts when the external signal fires while waiting', async () => {
    const controller = new AbortController()
    const open = new PassThrough()
    const run = invoke(promptCli, ['ask'], {
      tty: true,
      stdin: open,
      signal: controller.signal,
    })
    setTimeout(() => controller.abort('SIGTERM'), 20)
    const result = await run
    assert.equal(result.signal, 'SIGTERM')
    assert.equal(result.exitCode, null)
    assert.deepEqual(result.outcome.result, {
      error: {
        code: 'interrupted',
        message: 'Interrupted by SIGTERM.',
        retryable: false,
      },
    })
  })

  test('rejects immediately without prompting when signal is already aborted', async () => {
    const controller = new AbortController()
    controller.abort('SIGINT')
    const result = await invoke(promptCli, ['ask'], {
      tty: true,
      stdin: new PassThrough(),
      signal: controller.signal,
    })
    assert.equal(result.signal, 'SIGINT')
    assert.ok(!result.stderr.includes('Token: '))
  })

  test('supports consecutive prompts on one interactive stream', async () => {
    const { stream: input } = fakeTty()
    const stderr = Object.assign(new PassThrough(), { isTTY: true as const })
    let stderrText = ''
    let step = 0
    stderr.on('data', (chunk: Buffer) => {
      stderrText += chunk.toString()
      if (step === 0 && stderrText.includes('Token: ')) {
        step = 1
        input.write('first\r')
      } else if (step === 1 && stderrText.includes('Second: ')) {
        step = 2
        input.write('second\r')
      }
    })
    const stdout = Object.assign(new PassThrough(), { isTTY: true as const })
    const outcome = await promptCli.execute(
      ['ask', '--twice', '--secret'],
      { env: {}, stdin: input, stdout, stderr },
      { strict: true }
    )
    assert.equal(outcome.exitCode, 0)
    assert.deepEqual(outcome.result, {
      data: { answer: 'first', second: 'second' },
    })
    assert.ok(!stderrText.includes('first'))
    assert.ok(!stderrText.includes('second'))
  })

  test('works with a plain OutputStream that is not a Node Writable', async () => {
    const stdin = Object.assign(new PassThrough(), { isTTY: true as const })
    let stdoutText = ''
    let stderrText = ''
    let sent = false
    const stdout = {
      isTTY: true,
      write(chunk: string, cb?: () => void) {
        stdoutText += chunk
        cb?.()
        return true
      },
    }
    const stderr = {
      isTTY: true,
      write(chunk: string, cb?: () => void) {
        stderrText += chunk
        cb?.()
        if (!sent && stderrText.includes('Token: ')) {
          sent = true
          stdin.end('plain-stream\n')
        }
        return true
      },
    }
    const outcome = await promptCli.execute(
      ['ask'],
      { env: {}, stdin, stdout, stderr },
      { strict: true }
    )
    assert.equal(outcome.exitCode, 0)
    assert.deepEqual(outcome.result, { data: { answer: 'plain-stream' } })
    assert.match(stdoutText, /answer: plain-stream/)
    assert.match(stderrText, /Token: /)
  })

  test('stops progress heartbeats while waiting for a prompt', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const stdin = Object.assign(new PassThrough(), { isTTY: true as const })
    const stderr = Object.assign(new PassThrough(), { isTTY: true as const })
    let stderrText = ''
    const { promise: promptShown, resolve: onPrompt } =
      Promise.withResolvers<void>()
    stderr.on('data', (chunk: Buffer) => {
      stderrText += chunk.toString()
      if (stderrText.includes('Token: ')) {
        onPrompt()
      }
    })
    const stdout = Object.assign(new PassThrough(), { isTTY: true as const })
    const run = promptCli.execute(
      ['ask', '--progress'],
      { env: {}, stdin, stdout, stderr },
      { strict: true }
    )
    await promptShown
    const beforeTick = stderrText
    // Advance past HEARTBEAT_FIRST_MS (15 s) and HEARTBEAT_MS (30 s).
    t.mock.timers.tick(60_000)
    assert.equal(stderrText, beforeTick)
    stdin.end('done\n')
    const outcome = await run
    assert.equal(outcome.exitCode, 0)
    assert.deepEqual(outcome.result, { data: { answer: 'done' } })
  })
})

describe('interactive confirmation', () => {
  const mainnet = { ACME_PRIVATE_KEY: 'secret-key', ACME_NETWORK: 'mainnet' }

  test('accepts y, yes, and unended y in interactive mode', async () => {
    for (const stdin of ['y\n', 'YES\n', 'y']) {
      const result = await invoke(fixtureCli, ['artifacts', 'put', 'a.txt'], {
        env: mainnet,
        tty: true,
        stdin,
      })
      assert.equal(result.exitCode, 0)
      assert.match(
        result.stderr,
        /Spends mainnet funds for 2 copies\. Continue\? \[y\/N\] /
      )
    }
  })

  test('declines on n, blank line, and immediate EOF without hanging', async () => {
    for (const stdin of ['n\n', '\n', '']) {
      const result = await invoke(fixtureCli, ['artifacts', 'put', 'a.txt'], {
        env: mainnet,
        tty: true,
        stdin,
      })
      assert.equal(result.exitCode, 1)
      assert.deepEqual(result.outcome.result, {
        error: {
          code: 'confirmation_required',
          message: 'Confirmation declined.',
          retryable: false,
          details: { reason: 'Spends mainnet funds for 2 copies.' },
        },
      })
    }
  })

  test('Ctrl+C at the confirmation prompt yields interrupted with SIGINT', async () => {
    const { stream: input, rawModes } = fakeTty()
    const stderr = Object.assign(new PassThrough(), { isTTY: true as const })
    let stderrText = ''
    let sent = false
    stderr.on('data', (chunk: Buffer) => {
      stderrText += chunk.toString()
      if (!sent && stderrText.includes('Continue? [y/N] ')) {
        sent = true
        input.write('\x03')
      }
    })
    const stdout = Object.assign(new PassThrough(), { isTTY: true as const })
    const outcome = await fixtureCli.execute(
      ['artifacts', 'put', 'a.txt'],
      { env: mainnet, stdin: input, stdout, stderr },
      { strict: true }
    )
    assert.equal(outcome.signal, 'SIGINT')
    assert.deepEqual(outcome.result, {
      error: {
        code: 'interrupted',
        message: 'Interrupted by SIGINT.',
        retryable: false,
      },
    })
    assert.deepEqual(rawModes, [true, false])
  })
})
