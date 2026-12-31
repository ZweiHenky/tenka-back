import { z } from 'zod';
import { AppError, ValidationError } from '../../utils/errors';

export const phoneSchema = z.string().max(32).transform((input) => {
  const phone = input.replace(/[\s().-]/g, '');
  if (/^\d{10}$/.test(phone)) return '+52' + phone;
  if (/^52\d{10}$/.test(phone)) return '+' + phone;
  return phone;
}).refine((phone) => phone.startsWith('+52') ? /^\+52\d{10}$/.test(phone) : /^\+[1-9]\d{7,14}$/.test(phone),
  'Escribe un teléfono de 10 dígitos para México o incluye el código internacional con +');

export function assertPhoneUnchanged(current: string | null, next: string | undefined, photo: string | null) {
  if (!next) return;
  const registered = phoneSchema.safeParse(current);
  if (registered.success && registered.data !== next) throw new ValidationError('Para corregir tu teléfono, contacta a soporte');
  if (!photo) throw new ValidationError('Completa tu foto del rostro antes de registrar el teléfono');
}

// Prisma diagnostics can embed mutation arguments (including the private phone).
// Do not pass those errors/cause chains on to request logging or Sentry.
export function safeIdentityFailure(error: unknown): Error {
  if (error instanceof AppError) return error;
  const safe = new Error('No se pudo guardar la identidad deportiva');
  safe.name = 'PlayerIdentityWriteError';
  return safe;
}

export function assertPlayerIdentity(player: { nombre: string; foto?: string | null; telefono?: string | null } | null) {
  if (!player || !phoneSchema.safeParse(player.telefono).success || !player.foto || !player.nombre.trim()) {
    throw new ValidationError(`${player?.nombre || 'El jugador'} debe completar teléfono y foto para participar`);
  }
}
