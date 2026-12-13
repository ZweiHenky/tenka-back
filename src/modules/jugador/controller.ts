import { Request, Response, NextFunction } from 'express';
import { prisma } from '../../config/database';
import { ok, created, noContent } from '../../utils/response';
import { AppError, ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../utils/errors';
import { assertOwnerOrAdmin, isAdmin } from '../../utils/authorization';
import { assignJugadorSchema, createJugadorSchema, createMeSchema, divisionJugadorSchema, lookupJugadorByCodeSchema, resolveIdentitySchema, updateJugadorSchema, updateMeSchema } from './validator';
import { env } from '../../config/env';
import { fingerprintCurp, safeIdentityFailure } from './identity';
import { mediaService } from '../media/service';
import { visibleDivisionWhere } from '../../utils/divisionVisibility';
import { parsePagination } from '../../utils/pagination';
import { signalBackgroundJob } from '../../workers/jobSignals';
import { firstIssueMessage } from '../../utils/validation';
import { jugadorService } from './service';

function sanitizePublic(jugador: any) {
  return {
    ...jugador,
    telefono: null,
    showPhoneInPublicProfile: false,
    userId: undefined,
    fotoPublicId: undefined,
  };
}

async function assertTeamOwner(equipoId: string, req: Request) {
  const equipo = await prisma.equipo.findUnique({ where: { id: equipoId }, select: { userId: true } });
  if (!equipo) throw new NotFoundError('Equipo');
  assertOwnerOrAdmin(req.user!, equipo.userId, 'Equipo');
}

const jugadorInclude = {
  equipos: {
    include: { equipo: { select: { id: true, nombre: true, logo: true } } },
  },
} as const;

export const jugadorController = {
  // Support-only: identity evidence is reviewed offline. Knowing a CURP never
  // authorizes this route and never auto-links someone else's profile.
  async resolveIdentity(req: Request, res: Response, next: NextFunction) {
    try {
      if (!isAdmin(req.user!)) throw new ForbiddenError('Solo soporte puede resolver identidades');
      const p = resolveIdentitySchema.safeParse(req.body);
      if (!p.success) throw new ValidationError(firstIssueMessage(p.error));
      const curpFingerprint = fingerprintCurp(p.data.curp, env.CURP_HMAC_KEY);
      const result = await prisma.$transaction(async (tx) => {
        await mediaService.lockAttachmentTarget(tx, 'jugador', req.params.id);
        const player = await tx.jugador.findUnique({ where: { id: req.params.id } });
        if (!player) throw new NotFoundError('Jugador');
        if (!player.foto || player.nombre.trim().length < 3) throw new ValidationError('Completa nombre y foto antes de resolver la identidad');
        if (p.data.action !== 'CORRECTION' && !p.data.userId) throw new ValidationError('Indica la cuenta a vincular');
        if (p.data.userId && !await tx.user.findUnique({ where: { id: p.data.userId }, select: { id: true } })) throw new NotFoundError('Usuario');
        await tx.jugadorIdentidad.upsert({ where: { jugadorId: player.id }, create: { jugadorId: player.id, curpFingerprint }, update: { curpFingerprint } });
        const updated = await tx.jugador.update({ where: { id: player.id }, data: {
          ...(p.data.userId && { userId: p.data.userId }), curpRegistradaEn: player.curpRegistradaEn ?? new Date(), identityUpdatedAt: new Date(),
        }, include: jugadorInclude });
        await tx.jugadorIdentityAudit.create({ data: { jugadorIdSnapshot: player.id, actorIdSnapshot: req.user!.id, action: p.data.action } });
        return updated;
      });
      ok(res, result, 'Identidad resuelta por soporte');
    } catch (e: any) {
      if (e?.code === 'P2002') next(new ConflictError('La CURP o la cuenta ya están vinculadas a otro perfil; revisa el conflicto antes de continuar'));
      else next(safeIdentityFailure(e));
    }
  },
  async list(req: Request, res: Response, next: NextFunction) {
    try {
      const { equipoId, search } = req.query;
      const where: any = {};
      if (equipoId) where.equipos = { some: { equipoId: equipoId as string } };
      if (search) where.nombre = { contains: search as string, mode: 'insensitive' };

      if (equipoId) {
        const jugadores = await prisma.jugador.findMany({ where, orderBy: { nombre: 'asc' }, include: jugadorInclude });
        ok(res, jugadores.map(sanitizePublic));
        return;
      }
      const { skip, take } = parsePagination(req.query);
      const [jugadores, total] = await Promise.all([
        prisma.jugador.findMany({ where, orderBy: { nombre: 'asc' }, include: jugadorInclude, skip, take }),
        prisma.jugador.count({ where }),
      ]);
      ok(res, { rows: jugadores.map(sanitizePublic), total });
    } catch (e) { next(e); }
  },

  async getById(req: Request, res: Response, next: NextFunction) {
    try {
      const jugador = await prisma.jugador.findUnique({
        where: { id: req.params.id },
        include: jugadorInclude,
      });
      if (!jugador) throw new ValidationError('Jugador no encontrado');
      ok(res, sanitizePublic(jugador));
    } catch (e) { next(e); }
  },

  async create(req: Request, res: Response, next: NextFunction) {
    try {
      const p = createJugadorSchema.safeParse(req.body);
      if (!p.success) throw new ValidationError(firstIssueMessage(p.error));
      const { equipoId, dorsal, photoAssetId, curp, ...jugadorData } = p.data;
      await assertTeamOwner(equipoId, req);
      if (!isAdmin(req.user!)) throw new ForbiddenError('Agrega al jugador usando el código de su perfil');
      const curpFingerprint = fingerprintCurp(curp, env.CURP_HMAC_KEY);

      const jugador = await prisma.$transaction(async (tx) => {
        const media = await mediaService.prepareAttachment(tx, photoAssetId, req.user!.id, 'PLAYER_PHOTO');
        if (!media?.url) throw new ValidationError('La foto del rostro es obligatoria');
        return tx.jugador.create({
          data: {
            ...jugadorData,
            curpRegistradaEn: new Date(), identityUpdatedAt: new Date(),
            identidad: { create: { curpFingerprint } },
            ...(media && { foto: media.url, fotoPublicId: media.publicId }),
            equipos: { create: { equipoId, dorsal } },
          },
          include: jugadorInclude,
        });
      });
      signalBackgroundJob('media-deletion');
      created(res, jugador, 'Jugador creado exitosamente');
    } catch (e: any) {
      if (e?.code === 'P2002') next(new ConflictError('La CURP ya está registrada o el dorsal está ocupado; contacta a soporte'));
      else next(safeIdentityFailure(e));
    }
  },

  async update(req: Request, res: Response, next: NextFunction) {
    try {
      const p = updateJugadorSchema.safeParse(req.body);
      if (!p.success) throw new ValidationError(firstIssueMessage(p.error));
      const { equipoId, dorsal, photoAssetId, ...jugadorData } = p.data;
      if (photoAssetId === null) throw new ValidationError('La foto del rostro es obligatoria; puedes reemplazarla pero no quitarla');

      if (!isAdmin(req.user!)) {
        if (!equipoId || dorsal == null || Object.keys(jugadorData).length > 0 || photoAssetId !== undefined) {
          throw new ForbiddenError('Los dueños de equipo solo pueden actualizar el dorsal');
        }
        await assertTeamOwner(equipoId, req);
      } else if (equipoId) {
        await assertTeamOwner(equipoId, req);
      }

      const jugador = await prisma.$transaction(async (tx) => {
        await mediaService.lockAttachmentTarget(tx, 'jugador', req.params.id);
        const old = await tx.jugador.findUniqueOrThrow({ where: { id: req.params.id }, select: { foto: true, fotoPublicId: true } });
        const media = await mediaService.prepareAttachment(tx, photoAssetId, req.user!.id, 'PLAYER_PHOTO', old.foto, old.fotoPublicId);
        if (dorsal != null && equipoId) {
          const membership = await tx.equipoJugador.findUnique({
            where: { equipoId_jugadorId: { equipoId, jugadorId: req.params.id } },
            select: { jugadorId: true },
          });
          if (!membership) throw new NotFoundError('Jugador en este equipo');
          await tx.equipoJugador.update({
            where: { equipoId_jugadorId: { equipoId, jugadorId: req.params.id } },
            data: { dorsal },
          });
          await tx.divisionJugador.updateMany({ where: { equipoId, jugadorId: req.params.id }, data: { dorsal } });
        }
        return Object.keys(jugadorData).length > 0 || media
          ? tx.jugador.update({ where: { id: req.params.id }, data: { ...jugadorData, ...(media && { foto: media.url, fotoPublicId: media.publicId }), ...((jugadorData.nombre || media) && { identityUpdatedAt: new Date() }) }, include: jugadorInclude })
          : tx.jugador.findUniqueOrThrow({ where: { id: req.params.id }, include: jugadorInclude });
      });
      signalBackgroundJob('media-deletion');
      ok(res, jugador, 'Jugador actualizado exitosamente');
    } catch (e: any) {
      if (e?.code === 'P2002') next(new ConflictError('Ese dorsal ya está usado en este equipo'));
      else if (e?.code === 'P2025') next(new NotFoundError('Jugador'));
      else next(e);
    }
  },

  async delete(req: Request, res: Response, next: NextFunction) {
    try {
      const jugador = await prisma.jugador.findUnique({ where: { id: req.params.id }, select: { userId: true, foto: true, fotoPublicId: true } });
      if (!jugador) throw new NotFoundError('Jugador');
      if (!isAdmin(req.user!) && jugador.userId !== req.user!.id) throw new NotFoundError('Jugador');
      await prisma.$transaction(async (tx) => {
        await mediaService.scheduleImageCleanup(jugador.foto, jugador.fotoPublicId, tx);
        await tx.jugador.delete({ where: { id: req.params.id } });
      });
      signalBackgroundJob('media-deletion');
      noContent(res);
    } catch (e) { next(e); }
  },

  async assignToTeam(req: Request, res: Response, next: NextFunction) {
    try {
      const p = assignJugadorSchema.safeParse(req.body);
      if (!p.success) throw new ValidationError(firstIssueMessage(p.error));
      await assertTeamOwner(p.data.equipoId, req);
      const result = await prisma.$transaction(async (tx) => {
        const jugador = await tx.jugador.findUnique({ where: { id: p.data.jugadorId }, select: { id: true } });
        if (!jugador) throw new NotFoundError('Jugador');

        const membership = await tx.equipoJugador.findUnique({
          where: { equipoId_jugadorId: { equipoId: p.data.equipoId, jugadorId: p.data.jugadorId } },
          select: { equipoId: true, jugadorId: true, dorsal: true },
        });
        if (membership) {
          if (membership.dorsal !== p.data.dorsal) throw new ConflictError('El jugador ya pertenece a este equipo');
          return { membership, alreadyAssigned: true };
        }

        const occupiedDorsal = await tx.equipoJugador.findUnique({
          where: { equipoId_dorsal: { equipoId: p.data.equipoId, dorsal: p.data.dorsal } },
          select: { jugadorId: true },
        });
        if (occupiedDorsal) throw new ConflictError('El dorsal ya está ocupado en este equipo');

        const createdMembership = await tx.equipoJugador.create({ data: p.data });
        await tx.divisionJugador.updateMany({
          where: { equipoId: p.data.equipoId, jugadorId: p.data.jugadorId },
          data: { dorsal: p.data.dorsal },
        });
        return { membership: createdMembership, alreadyAssigned: false };
      });
      if (result.alreadyAssigned) ok(res, result.membership, 'Jugador ya asignado al equipo');
      else created(res, result.membership, 'Jugador asignado al equipo');
    } catch (e: any) {
      if (e?.code === 'P2002') {
        const data = assignJugadorSchema.safeParse(req.body);
        if (!data.success) return next(e);
        const membership = await prisma.equipoJugador.findUnique({
          where: { equipoId_jugadorId: { equipoId: data.data.equipoId, jugadorId: data.data.jugadorId } },
          select: { equipoId: true, jugadorId: true, dorsal: true },
        });
        if (membership?.dorsal === data.data.dorsal) return ok(res, membership, 'Jugador ya asignado al equipo');
        if (membership) return next(new ConflictError('El jugador ya pertenece a este equipo'));
        return next(new ConflictError('El dorsal ya está ocupado en este equipo'));
      }
      if (e?.code === 'P2003') return next(new NotFoundError('Jugador'));
      next(e);
    }
  },

  async lookupByCode(req: Request, res: Response, next: NextFunction) {
    try {
      const p = lookupJugadorByCodeSchema.safeParse(req.body);
      if (!p.success) throw new ValidationError(firstIssueMessage(p.error));
      await assertTeamOwner(req.params.equipoId, req);

      const jugador = await prisma.jugador.findFirst({
        where: {
          codigoPublico: p.data.codigo,
        },
        select: {
          id: true,
          nombre: true,
          foto: true,
          posicion: true,
          equipos: {
            where: { equipoId: req.params.equipoId },
            select: { dorsal: true },
            take: 1,
          },
        },
      });
      if (!jugador) throw new AppError(404, 'No encontramos un perfil de jugador con este código');

      const membership = jugador.equipos[0];
      ok(res, {
        id: jugador.id,
        nombre: jugador.nombre,
        foto: jugador.foto,
        posicion: jugador.posicion,
        yaPertenece: Boolean(membership),
        dorsal: membership?.dorsal ?? null,
      });
    } catch (e) { next(e); }
  },

  async removeFromTeam(req: Request, res: Response, next: NextFunction) {
    try {
      await assertTeamOwner(req.params.equipoId, req);
      await prisma.equipoJugador.delete({
        where: { equipoId_jugadorId: { equipoId: req.params.equipoId, jugadorId: req.params.jugadorId } },
      });
      noContent(res);
    } catch (e) { next(e); }
  },

  async listDivisionsByPlayer(req: Request, res: Response, next: NextFunction) {
    try {
      const data = await prisma.divisionJugador.findMany({
        where: { jugadorId: req.params.jugadorId, division: visibleDivisionWhere(req.user) },
        include: {
          division: {
            include: {
              liga: { select: { id: true, nombre: true, logo: true } },
              estadoLiga: { select: { id: true, nombre: true } },
            },
          },
          equipo: { select: { id: true, nombre: true, logo: true } },
        },
        orderBy: { createdAt: 'desc' },
      });
      ok(res, data);
    } catch (e) { next(e); }
  },

  async listByDivisionTeam(req: Request, res: Response, next: NextFunction) {
    try {
      const division = await prisma.division.findFirst({
        where: { id: req.params.divisionId, ...visibleDivisionWhere(req.user) },
        select: {
          jugadores: {
            where: { equipoId: req.params.equipoId },
            include: { jugador: true },
            orderBy: { jugador: { nombre: 'asc' } },
          },
        },
      });
      if (!division) throw new NotFoundError('División');
      ok(res, division.jugadores.map((entry) => ({ ...entry, jugador: sanitizePublic(entry.jugador) })));
    } catch (e) { next(e); }
  },

  async assignToDivision(req: Request, res: Response, next: NextFunction) {
    try {
      const p = divisionJugadorSchema.safeParse(req.body);
      if (!p.success) throw new ValidationError(firstIssueMessage(p.error));
      const result = await jugadorService.assignToDivision(p.data, req.user!);
      created(res, { ...result, jugador: sanitizePublic(result.jugador) }, 'Jugador habilitado en división');
    } catch (e: any) {
      if (e?.code === 'P2002') next(new ConflictError('Ese jugador ya está habilitado en esta división'));
      else if (e?.code === 'P2003') next(new ValidationError('El jugador debe pertenecer al equipo y el equipo a la división'));
      else next(e);
    }
  },

  async removeFromDivision(req: Request, res: Response, next: NextFunction) {
    try {
      await jugadorService.removeFromDivision(
        req.params.divisionId,
        req.params.equipoId,
        req.params.jugadorId,
        req.user!,
      );
      noContent(res);
    } catch (e) { next(e); }
  },

  async getMe(req: Request, res: Response, next: NextFunction) {
    try {
      const jugador = await prisma.jugador.findUnique({
        where: { userId: req.user!.id },
        include: jugadorInclude,
      });
      if (!jugador) return ok(res, null);
      ok(res, jugador);
    } catch (e) { next(e); }
  },

  async createMe(req: Request, res: Response, next: NextFunction) {
    try {
      const user = await prisma.user.findUnique({ where: { id: req.user!.id } });
      if (!user) throw new ValidationError('Usuario no encontrado');

      const existing = await prisma.jugador.findUnique({ where: { userId: user.id } });
      if (existing) return ok(res, existing);

      const p = createMeSchema.safeParse(req.body);
      if (!p.success) throw new ValidationError(firstIssueMessage(p.error));

      const { photoAssetId, curp, ...profileData } = p.data;
      const curpFingerprint = fingerprintCurp(curp, env.CURP_HMAC_KEY);
      const jugador = await prisma.$transaction(async (tx) => {
        const media = await mediaService.prepareAttachment(tx, photoAssetId, user.id, 'PLAYER_PHOTO');
        if (!media?.url) throw new ValidationError('La foto del rostro es obligatoria');
        return tx.jugador.create({
          data: { ...profileData, userId: user.id, foto: media.url, fotoPublicId: media.publicId,
            curpRegistradaEn: new Date(), identityUpdatedAt: new Date(), identidad: { create: { curpFingerprint } } },
          include: jugadorInclude,
        });
      });
      signalBackgroundJob('media-deletion');
      created(res, jugador, 'Perfil de jugador creado');
    } catch (e: any) {
      if (e?.code === 'P2002') next(new ConflictError('Ya existe un perfil para esta cuenta o CURP. Recupera tu perfil o contacta a soporte'));
      else next(safeIdentityFailure(e));
    }
  },

  async updateMe(req: Request, res: Response, next: NextFunction) {
    try {
      const jugador = await prisma.jugador.findUnique({ where: { userId: req.user!.id } });
      if (!jugador) throw new ValidationError('No tienes un perfil de jugador');

      const p = updateMeSchema.safeParse(req.body);
      if (!p.success) throw new ValidationError(firstIssueMessage(p.error));

      const { photoAssetId, curp, ...profileData } = p.data;
      if (photoAssetId === null) throw new ValidationError('La foto del rostro es obligatoria; puedes reemplazarla pero no quitarla');
      const curpFingerprint = curp ? fingerprintCurp(curp, env.CURP_HMAC_KEY) : undefined;
      const updated = await prisma.$transaction(async (tx) => {
        await mediaService.lockAttachmentTarget(tx, 'jugador', jugador.id);
        const current = await tx.jugador.findUniqueOrThrow({ where: { id: jugador.id }, select: { foto: true, fotoPublicId: true, curpRegistradaEn: true } });
        if (curpFingerprint && current.curpRegistradaEn) {
          const identity = await tx.jugadorIdentidad.findUnique({ where: { jugadorId: jugador.id } });
          if (identity?.curpFingerprint !== curpFingerprint) throw new ValidationError('Para corregir tu CURP, contacta a soporte');
        }
        if (curpFingerprint && !current.curpRegistradaEn) {
          await tx.jugadorIdentidad.create({ data: { jugadorId: jugador.id, curpFingerprint } });
        }
        const media = await mediaService.prepareAttachment(tx, photoAssetId, req.user!.id, 'PLAYER_PHOTO', current.foto, current.fotoPublicId);
        if (curpFingerprint && !(media?.url ?? current.foto)) throw new ValidationError('Completa tu foto del rostro antes de registrar la CURP');
        return tx.jugador.update({
          where: { id: jugador.id },
          data: { ...profileData, ...(media && { foto: media.url, fotoPublicId: media.publicId }),
            ...(curpFingerprint && !current.curpRegistradaEn && { curpRegistradaEn: new Date() }),
            ...((curpFingerprint || profileData.nombre || media) && { identityUpdatedAt: new Date() }) },
          include: jugadorInclude,
        });
      });
      signalBackgroundJob('media-deletion');
      ok(res, updated, 'Perfil actualizado');
    } catch (e: any) {
      if (e?.code === 'P2002') next(new ConflictError('Esta CURP ya está registrada. Recupera tu perfil o contacta a soporte'));
      else next(safeIdentityFailure(e));
    }
  },
};
