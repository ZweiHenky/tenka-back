import 'dotenv/config'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  PREVIEW_FREE_GRANT_REPAIR_SCRIPT_AUTH,
  resolvePreviewFreeGrantRepair,
} from './db-safety.mjs'

const script = 'prisma/repair-post-expiration-free-grant.ts'

try {
  const invocation = resolvePreviewFreeGrantRepair(process.argv.slice(2))
  if (!existsSync(resolve(process.cwd(), script))) throw new Error('Preview free grant repair script file not found')
  if (invocation.dryRun) {
    console.log('Protected post-expiration free grant repair is ready for preview. No database connection was opened.')
    process.exit(0)
  }

  const childEnv = { ...process.env }
  for (const variable of [
    'DATABASE_URL', 'DIRECT_DATABASE_URL', 'DEV_DATABASE_URL', 'DEV_DIRECT_DATABASE_URL',
    'TEST_DATABASE_URL', 'SHADOW_DATABASE_URL', 'PRODUCTION_MIGRATION_TOKEN',
  ]) delete childEnv[variable]
  childEnv.APP_ENV = 'preview'
  childEnv.DB_TARGET = 'preview'
  childEnv.DATABASE_URL = invocation.databaseUrl
  childEnv.DIRECT_DATABASE_URL = invocation.directDatabaseUrl
  childEnv.PREVIEW_FREE_GRANT_REPAIR_SCRIPT_AUTH = PREVIEW_FREE_GRANT_REPAIR_SCRIPT_AUTH

  console.log('Running protected post-expiration free grant repair for preview')
  const result = spawnSync(
    process.execPath,
    [
      fileURLToPath(import.meta.resolve('ts-node-dev/lib/bin.js')),
      '--transpile-only', '--exit-child', script, ...invocation.childArgs,
    ],
    { cwd: process.cwd(), env: childEnv, stdio: 'inherit' },
  )
  if (result.error) throw result.error
  process.exit(result.status ?? 1)
} catch (error) {
  console.error(`Preview free grant repair blocked: ${error instanceof Error ? error.message : 'unknown error'}`)
  process.exit(1)
}
