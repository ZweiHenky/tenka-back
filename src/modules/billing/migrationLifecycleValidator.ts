import { z } from 'zod';

export const billingMigrationSelectionBodySchema = z.object({
  divisionId: z.string().trim().min(1),
}).strict();
