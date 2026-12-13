import { z } from 'zod';
import { curpSchema } from './identity';

export const posicionJugadorSchema = z.enum(['PORTERO', 'DEFENSA', 'LATERAL', 'CONTENCION', 'MEDIO', 'EXTREMO', 'DELANTERO']);

export const createJugadorSchema = z.object({
  nombre: z.string().trim().min(3).max(150),
  posicion: posicionJugadorSchema,
  photoAssetId: z.string().min(1).nullable().optional(),
  edad: z.number().int().min(0).max(120).optional(),
  curp: curpSchema,
  equipoId: z.string().min(1),
  dorsal: z.number().int().min(0).max(999),
});

export const updateJugadorSchema = z.object({
  nombre: z.string().min(1).optional(),
  posicion: posicionJugadorSchema.optional(),
  photoAssetId: z.string().min(1).nullable().optional(),
  edad: z.number().int().min(0).max(120).nullable().optional(),
  dorsal: z.number().int().min(0).max(999).optional(),
  equipoId: z.string().min(1).optional(),
});

export const assignJugadorSchema = z.object({
  equipoId: z.string().min(1),
  jugadorId: z.string().min(1),
  dorsal: z.number().int().min(0).max(999),
});

export const lookupJugadorByCodeSchema = z.object({
  codigo: z.string().trim().toUpperCase().regex(/^[A-F0-9]{32}$/, 'Ingresa el código de 32 caracteres del jugador'),
});

export const createMeSchema = z.object({
  nombre: z.string().trim().min(3).max(150),
  curp: curpSchema,
  posicion: posicionJugadorSchema,
  photoAssetId: z.string().min(1).nullable().optional(),
  edad: z.number().int().min(0).max(120).optional(),
});

export const updateMeSchema = z.object({
  nombre: z.string().trim().min(3).max(150).optional(),
  curp: curpSchema.optional(),
  posicion: posicionJugadorSchema.optional(),
  photoAssetId: z.string().min(1).nullable().optional(),
  edad: z.number().int().min(0).max(120).nullable().optional(),
});

export const divisionJugadorSchema = z.object({
  divisionId: z.string().min(1),
  equipoId: z.string().min(1),
  jugadorId: z.string().min(1),
});

export const resolveIdentitySchema = z.object({
  curp: curpSchema,
  userId: z.string().min(1).optional(),
  action: z.enum(['CORRECTION', 'LEGACY_LINK', 'ACCOUNT_RECOVERY']),
}).strict();
