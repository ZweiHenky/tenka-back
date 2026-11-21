import type { Prisma } from '../../generated/prisma/client';
import { ValidationError } from '../../utils/errors';
import { premioSchema, premiosSchema } from './validator';

export async function lockDivisionPrizes(tx: Prisma.TransactionClient, divisionId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`division-prizes:${divisionId}`}))`;
}

export function prizeNestedWrite(value: unknown, replace: boolean) {
  const parsed = premiosSchema.safeParse(value);
  if (!parsed.success) throw new ValidationError(parsed.error.issues[0].message);
  return { ...(replace ? { deleteMany: {} } : {}), create: parsed.data };
}

export async function validatePrizeWrite(tx: Prisma.TransactionClient, divisionId: string, value: unknown, id?: string) {
  const parsed = premioSchema.safeParse(value);
  if (!parsed.success) throw new ValidationError(parsed.error.issues[0].message);
  const duplicate = await tx.premio.findFirst({
    where: { divisionId, tipo: parsed.data.tipo, posicion: parsed.data.posicion, ...(id ? { id: { not: id } } : {}) },
    select: { id: true },
  });
  if (duplicate) throw new ValidationError('Ya existe un premio para ese lugar o para el goleador');
  return parsed.data;
}
