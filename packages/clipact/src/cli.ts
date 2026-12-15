import { isAbsolute } from 'node:path'
import { COMPLETE_COMMAND, complete, completionCommand } from './completion.ts'
import {
  type AnyCommand,
  type Checkpoint,
  type CliOptions,
  type Context,
  createOk,
  type Group,
  isBuiltin,
  isHandler,
  isOk,
  type Mode,
  type PromptOptions,
  printsPlainText,
  type Schema,
  type TelemetryEvent,
} from './define.ts'
import { schemaCommand } from './discovery.ts'
import {
  CliError,
  DefinitionError,
  type ErrorRegistry,
  errorRegistry,
  type InputIssue,
  isCliError,
  TRANSIENT_ERROR_CODES,
} from './errors.ts'
import { bindGlobals, resolveGlobalsSpec } from './globals.ts'
import { commandHelp, groupHelp, usage } from './help.ts'
import {
  type FrameworkValues,
  invalidInput,
  type ResolvedGlobals,
  resolveGlobals,
  resolveInput,
} from './input.ts'
import { type Io, processIo } from './io.ts'
import { frameworkVariables, resolveEnvPrefix, resolveMode } from './mode.ts'
import { readLine } from './prompt.ts'
import {
  type GlobalFlags,
  missingCommand,
  route,
  scanGlobalFlags,
  unknownCommand,
} from './route.ts'
import {
  formatData,
  isErrorResult,
  type RenderExtras,
  type ResultObject,
  Session,
} from './session.ts'
import { skillsGroup, skillsPath } from './skills.ts'
import { type CommandSpec, type FieldSpec, resolveSpec } from './spec.ts'
import {
  bindStorage,
  contextDir,
  resolveDir,
  type StorageAccess,
  storageError,
} from './storage.ts'
import type { ResolvedTelemetry } from './telemetry.run.ts'
import { telemetryContexts, telemetryGroup } from './telemetry.ts'
import type { UpdateCache } from './update.run.ts'
import {
  INTERNAL_UPDATE_CHECK_ENV,
  updateContexts,
  updateRuntimes,
  upgradeCommand,
  validateUpdateOptions,
} from './update.ts'

/** Signals that cancel the running command. */
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const

/** The outcome of a command that printed text, such as help. */
const TEXT_OUTCOME: Outcome = {
  exitCode: 0,
  result: undefined,
  signal: undefined,
}

/** The outcome of one invocation. */
export interface Outcome {
  exitCode: 0 | 1
  /** The result object, also written to stdout in machine mode. */
  result: ResultObject | undefined
  /** The signal to re-raise after an interruption. */
  signal: NodeJS.Signals | undefined
}

/** Options for {@link Cli.execute}. */
export interface ExecuteOptions {
  /** Aborted to interrupt the command, with the signal name as the reason. */
  signal?: AbortSignal
  /** Rejects with an uncaught error, which then becomes `internal_error`. */
  crash?: Promise<never>
  /** Checks results against output schemas, declared error codes, and `details` schemas. */
  strict?: boolean
  /** Receives each telemetry event instead of the sender, such as in tests. */
  telemetry?: (event: TelemetryEvent) => void
  /** Enables background update checks and notices; `false` suppresses both (default `true`, `false` in `clipact/testing`). */
  updateCheck?: boolean
}

/** A CLI created by {@link defineCli}. */
export interface Cli {
  readonly options: CliOptions
  /** The root group of the command tree, including the `skills` group. */
  readonly root: Group
  /** Framework variable prefix, such as `ACME`. */
  readonly envPrefix: string
  /** The full error registry: the framework's codes and the CLI's `errors`. */
  readonly errors: Readonly<ErrorRegistry>
  /** Runs with the real process: installs signal and crash handlers and sets the exit code. */
  run(argv?: string[]): Promise<void>
  /** Runs one invocation against the given streams without touching the process. */
  execute(args: string[], io: Io, options?: ExecuteOptions): Promise<Outcome>
}

/**
 * Defines a CLI from its command tree.
 *
 * @see https://github.com/hugomrdias/agents/blob/main/docs/agent-cli/framework-design.md
 */
export function defineCli(definition: CliOptions): Cli {
  const defines = (name: string) =>
    definition.commands.some((node) => node.name === name)
  // An application's own `skills` command replaces the framework's.
  const skills = defines('skills') ? undefined : definition.skills
  // An application's own `telemetry` command replaces the framework's, and events are still sent.
  const telemetryCommands =
    Boolean(definition.telemetry) && !defines('telemetry')
  if (definition.update) {
    validateUpdateOptions(definition.update)
  }
  const upgradeName =
    definition.update && definition.update.command !== false
      ? (definition.update.command ?? 'upgrade')
      : undefined
  const hasUpgradeCommand =
    Boolean(upgradeName) && !defines(upgradeName as string)
  const errors = errorRegistry(
    definition.errors,
    Boolean(skills),
    hasUpgradeCommand
  )
  const commands = [...definition.commands]
  const options: CliOptions = { ...definition, commands }
  const root: Group = {
    kind: 'group',
    name: options.name,
    description: options.description ?? '',
    commands,
  }
  if (skills) {
    commands.push(skillsGroup(definition, skills))
  }
  if (telemetryCommands) {
    commands.push(telemetryGroup(definition))
  }
  if (hasUpgradeCommand && definition.update && upgradeName) {
    commands.push(upgradeCommand(definition, definition.update, upgradeName))
  }
  if (!defines('schema')) {
    commands.push(schemaCommand(options, root, errors))
  }
  if (!defines('completion')) {
    commands.push(completionCommand(options))
  }
  const envPrefix = resolveEnvPrefix(options)
  if (options.globals) {
    const reserved = Object.values(frameworkVariables(envPrefix))
    for (const variable of Object.values(options.globals.env)) {
      if (reserved.includes(variable as string)) {
        throw new TypeError(
          `Global variable ${variable} clashes with a framework variable of "${options.name}"`
        )
      }
    }
  }
  // A relative path would resolve against the user's working directory.
  const sender = options.telemetry?.sender
  if (
    typeof sender === 'string' &&
    !sender.startsWith('file:') &&
    !isAbsolute(sender)
  ) {
    throw new TypeError(
      `Telemetry sender "${sender}" must be a URL or an absolute path, such as new URL('./telemetry.js', import.meta.url)`
    )
  }

  const execute = async (
    args: string[],
    io: Io,
    executeOptions: ExecuteOptions = {}
  ): Promise<Outcome> => {
    const started = performance.now()
    const controller = new AbortController()
    const signal = executeOptions.signal
      ? AbortSignal.any([controller.signal, executeOptions.signal])
      : controller.signal
    const flags = scanGlobalFlags(args)
    const { mode, issues } = resolveMode(flags, io, envPrefix)
    const variable = frameworkVariables(envPrefix).config
    const { issues: dirIssues, ...status } = resolveDir(
      options.name,
      variable,
      io.env
    )
    const modeIssues = [...issues, ...dirIssues]
    const session = new Session(options, io, mode, flags.debug)
    const invocation = new Invocation({
      cli: options,
      root,
      args,
      io,
      mode,
      modeIssues,
      flags,
      session,
      controller,
      signal,
      strict: executeOptions.strict === true,
      errors,
      envPrefix,
      storage: { status, variable, store: options.store },
      telemetryCommands,
      upgradeCommandName: hasUpgradeCommand ? upgradeName : undefined,
      updateCheckEnabled: executeOptions.updateCheck !== false,
      started,
    })
    const work = invocation.run()
    let outcome: Outcome
    try {
      outcome = await (executeOptions.crash
        ? Promise.race([work, executeOptions.crash])
        : work)
    } catch (error) {
      outcome = await invocation.fail(error)
      // Stop handler I/O that would otherwise keep the process alive.
      controller.abort(error)
    }
    await invocation.report(outcome, executeOptions.telemetry)
    return outcome
  }

  return {
    options,
    root,
    envPrefix,
    errors,
    execute,
    async run(argv = process.argv) {
      // Detached update-check self-worker runs before parsing or signal setup,
      // staying invisible to --help, schema, and completion.
      if (options.update && process.env[INTERNAL_UPDATE_CHECK_ENV] === '1') {
        const { runUpdateWorker } = await import('./update.run.ts')
        await runUpdateWorker(options, envPrefix, process.env)
        return
      }
      const controller = new AbortController()
      const onSignal = (signal: NodeJS.Signals) => controller.abort(signal)
      for (const signal of SIGNALS) {
        process.once(signal, onSignal)
      }
      process.stdout.on('error', (error: NodeJS.ErrnoException) => {
        if (error.code === 'EPIPE') {
          process.exit(0)
        }
        throw error
      })
      let finished = false
      const { promise: crash, reject: reportCrash } =
        Promise.withResolvers<never>()
      crash.catch(() => undefined)
      const onCrash = (error: unknown) => {
        if (finished) {
          process.stderr.write(
            `${options.name}: internal error after the result: ${String(error)}\n`
          )
          process.exitCode = 1
        } else {
          reportCrash(error)
        }
      }
      process.on('uncaughtException', onCrash)
      process.on('unhandledRejection', onCrash)

      const outcome = await execute(argv.slice(2), processIo(), {
        signal: controller.signal,
        crash,
      })
      finished = true
      process.exitCode = outcome.exitCode
      for (const signal of SIGNALS) {
        process.off(signal, onSignal)
      }
      if (outcome.signal) {
        process.kill(process.pid, outcome.signal)
      }
    },
  }
}

/** State shared by the steps of one invocation. */
interface InvocationState {
  cli: CliOptions
  root: Group
  args: string[]
  io: Io
  mode: Mode
  modeIssues: InputIssue[]
  flags: GlobalFlags
  session: Session
  /** Aborted with a signal name. */
  controller: AbortController
  /** Aborted by `controller` or the caller's signal. */
  signal: AbortSignal
  strict: boolean
  /** The full error registry, built-in codes included. */
  errors: Readonly<ErrorRegistry>
  /** Framework variable prefix, such as `ACME`. */
  envPrefix: string
  /** The CLI's folder, its variable, and its store. */
  storage: StorageAccess
  /** The framework's `telemetry` commands are installed. */
  telemetryCommands: boolean
  /** Name of the framework's `upgrade` command when installed. */
  upgradeCommandName: string | undefined
  /** Whether background update checks and notices are allowed for this run. */
  updateCheckEnabled: boolean
  /** `performance.now()` when the invocation started. */
  started: number
}

/** Runs the execution pipeline for one argv. */
class Invocation {
  readonly #state: InvocationState
  #spec: CommandSpec | undefined
  #checkpoint: Checkpoint | undefined
  /** The routed command or group path; unset for shell completion. */
  #path: string[] | undefined
  /** Telemetry status, resolved on first use. */
  #telemetry: Promise<ResolvedTelemetry> | undefined
  /** Cached `<dir>/update-check.json` read synchronously at startup when eligible. */
  #updateCache: { loaded: boolean; value: UpdateCache | undefined } = {
    loaded: false,
    value: undefined,
  }
  /** The group a routing error happened in, and whether its command was missing. */
  #routing: { group: Group; path: string[]; missing: boolean } | undefined

  /** Creates an invocation. */
  constructor(state: InvocationState) {
    this.#state = state
  }

  /** Routes, parses, validates, gates, runs, and renders. */
  async run(): Promise<Outcome> {
    const { cli, root, args, flags, mode } = this.#state
    try {
      if (args[0] === COMPLETE_COMMAND) {
        return await this.#text(complete(root, args.slice(1)))
      }
      const routed = route(root, args)
      this.#path = routed.path
      if (flags.version) {
        return await this.#text(`${cli.version}\n`)
      }
      if (routed.kind === 'unknown') {
        const { group, path } = routed
        this.#routing = { group, path, missing: false }
        throw unknownCommand(cli, routed)
      }
      const { node, path } = routed
      if (node.kind === 'group') {
        if (flags.help) {
          return await this.#text(
            groupHelp(cli, node, path, Boolean(mode.agent))
          )
        }
        // A usage error in every mode, so agent detection never changes the exit code.
        this.#routing = { group: node, path, missing: true }
        throw missingCommand(cli, node, path)
      }
      const spec = resolveSpec(node, path.join(' '))
      this.#spec = spec
      if (flags.help) {
        return await this.#text(commandHelp(cli, spec, Boolean(mode.agent)))
      }
      // Built-ins print the same JSON in every mode, so they ignore mode
      // issues, and they never read globals. Nor do the framework's
      // `telemetry` or `upgrade` commands, so an invalid global never blocks
      // an opt-out or an upgrade.
      let globals: ResolvedGlobals | undefined
      if (!isBuiltin(node)) {
        const issues = [...this.#state.modeIssues]
        const telemetry =
          this.#state.telemetryCommands && path[0] === 'telemetry'
        const upgrade =
          this.#state.upgradeCommandName !== undefined &&
          path[0] === this.#state.upgradeCommandName
        if (cli.globals && !telemetry && !upgrade) {
          globals = await resolveGlobals(
            resolveGlobalsSpec(cli.globals),
            this.#state.io.env
          )
          issues.push(...globals.issues)
        }
        if (issues.length > 0) {
          throw invalidInput(issues)
        }
        await this.#preloadUpdateCache(path)
      }
      const outcome = await this.#command(spec, routed.rest, globals)
      if (!isBuiltin(node)) {
        await this.#skillsNotice(path)
        await this.#updateNotice(path)
        await this.#cleanupStandaloneBackup(path)
      }
      return outcome
    } catch (error) {
      return await this.fail(error)
    }
  }

  /** Converts any thrown value into an error result and renders it. */
  async fail(error: unknown): Promise<Outcome> {
    const { session, signal, cli, mode } = this.#state
    const command = this.#spec?.command
    if (
      signal.aborted &&
      typeof signal.reason === 'string' &&
      signal.reason.startsWith('SIG')
    ) {
      return await this.#interrupted(signal.reason as NodeJS.Signals)
    }
    let cliError: CliError | undefined
    if (isCliError(error)) {
      cliError = error
    } else if (!(error instanceof DefinitionError) && cli.mapError) {
      try {
        const { default: mapError } = await cli.mapError()
        cliError = await mapError(error)
      } catch (mapFailure) {
        error = mapFailure
      }
    }
    cliError ??= storageError(error, this.#state.storage.status.dir)
    if (!cliError) {
      if (session.debug && error instanceof Error && error.stack) {
        session.log(error.stack)
      }
      cliError = new CliError({
        code: 'internal_error',
        message: `Unexpected error: ${error instanceof Error ? error.message : String(error)}`,
        retryable: false,
        next: [
          {
            by: 'user',
            description: `Report this problem with the output of the same command run with --debug`,
          },
        ],
      })
    }
    const result = errorResult(cliError, command)
    const extras: RenderExtras = {}
    if (cliError.code === 'invalid_input') {
      const spec = this.#spec
      const routing = this.#routing
      extras.usage = spec && usage(cli, spec)
      extras.help = spec
        ? commandHelp(cli, spec, true)
        : routing && groupHelp(cli, routing.group, routing.path, true)
      if (routing?.missing) {
        extras.groupHelp = groupHelp(
          cli,
          routing.group,
          routing.path,
          Boolean(mode.agent)
        )
      }
    }
    return await this.#finish(await this.#checked(result), extras)
  }

  /** Writes text such as help to stdout and returns a successful outcome. */
  async #text(text: string): Promise<Outcome> {
    await this.#state.session.text(text)
    return TEXT_OUTCOME
  }

  /** Validates input, applies the confirmation gate, and runs the handler. */
  async #command(
    spec: CommandSpec,
    rest: string[],
    globals: ResolvedGlobals | undefined
  ): Promise<Outcome> {
    const { cli, io, session, signal, mode, storage } = this.#state
    const { command } = spec
    const {
      value: input,
      sources,
      framework,
    } = await resolveInput(spec, rest, io, signal)
    if (session.debug) {
      if (cli.globals && globals) {
        session.log(
          describeSources(
            'globals',
            resolveGlobalsSpec(cli.globals).fields,
            globals.value,
            globals.sources
          )
        )
      }
      session.log(
        describeSources(`input for ${spec.path}`, spec.fields, input, sources)
      )
    }
    await this.#confirm(command, input, framework)
    if (signal.aborted) {
      throw signal.reason
    }

    const module = await command.handler()
    const handler = (module as { default?: unknown } | undefined)?.default
    if (!isHandler(handler)) {
      throw new DefinitionError(
        spec.path,
        'the handler module must default-export defineHandler(...)'
      )
    }
    const context: Context<undefined, undefined> = {
      input: input as Record<string, never>,
      signal,
      mode,
      dryRun: framework.dryRun,
      progress: (event) => session.progress(event),
      log: (message) => session.log(message),
      prompt: (message, options) => this.#prompt(message, options),
      checkpoint: (checkpoint) => {
        this.#checkpoint = checkpoint
        const resume = checkpoint.next?.find((step) => step.command)?.command
        session.log(
          `${cli.name}: started ${checkpoint.id}${resume ? `; if interrupted, run: ${resume}` : ''}`
        )
      },
      ok: (data, options) => createOk(data ?? {}, options?.next),
      telemetry: async () => ({ ...(await this.#resolveTelemetry()).status }),
      dir: (options) => contextDir(storage, options?.create !== false),
      storage: async () => ({ ...storage.status }),
      update: async () => {
        const run = await import('./update.run.ts')
        if (!this.#updateCache.loaded) {
          this.#updateCache = {
            loaded: true,
            value: run.readUpdateCacheSync(storage.status.dir),
          }
        }
        return run.resolveUpdateStatus({
          cli,
          envPrefix: this.#state.envPrefix,
          env: io.env,
          mode,
          stderrIsTTY: Boolean(io.stderr.isTTY),
          dir: storage.status.dir,
          cache: this.#updateCache.value,
          cacheLoaded: true,
          runtime: updateRuntimes.get(io),
        })
      },
    }
    telemetryContexts.set(context, {
      env: io.env,
      envPrefix: this.#state.envPrefix,
      dir: storage.status.dir,
    })
    updateContexts.set(context, {
      env: io.env,
      envPrefix: this.#state.envPrefix,
      dir: storage.status.dir,
      runtime: updateRuntimes.get(io),
    })
    bindStorage(context, storage)
    if (cli.globals && globals) {
      bindGlobals(context, cli.globals, globals.value)
    }
    const value = await handler.run(context)
    if (!isOk(value)) {
      throw new DefinitionError(
        spec.path,
        'the handler must return ctx.ok(...)'
      )
    }
    const data = value.data
    let checked = await this.#checked({
      data,
      ...(value.next?.length ? { next: value.next } : {}),
    })
    const output: Schema | undefined = command.output
    if (this.#state.strict && !isErrorResult(checked)) {
      if (typeof data !== 'object' || data === null) {
        checked = contractViolation('data must be an object or an array')
      } else if (output) {
        const validation = await output['~standard'].validate(data)
        if (validation.issues) {
          checked = contractViolation(
            `output does not match the schema: ${validation.issues.map((issue) => issue.message).join('; ')}`
          )
        }
      }
    }
    const human = command.human ?? formatData
    const succeeded = !isErrorResult(checked)
    if (succeeded && printsPlainText(command)) {
      return await this.#text(human(data) ?? '')
    }
    return await this.#finish(checked, {
      human: succeeded ? human(data) : undefined,
    })
  }

  /**
   * After the result, reports the invocation when the CLI has telemetry.
   * Skips shell completion, the `telemetry` commands, and interruptions,
   * and never changes the outcome.
   *
   * @see https://github.com/hugomrdias/agents/blob/main/docs/agent-cli/guidelines.md#sending
   */
  async report(
    outcome: Outcome,
    hook: ((event: TelemetryEvent) => void) | undefined
  ): Promise<void> {
    const { cli, args, io, mode, session, telemetryCommands, started } =
      this.#state
    const path = this.#path
    if (
      !cli.telemetry ||
      outcome.signal ||
      path === undefined ||
      (telemetryCommands && path[0] === 'telemetry')
    ) {
      return
    }
    const durationMs = Math.round(performance.now() - started)
    try {
      const run = await import('./telemetry.run.ts')
      const result = outcome.result
      await run.report({
        cli,
        env: io.env,
        mode,
        session,
        resolved: await this.#resolveTelemetry(),
        command: path.join(' '),
        flags: run.flagNames(args, this.#spec),
        errorCode: result && isErrorResult(result) ? result.error.code : null,
        durationMs,
        hook,
      })
    } catch (error) {
      if (session.debug) {
        session.log(
          `debug: telemetry failed: ${error instanceof Error ? error.message : String(error)}`
        )
      }
    }
  }

  /** Resolves the telemetry status once per invocation, loading its module on first use. */
  #resolveTelemetry(): Promise<ResolvedTelemetry> {
    const { cli, envPrefix, io, storage } = this.#state
    this.#telemetry ??= import('./telemetry.run.ts').then((run) =>
      run.resolveTelemetry(cli, envPrefix, io.env, storage.status.dir)
    )
    return this.#telemetry
  }

  /** After a human-mode command, suggests updating project or global skills installed by another version. */
  async #skillsNotice(path: string[]): Promise<void> {
    const { cli, mode, session } = this.#state
    if (
      !cli.skills ||
      mode.format !== 'human' ||
      mode.agent ||
      path[0] === 'skills' ||
      this.#isUpgradeCommand(path)
    ) {
      return
    }
    try {
      const { staleNotice } = await import('./skills.run.ts')
      const notice = await staleNotice(cli, skillsPath(cli.skills))
      if (notice) {
        session.log(notice)
        await session.flush()
      }
    } catch {
      // A notice never changes the outcome.
    }
  }

  /** Prompts an interactive human for one line on stderr, returning `undefined` when not interactive or on EOF. */
  async #prompt(
    message: string,
    options?: PromptOptions
  ): Promise<string | undefined> {
    const { io, mode, session, signal, controller } = this.#state
    if (!mode.interactive) {
      return undefined
    }
    session.stop()
    await session.flush()
    return await readLine({
      input: io.stdin,
      output: io.stderr,
      message,
      signal,
      onSigint: () => controller.abort('SIGINT'),
      secret: options?.secret,
    })
  }

  /** Returns `true` when the routed command is the framework's `upgrade` command. */
  #isUpgradeCommand(path: string[]): boolean {
    const first = path[0]
    if (!first) {
      return false
    }
    const upgradeName =
      this.#state.cli.update && this.#state.cli.update.command !== false
        ? (this.#state.cli.update.command ?? 'upgrade')
        : undefined
    return upgradeName !== undefined && first === upgradeName
  }

  /** Returns `true` when the routed command skips update checks and notices. */
  #isUpdateExcluded(path: string[]): boolean {
    const first = path[0]
    if (!first) {
      return true
    }
    if (first === 'schema' || first === 'completion') {
      return true
    }
    return this.#isUpgradeCommand(path)
  }

  /**
   * Synchronously reads `<dir>/update-check.json` on startup when the run is
   * eligible for update notices, so commands never block on the network.
   */
  async #preloadUpdateCache(path: string[]): Promise<void> {
    const { cli, io, mode, updateCheckEnabled, storage } = this.#state
    if (
      !cli.update ||
      !updateCheckEnabled ||
      mode.format !== 'human' ||
      mode.agent ||
      !io.stderr.isTTY ||
      this.#isUpdateExcluded(path)
    ) {
      return
    }
    try {
      const run = await import('./update.run.ts')
      const suppression = run.checkUpdateSuppression({
        env: io.env,
        envPrefix: this.#state.envPrefix,
        mode,
        stderrIsTTY: Boolean(io.stderr.isTTY),
        updateCheckEnabled,
        excludedCommand: false,
      })
      if (suppression.suppressed) {
        return
      }
      this.#updateCache = {
        loaded: true,
        value: run.readUpdateCacheSync(storage.status.dir),
      }
    } catch {
      // A cache read never affects command execution.
    }
  }

  /**
   * After a human-mode command, prints a 1-line update notice on stderr when a
   * newer cached release is known and spawns the detached refresh worker when
   * the check interval has elapsed.
   */
  async #updateNotice(path: string[]): Promise<void> {
    const { cli, envPrefix, io, mode, session, storage, updateCheckEnabled } =
      this.#state
    if (
      !cli.update ||
      !updateCheckEnabled ||
      mode.format !== 'human' ||
      mode.agent ||
      !io.stderr.isTTY ||
      this.#isUpdateExcluded(path)
    ) {
      return
    }
    try {
      const run = await import('./update.run.ts')
      await run.finishUpdateCheck({
        cli,
        envPrefix,
        env: io.env,
        mode,
        stderrIsTTY: Boolean(io.stderr.isTTY),
        dir: storage.status.dir,
        session,
        updateCheckEnabled,
        excludedCommand: false,
        cache: this.#updateCache.value,
        cacheLoaded: this.#updateCache.loaded,
        runtime: updateRuntimes.get(io),
      })
    } catch {
      // An update notice never changes the outcome.
    }
  }

  /**
   * Best-effort removal of a stale `.old` backup left beside a Windows
   * standalone executable after an earlier in-place upgrade. Checks for
   * `<exe>.old` before importing `update.run.ts` so normal runs stay lazy.
   */
  async #cleanupStandaloneBackup(path: string[]): Promise<void> {
    const { cli, io } = this.#state
    if (!cli.update || this.#isUpgradeCommand(path)) {
      return
    }
    const runtime = updateRuntimes.get(io)
    const platform = runtime?.platform ?? process.platform
    if (platform !== 'win32') {
      return
    }
    try {
      if (!runtime?.fs) {
        const execPath = runtime?.execPath ?? process.execPath
        const { existsSync, realpathSync } = await import('node:fs')
        let targetPath = execPath
        try {
          targetPath = (runtime?.realpathSync ?? realpathSync)(execPath)
        } catch {
          targetPath = execPath
        }
        if (!existsSync(`${targetPath}.old`)) {
          return
        }
      }
      const run = await import('./update.run.ts')
      await run.cleanupStaleStandaloneBackup(io.env, runtime)
    } catch {
      // Stale backup cleanup never affects command execution.
    }
  }

  /** Requires confirmation from a human or `--yes` when the command asks for it. */
  async #confirm(
    command: AnyCommand,
    input: Record<string, unknown>,
    framework: FrameworkValues
  ): Promise<void> {
    const { cli, args, mode } = this.#state
    const reason =
      typeof command.confirm === 'function'
        ? command.confirm(input)
        : command.confirm
    if (!reason || framework.yes || framework.dryRun) {
      return
    }
    if (mode.interactive) {
      const answer = await this.#prompt(`${reason} Continue? [y/N] `)
      if (answer !== undefined && /^y(es)?$/i.test(answer.trim())) {
        return
      }
      throw new CliError({
        code: 'confirmation_required',
        message: 'Confirmation declined.',
        retryable: false,
        details: { reason },
      })
    }
    throw new CliError({
      code: 'confirmation_required',
      message: `${reason} Confirm with --yes.`,
      retryable: false,
      details: { reason },
      next: [
        {
          by: 'user',
          description: `Approve: ${reason}`,
        },
        {
          by: 'agent',
          command: rerunWithYes(cli.name, args),
          description: 'Run after the user agrees',
        },
      ],
    })
  }

  /** Renders the interrupted result for a signal. */
  async #interrupted(signalName: NodeJS.Signals): Promise<Outcome> {
    const result = errorResult(
      new CliError({
        code: 'interrupted',
        message: `Interrupted by ${signalName}.`,
        retryable: this.#spec?.command.idempotent === true,
        next: this.#checkpoint?.next,
      }),
      undefined
    )
    const outcome = await this.#finish(result, {})
    return { ...outcome, signal: signalName }
  }

  /** In strict mode, replaces a result that breaks the command's contract. */
  async #checked(result: ResultObject): Promise<ResultObject> {
    if (!this.#state.strict || !isErrorResult(result)) {
      return result
    }
    const { error } = result
    const spec = this.#spec
    if (spec) {
      if (!spec.errors.includes(error.code)) {
        return contractViolation(
          `error code "${error.code}" is not declared in errors`
        )
      }
      if (error.retryable && !spec.command.idempotent) {
        return contractViolation(
          `"${error.code}" is retryable but the command is neither readOnly nor idempotent`
        )
      }
    }
    const details = this.#state.errors[error.code]?.details
    if (details && error.details !== undefined) {
      const validation = await details['~standard'].validate(error.details)
      if (validation.issues) {
        return contractViolation(
          `details of "${error.code}" do not match the schema: ${validation.issues.map((issue) => issue.message).join('; ')}`
        )
      }
    }
    return result
  }

  /** Renders a result and returns the outcome. */
  async #finish(result: ResultObject, extras: RenderExtras): Promise<Outcome> {
    await this.#state.session.render(result, extras)
    return {
      exitCode: isErrorResult(result) ? 1 : 0,
      result,
      signal: undefined,
    }
  }
}

/** Builds an error result, applying the default `retryable` rules. */
function errorResult(
  error: CliError,
  command: AnyCommand | undefined
): ResultObject {
  const retryable =
    error.retryable ??
    (TRANSIENT_ERROR_CODES.has(error.code) && command?.idempotent === true)
  return {
    error: {
      code: error.code,
      message: error.message,
      retryable,
      ...(error.retryAfterSeconds === undefined
        ? {}
        : { retryAfterSeconds: error.retryAfterSeconds }),
      ...(error.details === undefined ? {} : { details: error.details }),
    },
    ...(error.next?.length ? { next: error.next } : {}),
  }
}

/** Builds the `internal_error` result for a broken command contract in strict mode. */
function contractViolation(message: string): ResultObject {
  return errorResult(
    new CliError({
      code: 'internal_error',
      message: `Contract violation: ${message}.`,
      retryable: false,
    }),
    undefined
  )
}

/** Lists each value and its source for `--debug`, redacting secrets. */
function describeSources(
  title: string,
  fields: FieldSpec[],
  values: Record<string, unknown>,
  sources: Record<string, string>
): string {
  const lines = fields
    .filter((field) => field.name in sources)
    .map((field) => {
      const value = field.secret
        ? '<redacted>'
        : JSON.stringify(values[field.name])
      return `  ${field.name} = ${value} (${sources[field.name]})`
    })
  return `debug: ${title}\n${lines.join('\n')}`
}

/** Quotes an argument for POSIX shells when needed. */
function quote(arg: string): string {
  return /^[\w@%+=:,./-]+$/.test(arg)
    ? arg
    : `'${arg.replaceAll("'", `'\\''`)}'`
}

/** Returns the same command line with `--yes` added before any `--`. */
function rerunWithYes(name: string, args: string[]): string {
  const terminator = args.indexOf('--')
  const withYes =
    terminator === -1
      ? [...args, '--yes']
      : [...args.slice(0, terminator), '--yes', ...args.slice(terminator)]
  return [name, ...withYes].map(quote).join(' ')
}
