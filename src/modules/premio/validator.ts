import { z } from 'zod';

const fields = {
  tipo: z.enum(['POSICION', 'GOLEADOR']).default('POSICION'),
  posicion: z.number().int().min(0).max(3),
  titulo: z.string().trim().min(1).max(120),
  monto: z.number().finite().nonnegative().nullable().optional(),
  descripcion: z.string().trim().max(1000).nullable().optional(),
};

function validPosition(data: { tipo: string; posicion: number }): boolean {
  return data.tipo === 'GOLEADOR' ? data.posicion === 0 : data.posicion >= 1;
}

export const premioSchema = z.object(fields).refine(validPosition, {
  message: 'Usa los lugares del 1 al 3; el premio de goleador usa posición 0',
});

export const premiosSchema = z.array(premioSchema).max(4).superRefine((rows, ctx) => {
  const keys = rows.map((row) => `${row.tipo}:${row.posicion}`);
  if (new Set(keys).size !== keys.length) {
    ctx.addIssue({ code: 'custom', message: 'No repitas lugares ni el premio de goleador' });
  }
});

export const createSchema = z.object({ ...fields, divisionId: z.string().min(1) }).refine(validPosition, {
  message: 'Usa los lugares del 1 al 3; el premio de goleador usa posición 0',
});
export const updateSchema = z.object({ ...fields, tipo: z.enum(['POSICION', 'GOLEADOR']) }).partial();
export type PremioInput = z.output<typeof premioSchema>;
export type CreateInput = z.output<typeof createSchema>;
export type UpdateInput = z.output<typeof updateSchema>;
