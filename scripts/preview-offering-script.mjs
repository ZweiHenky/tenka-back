import 'dotenv/config'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const [action, ...options] = process.argv.slice(2)
try {
  if (!['inspect', 'configure'].includes(action)) throw new Error('Expected inspect or configure')
  const required = action === 'configure' ? ['--confirm=preview-offering-v2'] : []
  if (options.length !== required.length || required.some((value) => !options.includes(value))) throw new Error('Invalid preview offering confirmation')
  if (process.env.APP_ENV !== 'preview' || process.env.DB_TARGET !== 'preview'
    || process.env.RAILWAY_ENVIRONMENT_NAME !== 'staging'
    || !process.env.RAILWAY_PROJECT_ID || !process.env.RAILWAY_SERVICE_ID) throw new Error('Preview offering requires Railway staging')
  const result = spawnSync(process.execPath, [
    fileURLToPath(import.meta.resolve('ts-node-dev/lib/bin.js')), '--transpile-only', '--exit-child',
    'prisma/configure-preview-offering.ts', action,
  ], { cwd: process.cwd(), env: { ...process.env, BILLING_PREVIEW_OFFERING_AUTH: 'tenka-preview-offering-v2' }, stdio: 'inherit' })
  if (result.error) throw new Error('Preview offering runner failed')
  process.exit(result.status ?? 1)
} catch (error) {
  console.error(`Preview offering blocked: ${error instanceof Error ? error.message : 'unknown error'}`)
  process.exit(1)
}
