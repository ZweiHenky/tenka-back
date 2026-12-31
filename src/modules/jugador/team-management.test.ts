import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';

const mocks = vi.hoisted(() => ({
  equipo: { findUnique: vi.fn() },
  jugador: { create: vi.fn(), findUnique: vi.fn(), findUniqueOrThrow: vi.fn(), findFirst: vi.fn(), update: vi.fn() },
  equipoJugador: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn() },
  divisionJugador: { updateMany: vi.fn() },
  lock: vi.fn(), photo: vi.fn(),
}));
vi.mock('../../config/database', () => ({ prisma: { ...mocks, $transaction: (work: any) => work(mocks) } }));
vi.mock('../media/service', () => ({ mediaService: { lockAttachmentTarget: mocks.lock, prepareAttachment: mocks.photo } }));
vi.mock('../../workers/jobSignals', () => ({ signalBackgroundJob: vi.fn() }));
vi.mock('./service', () => ({ jugadorService: {} }));
import { jugadorController } from './controller';

const player = { id: 'player-1', nombre: 'Jugador de prueba', posicion: 'MEDIO', foto: 'photo-url', userId: null, equipoRegistroId: 'team-1', equipos: [{ equipoId: 'team-1', dorsal: 10 }] };
const request = (body: object, role = 'CAPITAN') => ({ body, user: { id: 'captain', rol: role }, params: { id: 'player-1', equipoId: 'team-1' } }) as unknown as Request;
const response = () => ({ status: vi.fn().mockReturnThis(), json: vi.fn() }) as unknown as Response;

describe('team-managed player permissions', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.equipo.findUnique.mockResolvedValue({ userId: 'captain' });
    mocks.jugador.create.mockResolvedValue(player);
    mocks.jugador.findUnique.mockResolvedValue(player);
    mocks.jugador.findFirst.mockResolvedValue(player);
    mocks.jugador.findUniqueOrThrow.mockResolvedValue(player);
    mocks.jugador.update.mockResolvedValue(player);
    mocks.equipoJugador.findUnique.mockResolvedValue({ jugadorId: player.id, dorsal: 10 });
    mocks.photo.mockResolvedValue(null);
  });

  it('creates an unlinked player with private identity and immutable originating team', async () => {
    mocks.jugador.create.mockResolvedValue({ ...player, telefono: '+525512345678' });
    mocks.photo.mockResolvedValue({ url: 'photo-url', publicId: 'private-photo' });
    const res = response(), next = vi.fn();
    await jugadorController.create(request({ nombre: player.nombre, posicion: 'MEDIO', telefono: '5512345678', photoAssetId: 'asset', equipoId: 'team-1', dorsal: 10 }), res, next);
    expect(next).not.toHaveBeenCalled();
    expect(mocks.jugador.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ equipoRegistroId: 'team-1', telefono: '+525512345678', equipos: { create: { equipoId: 'team-1', dorsal: 10 } } }) }));
    const data = vi.mocked(res.json).mock.calls[0][0].data;
    expect(data.equipoGestorId).toBe('team-1');
    expect(data.telefonoRegistrado).toBe(true);
    expect(JSON.stringify(data)).not.toMatch(/5512345678|equipoRegistroId|userId/);
  });

  it('rejects creation without a photo', async () => {
    const next = vi.fn();
    await jugadorController.create(request({ nombre: player.nombre, posicion: 'MEDIO', telefono: '5512345678', equipoId: 'team-1', dorsal: 10 }), response(), next);
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 422 }));
    expect(mocks.jugador.create).not.toHaveBeenCalled();
  });

  it('rejects creation by an outsider', async () => {
    mocks.equipo.findUnique.mockResolvedValue({ userId: 'another-captain' });
    const next = vi.fn();
    await jugadorController.create(request({ nombre: player.nombre, posicion: 'MEDIO', telefono: '5512345678', equipoId: 'team-1', dorsal: 10 }), response(), next);
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 404 }));
    expect(mocks.jugador.create).not.toHaveBeenCalled();
  });

  it('lets the captain complete a missing phone but protects registered numbers', async () => {
    const next = vi.fn();
    await jugadorController.update(request({ equipoId: 'team-1', telefono: '55 1234-5678' }), response(), next);
    expect(next).not.toHaveBeenCalled();
    expect(mocks.jugador.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ telefono: '+525512345678' }),
    }));
    mocks.jugador.findUniqueOrThrow.mockResolvedValue({ ...player, telefono: '+525512345678' });
    await jugadorController.update(request({ equipoId: 'team-1', telefono: '5512345679' }), response(), next);
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 422 }));
    expect(mocks.jugador.update).toHaveBeenCalledTimes(1);
  });

  it.each([
    [['equipoId', 'dorsal'], /dorsal/],
    [['telefono'], /teléfono/],
  ])('reports identity and dorsal conflicts independently (%#)', async (target, message) => {
    mocks.photo.mockResolvedValue({ url: 'photo-url', publicId: 'private-photo' });
    mocks.jugador.create.mockRejectedValue({ code: 'P2002', meta: { target } });
    const next = vi.fn();
    await jugadorController.create(request({ nombre: player.nombre, posicion: 'MEDIO', telefono: '5512345678', photoAssetId: 'asset', equipoId: 'team-1', dorsal: 10 }), response(), next);
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 409, message: expect.stringMatching(message as RegExp) }));
  });

  it('lets the responsible captain edit data and photo without changing identity or owner', async () => {
    const next = vi.fn();
    await jugadorController.update(request({ equipoId: 'team-1', nombre: 'Nombre corregido', posicion: 'DEFENSA', edad: 25 }), response(), next);
    expect(next).not.toHaveBeenCalled();
    expect(mocks.jugador.update).toHaveBeenCalledWith(expect.objectContaining({ data: { nombre: 'Nombre corregido', posicion: 'DEFENSA', edad: 25, identityUpdatedAt: expect.any(Date) } }));
  });

  it.each([
    { ...player, userId: 'linked-account' },
    { ...player, equipoRegistroId: 'another-team' },
  ])('rejects captain edits after linking or from a different team (%#)', async (current) => {
    mocks.jugador.findUniqueOrThrow.mockResolvedValue(current);
    const next = vi.fn();
    await jugadorController.update(request({ equipoId: 'team-1', nombre: 'Nombre corregido' }), response(), next);
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403 }));
    expect(mocks.jugador.update).not.toHaveBeenCalled();
    expect(mocks.photo).not.toHaveBeenCalled();
  });

  it.each(['CAPITAN', 'ADMINISTRADOR'])('rejects direct assignment to another team, even after membership removal (%s)', async (role) => {
    mocks.jugador.findUnique.mockResolvedValue({ ...player, equipos: [] });
    const next = vi.fn();
    await jugadorController.assignToTeam(request({ equipoId: 'team-2', jugadorId: player.id, dorsal: 10 }, role), response(), next);
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403 }));
    expect(mocks.equipoJugador.create).not.toHaveBeenCalled();
    expect(mocks.lock.mock.invocationCallOrder[0]).toBeLessThan(mocks.jugador.findUnique.mock.invocationCallOrder[0]);
  });

  it('rejects lookup of an exclusive player from another team', async () => {
    mocks.jugador.findFirst.mockResolvedValue({ ...player, equipoRegistroId: 'team-2' });
    const next = vi.fn();
    await jugadorController.lookupByCode(request({ codigo: '0123456789ABCDEF0123456789ABCDEF' }), response(), next);
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403 }));
  });

  it('allows joining another team once support has linked the same profile to an account', async () => {
    mocks.jugador.findUnique.mockResolvedValue({ ...player, userId: 'linked-account' });
    mocks.equipoJugador.findUnique.mockResolvedValue(null);
    mocks.equipoJugador.create.mockResolvedValue({ equipoId: 'team-2', jugadorId: player.id, dorsal: 10 });
    const next = vi.fn();
    await jugadorController.assignToTeam(request({ equipoId: 'team-2', jugadorId: player.id, dorsal: 10 }), response(), next);
    expect(next).not.toHaveBeenCalled();
    expect(mocks.equipoJugador.create).toHaveBeenCalledWith({ data: { equipoId: 'team-2', jugadorId: player.id, dorsal: 10 } });
    expect(mocks.jugador.create).not.toHaveBeenCalled();
  });
});
