import { createHmac } from 'node:crypto';
import { z } from 'zod';
import { AppError, ValidationError } from '../../utils/errors';

export function normalizeCurp(value: string): string {
  return value.replace(/\s/g, '').toUpperCase();
}

export function isValidCurp(value: string, today = new Date()): boolean {
  const curp = normalizeCurp(value);
  if (!/^[A-Z][AEIOUX][A-Z]{2}\d{6}[HM](AS|BC|BS|CC|CL|CM|CS|CH|DF|DG|GT|GR|HG|JC|MC|MN|MS|NT|NL|OC|PL|QT|QR|SP|SL|SR|TC|TS|TL|VZ|YN|ZS|NE)[B-DF-HJ-NP-TV-Z]{3}[A-Z0-9]\d$/.test(curp)) return false;
  const year = (/[0-9]/.test(curp[16]) ? 1900 : 2000) + Number(curp.slice(4, 6));
  const month = Number(curp.slice(6, 8));
  const day = Number(curp.slice(8, 10));
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day || date > today) return false;
  const alphabet = '0123456789ABCDEFGHIJKLMNÑOPQRSTUVWXYZ';
  const sum = [...curp.slice(0, 17)].reduce((total, char, index) => total + alphabet.indexOf(char) * (18 - index), 0);
  return (10 - sum % 10) % 10 === Number(curp[17]);
}

export const curpSchema = z.string().max(64).transform(normalizeCurp).refine(isValidCurp, 'La CURP no es válida; revisa los 18 caracteres');

export function fingerprintCurp(curp: string, key: string | undefined): string {
  if (!key || key.length < 32) throw new ValidationError('El registro de identidad no está disponible; contacta a soporte');
  return createHmac('sha256', key).update(`tenka:curp:v1:${normalizeCurp(curp)}`).digest('hex');
}

// Prisma diagnostics can embed mutation arguments (including the private HMAC).
// Do not pass those errors/cause chains on to request logging or Sentry.
export function safeIdentityFailure(error: unknown): Error {
  if (error instanceof AppError) return error;
  const safe = new Error('No se pudo guardar la identidad deportiva');
  safe.name = 'PlayerIdentityWriteError';
  return safe;
}

export function assertPlayerIdentity(player: { nombre: string; foto?: string | null; curpRegistradaEn?: Date | string | null } | null) {
  if (!player?.curpRegistradaEn || !player.foto || !player.nombre.trim()) {
    throw new ValidationError(`${player?.nombre || 'El jugador'} debe completar CURP y foto en Mi perfil para participar`);
  }
}
