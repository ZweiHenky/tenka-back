import { PrismaPg } from '@prisma/adapter-pg';
import { env } from '../config/env';
import { PrismaClient } from '../generated/prisma/client';

const SCRIPT_AUTH = 'tenka-preview-free-grant-repair-script-v1';

export function assertPreviewFreeGrantRepairContext(): void {
  if (process.env.PREVIEW_FREE_GRANT_REPAIR_SCRIPT_AUTH !== SCRIPT_AUTH) {
    throw new Error('Direct preview free grant repair execution is disabled. Use the protected pnpm command.');
  }
  if (env.APP_ENV !== 'preview' || env.DB_TARGET !== 'preview') {
    throw new Error('Post-expiration free grant repair requires the preview target.');
  }
  if (process.env.RAILWAY_ENVIRONMENT_NAME !== 'staging'
    || !process.env.RAILWAY_PROJECT_ID || !process.env.RAILWAY_SERVICE_ID) {
    throw new Error('Post-expiration free grant repair requires Railway staging context.');
  }
}

export function createPreviewFreeGrantRepairPrismaClient(): PrismaClient {
  assertPreviewFreeGrantRepairContext();
  return new PrismaClient({ adapter: new PrismaPg({ connectionString: env.DATABASE_URL }) });
}
