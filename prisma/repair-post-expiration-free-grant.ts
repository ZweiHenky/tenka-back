import { repairPostExpirationFreeGrant } from '../src/modules/billing/postExpirationFreeGrantRepair';
import {
  assertPreviewFreeGrantRepairContext,
  createPreviewFreeGrantRepairPrismaClient,
} from '../src/utils/previewFreeGrantRepairDatabase';

const ACCOUNT_OPTION = '--billing-account-id=';
const CONFIRMATION = '--confirm=preview-post-expiration-free-grant-repair';

function parseInvocation(args: string[]): string {
  const accountOptions = args.filter((option) => option.startsWith(ACCOUNT_OPTION));
  if (args.length !== 2 || accountOptions.length !== 1 || !args.includes(CONFIRMATION)) {
    throw new Error('Invalid protected post-expiration free grant repair invocation');
  }
  const billingAccountId = accountOptions[0].slice(ACCOUNT_OPTION.length);
  if (!/^billing_[A-Za-z0-9_-]{8,100}$/.test(billingAccountId)) {
    throw new Error('Invalid protected post-expiration free grant repair invocation');
  }
  return billingAccountId;
}

async function main(): Promise<void> {
  const billingAccountId = parseInvocation(process.argv.slice(2));
  assertPreviewFreeGrantRepairContext();
  const prisma = createPreviewFreeGrantRepairPrismaClient();
  try {
    const result = await repairPostExpirationFreeGrant(prisma, billingAccountId);
    console.log(`Post-expiration free grant repair completed: status=${result.status}`);
    if (result.status === 'UNCHANGED' && result.reason !== 'GRANT_EXISTS') process.exitCode = 2;
  } finally {
    await prisma.$disconnect();
  }
}

main().catch(() => {
  console.error('Post-expiration free grant repair failed: code=POST_EXPIRATION_FREE_GRANT_REPAIR_FAILED.');
  process.exitCode = 1;
});
