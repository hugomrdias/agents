import * as z from 'zod'
import {
  defineCli,
  defineCommand,
  defineHandler,
  type Handler,
} from '../../src/index.ts'

const importGrant = defineCommand({
  name: 'import',
  description: 'Import a grant token',
  input: z.strictObject({
    grant: z.string().describe('Grant token'),
  }),
  env: { grant: 'ACME_GRANT' },
  secrets: ['grant'],
  secretFiles: ['grant'],
  output: z.object({ length: z.number() }),
  handler: async (): Promise<{ default: Handler }> => ({
    default: defineHandler(importGrant, ({ input, ok }) =>
      ok({ length: input.grant.length })
    ),
  }),
})

/** Entry point with `secretFiles` enabled for real-process stdin signal tests. */
const cli = defineCli({
  name: 'acme',
  version: '1.0.0',
  commands: [importGrant],
})

const running = cli.run()
if (process.env.ACME_TEST_READY) {
  process.stderr.write('acme: signal handlers ready\n')
}
await running
