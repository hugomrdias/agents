import { defineCli } from '../../src/index.ts'
import { commands } from './commands.ts'

/** Entry point with `update` enabled for real-process worker tests. */
const cli = defineCli({
  name: 'acme',
  version: '1.2.3',
  description: 'Example publishing CLI',
  commands,
  update: {
    npm: 'acme',
    homebrew: 'acme/tap/acme',
    manifestUrl: process.env.ACME_TEST_MANIFEST_URL,
  },
})

await cli.run()
