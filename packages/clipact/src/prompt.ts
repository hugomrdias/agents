import { type Io, type OutputStream, writeAsync } from './io.ts'

/** Options for {@link readLine}. */
export interface ReadLineOptions {
  /** Stream to read the line from. */
  input: Io['stdin']
  /** Stream to write the prompt to, usually stderr. */
  output: OutputStream
  /** Prompt text written before waiting for input. */
  message: string
  /** Aborts the prompt and rejects with `signal.reason`. */
  signal: AbortSignal
  /** Called when Ctrl+C arrives in raw TTY mode. */
  onSigint: () => void
  /** Hide typed or pasted characters on a TTY. */
  secret?: boolean
}

/**
 * Returns `true` when `stream` has the EventEmitter methods `node:readline`
 * attaches on TTY outputs (`resize`).
 */
function isWritableStream(
  stream: OutputStream
): stream is OutputStream & NodeJS.WritableStream {
  return (
    typeof (stream as Partial<NodeJS.WritableStream>).on === 'function' &&
    typeof (stream as Partial<NodeJS.WritableStream>).removeListener ===
      'function'
  )
}

/**
 * Writes `message` to `output` and reads one line from `input`.
 *
 * Resolves to the line without its trailing newline, or the text before EOF
 * when no newline ends it. Resolves to `undefined` when `input` closes without
 * text, such as Ctrl+D or an empty stream. Ctrl+C in raw TTY mode calls
 * `onSigint`, and an aborted `signal` rejects with `signal.reason`.
 *
 * Imports `node:readline` and `node:stream` lazily so metadata commands and
 * non-interactive runs never load them.
 *
 * @see https://nodejs.org/api/readline.html#event-sigint
 */
export async function readLine(
  options: ReadLineOptions
): Promise<string | undefined> {
  const { input, output, message, signal, onSigint, secret = false } = options
  if (signal.aborted) {
    throw signal.reason
  }
  const [{ createInterface }, { Writable }] = await Promise.all([
    import('node:readline'),
    import('node:stream'),
  ])
  if (signal.aborted) {
    throw signal.reason
  }

  const terminal = Boolean(input.isTTY)
  let rlOutput: NodeJS.WritableStream
  if (secret) {
    await writeAsync(output, message)
    if (signal.aborted) {
      await writeAsync(output, '\n')
      throw signal.reason
    }
    rlOutput = new Writable({
      write(_chunk, _encoding, callback) {
        callback()
      },
    })
  } else if (isWritableStream(output)) {
    rlOutput = output
  } else {
    rlOutput = new Writable({
      write(chunk, _encoding, callback) {
        output.write(String(chunk), callback)
      },
    })
  }

  const readline = createInterface({
    input,
    output: rlOutput,
    terminal,
    historySize: 0,
  })
  readline.on('SIGINT', onSigint)

  let gotLine = false
  let settled = false
  let onAbort: (() => void) | undefined
  let onLine: ((line: string) => void) | undefined
  let onClose: (() => void) | undefined

  try {
    return await new Promise<string | undefined>((resolve, reject) => {
      onAbort = () => {
        if (settled) return
        settled = true
        reject(signal.reason)
      }
      onLine = (line: string) => {
        if (settled) return
        settled = true
        gotLine = true
        resolve(line)
      }
      onClose = () => {
        if (settled) return
        // A line and the end of input can arrive together; the line wins.
        setImmediate(() => {
          if (settled) return
          settled = true
          resolve(undefined)
        })
      }
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
      readline.once('line', onLine)
      readline.once('close', onClose)
      if (!secret) {
        readline.setPrompt(message)
        readline.prompt()
      }
    })
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort)
    if (onLine) readline.off('line', onLine)
    if (onClose) readline.off('close', onClose)
    readline.off('SIGINT', onSigint)
    readline.close()
    if (secret || (!gotLine && terminal)) {
      await writeAsync(output, '\n')
    }
  }
}
