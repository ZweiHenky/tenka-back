import { loadCatalogManifestDraft } from '../src/modules/billing/catalogDraft';
import { parseDevelopmentCatalogInvocation } from '../src/modules/billing/developmentCatalogInvocation';
import { createDevelopmentPrismaClient } from '../src/utils/developmentDatabase';

const prisma = createDevelopmentPrismaClient();

async function main(): Promise<void> {
  const { manifest } = parseDevelopmentCatalogInvocation('load', process.argv.slice(2));
  const result = await loadCatalogManifestDraft(prisma, 'PREVIEW', manifest);
  console.log(`Billing catalog ${result.version} ready as DRAFT with ${result.productCount} products (${result.id}).`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'Billing catalog load failed');
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
