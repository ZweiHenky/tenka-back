import { z } from 'zod';

export const dashboardQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(100000).default(1),
  search: z.string().trim().max(100).default(''),
  category: z.string().max(60).default('Todas'),
});
export type DashboardQuery = z.infer<typeof dashboardQuerySchema>;
export const PAGE_SIZE = 20;
