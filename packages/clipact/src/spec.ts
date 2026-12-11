import type { AnyCommand, Schema } from './define.ts'
import { BUILTIN_ERROR_CODES, DefinitionError } from './errors.ts'
import { fromJsonSchema } from './json-schema.ts'
import { FRAMEWORK_FLAGS } from './route.ts'

/** A JSON Schema object as produced by Standard JSON Schema converters. */
export type JsonSchema = Record<string, unknown>

/** The JSON type a field's command-line value is converted to. */
export type FieldKind =
  | 'string'
  | 'number'
  | 'integer'
  | 'boolean'
  | 'array'
  | 'object'
  | 'unknown'

/** Everything the runtime needs to know about one input field. */
export interface FieldSpec {
  name: string
  /** Flag name without dashes, such as `private-key` for `privateKey`. */
  flag: string
  kind: FieldKind
  /** Kind of array items. */
  itemKind: FieldKind
  required: boolean
  description: string | undefined
  default: unknown
  enum: unknown[] | undefined
  positional: boolean
  /** The last positional, collecting remaining arguments. */
  variadic: boolean
  env: string | undefined
  secret: boolean
  /** Flag name without dashes for reading a secret from a file or stdin, such as `grant-file`. */
  secretFileFlag: string | undefined
}

/** A command's resolved fields and JSON Schemas. */
export interface CommandSpec {
  path: string
  command: AnyCommand
  input: Schema
  inputJsonSchema: JsonSchema
  /** Converted on first use; only `schema` and agent help read it. */
  readonly outputJsonSchema: JsonSchema | undefined
  fields: FieldSpec[]
  positionals: FieldSpec[]
  byName: Map<string, FieldSpec>
  byFlag: Map<string, FieldSpec>
  /** Maps a secret file flag name without dashes, such as `grant-file`, to its field. */
  bySecretFileFlag: Map<string, FieldSpec>
  /** Declared error codes followed by the built-in ones. */
  errors: string[]
}

/** The JSON Schema dialect `schema` publishes. */
export const JSON_SCHEMA_TARGET = { target: 'draft-2020-12' } as const

/** Standard schema for commands without `input`: an empty object. */
export const EMPTY_INPUT: Schema = fromJsonSchema({
  type: 'object',
  properties: {},
  additionalProperties: false,
})

/**
 * Converts a camelCase field name to a flag name: `privateKey` to
 * `private-key`, and acronyms as one word, `rpcURL` to `rpc-url`.
 */
export function toFlag(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1-$2')
    .toLowerCase()
}

const cache = new WeakMap<AnyCommand, CommandSpec>()

/**
 * Resolves a command's fields from its input JSON Schema and checks the
 * definition. Runs only for the command being executed or described, so
 * startup never converts every schema.
 */
export function resolveSpec(command: AnyCommand, path: string): CommandSpec {
  const cached = cache.get(command)
  if (cached) {
    return cached
  }
  const input: Schema = command.input ?? EMPTY_INPUT
  const positionalNames: string[] = command.positionals ?? []
  const { inputJsonSchema, fields } = resolveFields(
    input,
    {
      env: command.env ?? {},
      secrets: command.secrets ?? [],
      secretFiles: command.secretFiles ?? [],
      positionals: positionalNames,
    },
    path
  )

  const byName = new Map(fields.map((field) => [field.name, field]))
  const positionals = positionalNames.map(
    (name) => byName.get(name) as FieldSpec
  )
  let seenOptional = false
  for (const [index, field] of positionals.entries()) {
    if (field.kind === 'array' && index !== positionals.length - 1) {
      throw new DefinitionError(
        path,
        `only the last positional may be an array ("${field.name}")`
      )
    }
    if (field.kind === 'boolean' || field.kind === 'object') {
      throw new DefinitionError(
        path,
        `positional "${field.name}" must not be a ${field.kind}`
      )
    }
    if (field.secret) {
      throw new DefinitionError(
        path,
        `secret "${field.name}" cannot be positional`
      )
    }
    if (field.required && seenOptional) {
      throw new DefinitionError(
        path,
        `required positional "${field.name}" follows an optional one`
      )
    }
    seenOptional ||= !field.required
  }

  const byFlag = new Map<string, FieldSpec>()
  for (const field of fields) {
    if (FRAMEWORK_FLAGS.some((flag) => flag.name === field.flag)) {
      throw new DefinitionError(
        path,
        `field "${field.name}" clashes with the framework flag --${field.flag}`
      )
    }
    const other = byFlag.get(field.flag)
    if (other) {
      throw new DefinitionError(
        path,
        `fields "${other.name}" and "${field.name}" both use --${field.flag}`
      )
    }
    byFlag.set(field.flag, field)
  }

  const bySecretFileFlag = new Map<string, FieldSpec>()
  for (const field of fields) {
    if (!field.secretFileFlag) {
      continue
    }
    if (FRAMEWORK_FLAGS.some((flag) => flag.name === field.secretFileFlag)) {
      throw new DefinitionError(
        path,
        `secret file flag --${field.secretFileFlag} of "${field.name}" clashes with the framework flag --${field.secretFileFlag}`
      )
    }
    const existingField = byFlag.get(field.secretFileFlag)
    if (existingField) {
      throw new DefinitionError(
        path,
        `secret file flag --${field.secretFileFlag} of "${field.name}" clashes with field "${existingField.name}"`
      )
    }
    const existingSecret = bySecretFileFlag.get(field.secretFileFlag)
    if (existingSecret) {
      throw new DefinitionError(
        path,
        `fields "${existingSecret.name}" and "${field.name}" both use --${field.secretFileFlag}`
      )
    }
    bySecretFileFlag.set(field.secretFileFlag, field)
  }

  let outputJsonSchema: JsonSchema | undefined
  const spec: CommandSpec = {
    path,
    command,
    input,
    inputJsonSchema,
    get outputJsonSchema() {
      outputJsonSchema ??=
        command.output?.['~standard'].jsonSchema.output(JSON_SCHEMA_TARGET)
      return outputJsonSchema
    },
    fields,
    positionals,
    byName,
    byFlag,
    bySecretFileFlag,
    errors: [...(command.errors ?? []), ...BUILTIN_ERROR_CODES],
  }
  cache.set(command, spec)
  return spec
}

/** How an input schema's fields map to positionals and environment variables. */
export interface FieldOptions {
  env: Record<string, string | undefined>
  secrets: string[]
  secretFiles?: string[]
  positionals: string[]
}

/**
 * Converts an input schema to JSON Schema and describes each of its fields.
 * `path` names the definition in errors, such as a command path or `globals`.
 */
export function resolveFields(
  input: Schema,
  options: FieldOptions,
  path: string
): { inputJsonSchema: JsonSchema; fields: FieldSpec[] } {
  const inputJsonSchema =
    input['~standard'].jsonSchema.input(JSON_SCHEMA_TARGET)
  if (inputJsonSchema.type !== 'object') {
    throw new DefinitionError(path, 'input must be an object schema')
  }
  const properties = (inputJsonSchema.properties ?? {}) as Record<
    string,
    JsonSchema
  >
  const required = new Set((inputJsonSchema.required ?? []) as string[])
  const { env, positionals } = options
  const secrets = new Set(options.secrets)
  const secretFiles = new Set(options.secretFiles ?? [])

  for (const name of [
    ...positionals,
    ...secrets,
    ...secretFiles,
    ...Object.keys(env),
  ]) {
    if (!(name in properties)) {
      throw new DefinitionError(path, `"${name}" is not an input field`)
    }
  }
  for (const name of secretFiles) {
    if (!secrets.has(name)) {
      throw new DefinitionError(
        path,
        `secret file field "${name}" must also be listed in secrets`
      )
    }
  }

  const fields: FieldSpec[] = Object.entries(properties).map(
    ([name, schema]) => {
      const resolved = deref(schema, inputJsonSchema)
      const kind = kindOf(resolved, inputJsonSchema)
      const items =
        kind === 'array'
          ? deref((resolved.items ?? {}) as JsonSchema, inputJsonSchema)
          : undefined
      const index = positionals.indexOf(name)
      const flag = toFlag(name)
      return {
        name,
        flag,
        kind,
        itemKind: items ? kindOf(items, inputJsonSchema) : 'unknown',
        required: required.has(name),
        description:
          (resolved.description as string | undefined) ??
          (schema.description as string | undefined),
        default: schema.default ?? resolved.default,
        enum: (resolved.enum ?? items?.enum) as unknown[] | undefined,
        positional: index !== -1,
        variadic:
          index !== -1 && index === positionals.length - 1 && kind === 'array',
        env: env[name],
        secret: secrets.has(name),
        secretFileFlag: secretFiles.has(name) ? `${flag}-file` : undefined,
      }
    }
  )
  return { inputJsonSchema, fields }
}

/** Follows a local `$ref` such as `#/$defs/Network`. */
function deref(schema: JsonSchema, root: JsonSchema): JsonSchema {
  const ref = schema.$ref
  if (typeof ref !== 'string' || !ref.startsWith('#/')) {
    return schema
  }
  let target: unknown = root
  for (const part of ref.slice(2).split('/')) {
    target = (target as Record<string, unknown> | undefined)?.[part]
  }
  return (target as JsonSchema | undefined) ?? schema
}

/** Returns the single non-null JSON type a value must have, or `unknown`. */
function kindOf(schema: JsonSchema, root: JsonSchema): FieldKind {
  const kinds = new Set<FieldKind>()
  const visit = (node: JsonSchema) => {
    const resolved = deref(node, root)
    const branches = (resolved.anyOf ?? resolved.oneOf) as
      | JsonSchema[]
      | undefined
    if (branches) {
      for (const branch of branches) {
        visit(branch)
      }
      return
    }
    const values =
      'const' in resolved
        ? [resolved.const]
        : Array.isArray(resolved.enum)
          ? resolved.enum
          : undefined
    if (values) {
      for (const value of values) {
        if (value !== null) {
          kinds.add(kindOfValue(value))
        }
      }
      return
    }
    const types = ([] as unknown[]).concat(resolved.type ?? [])
    if (types.length === 0) {
      kinds.add('unknown')
    }
    for (const type of types) {
      if (type !== 'null') {
        kinds.add(type as FieldKind)
      }
    }
  }
  visit(schema)
  if (kinds.size === 2 && kinds.has('integer') && kinds.has('number')) {
    return 'number'
  }
  return kinds.size === 1 ? ([...kinds][0] as FieldKind) : 'unknown'
}

/** Maps a non-null JavaScript value to its JSON type. */
function kindOfValue(value: unknown): FieldKind {
  if (Array.isArray(value)) {
    return 'array'
  }
  const type = typeof value
  return type === 'string' ||
    type === 'number' ||
    type === 'boolean' ||
    type === 'object'
    ? type
    : 'unknown'
}
