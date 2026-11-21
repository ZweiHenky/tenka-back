import { z } from 'zod';

const administrativeNameSchema = z.string().trim().nullish().transform((value) => value || 'No disponible');

export const createSchema = z.object({
  lat: z.number().finite().min(-90).max(90),
  lng: z.number().finite().min(-180).max(180),
  nombreCompleto: z.string().min(1),
  estado: administrativeNameSchema,
  municipio: administrativeNameSchema,
});

export const updateSchema = z.object({
  lat: z.number().finite().min(-90).max(90).optional(),
  lng: z.number().finite().min(-180).max(180).optional(),
  nombreCompleto: z.string().min(1).optional(),
  estado: administrativeNameSchema.optional(),
  municipio: administrativeNameSchema.optional(),
});

export const findOrCreateSchema = z.object({
  lat: z.number().finite().min(-90).max(90),
  lng: z.number().finite().min(-180).max(180),
  nombreCompleto: z.string().min(1),
  estado: administrativeNameSchema,
  municipio: administrativeNameSchema,
});

export type CreateInput = z.output<typeof createSchema>;
export type UpdateInput = z.output<typeof updateSchema>;
export type FindOrCreateInput = z.output<typeof findOrCreateSchema>;
