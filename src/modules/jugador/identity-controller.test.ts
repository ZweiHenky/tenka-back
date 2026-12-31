import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';

const mocks = vi.hoisted(() => ({
  user: { findUnique: vi.fn() },
  jugador: { findUnique: vi.fn(), findUniqueOrThrow: vi.fn(), create: vi.fn(), update: vi.fn() },
  jugadorIdentityAudit: { create: vi.fn() },
  lock: vi.fn(), photo: vi.fn(),
}));
vi.mock('../../config/database', () => ({ prisma: { ...mocks, $transaction: (work: any) => work(mocks) } }));
vi.mock('../media/service', () => ({ mediaService: { lockAttachmentTarget: mocks.lock, prepareAttachment: mocks.photo } }));
vi.mock('../../workers/jobSignals', () => ({ signalBackgroundJob: vi.fn() }));
vi.mock('./service', () => ({ jugadorService: {} }));

import { jugadorController } from './controller';

const telefono = '+525512345678';
const actor = { id: 'user-1', email: 'player@example.test', rol: 'CAPITAN' };
const existing = { id: 'player-1', nombre: 'Jugador', userId: actor.id, foto: 'photo-url', telefono: '+525512345678' };
const request = (body: unknown, user = actor) => ({ body, user, params: { id: 'player-1' } }) as unknown as Request;
const response = () => ({ status: vi.fn().mockReturnThis(), json: vi.fn() }) as unknown as Response;

describe('player identity ownership', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.user.findUnique.mockResolvedValue({ id: actor.id }); // No phone at all.
    mocks.jugador.findUnique.mockResolvedValue(null);
    mocks.photo.mockResolvedValue({ url: 'photo-url', publicId: 'private-photo' });
    mocks.jugador.create.mockResolvedValue(existing);
    mocks.jugador.update.mockResolvedValue(existing);
    mocks.jugador.findUniqueOrThrow.mockResolvedValue(existing);
  });

  it('stores a normalized phone only on the player and keeps it private', async () => {
    const res = response();
    const next = vi.fn();
    await jugadorController.createMe(request({ nombre: 'Jugador', telefono, posicion: 'MEDIO', photoAssetId: 'asset-1' }), res, next);
    expect(next).not.toHaveBeenCalled();
    const args = mocks.jugador.create.mock.calls[0][0];
    expect(args.data).toMatchObject({ userId: actor.id, foto: 'photo-url', telefono: '+525512345678' });
    expect(mocks.user.findUnique).toHaveBeenCalledWith({ where: { id: actor.id }, select: { id: true } });
    expect(vi.mocked(res.json).mock.calls[0][0].data).toMatchObject({ telefonoRegistrado: true, telefono: null });
    expect(JSON.stringify(vi.mocked(res.json).mock.calls)).not.toMatch(/5512345678/);
  });

  it('does not auto-link a duplicate phone number to the caller', async () => {
    mocks.jugador.create.mockRejectedValue({ code: 'P2002' });
    const next = vi.fn();
    await jugadorController.createMe(request({ nombre: 'Jugador', telefono, posicion: 'MEDIO', photoAssetId: 'asset-1' }), response(), next);
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 409 }));
    expect(mocks.jugador.update).not.toHaveBeenCalled();
  });

  it('rejects a null photo and never creates an incomplete new profile', async () => {
    mocks.photo.mockResolvedValue({ url: null, publicId: null });
    const next = vi.fn();
    await jugadorController.createMe(request({ nombre: 'Jugador', telefono, posicion: 'MEDIO', photoAssetId: null }), response(), next);
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 422 }));
    expect(mocks.jugador.create).not.toHaveBeenCalled();
  });

  it('does not forward Prisma arguments with a private phone to logs or Sentry', async () => {
    mocks.jugador.create.mockRejectedValue(new Error('Prisma mutation arguments: private-fingerprint-value'));
    const next = vi.fn();
    await jugadorController.createMe(request({ nombre: 'Jugador', telefono, posicion: 'MEDIO', photoAssetId: 'asset-1' }), response(), next);
    const error = next.mock.calls[0][0] as Error;
    expect(error.message).toBe('No se pudo guardar la identidad deportiva');
    expect(error.stack).not.toContain('private-fingerprint-value');
    expect(error).not.toHaveProperty('cause');
  });

  it('does not allow a user to change a registered phone number', async () => {
    mocks.jugador.findUnique.mockResolvedValue(existing);
    const next = vi.fn();
    await jugadorController.updateMe(request({ telefono: "5512345679" }), response(), next);
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ message: 'Para corregir tu teléfono, contacta a soporte' }));
    expect(mocks.jugador.update).not.toHaveBeenCalled();
  });

  it('allows a retry of the same phone number without changing the private identity', async () => {
    mocks.jugador.findUnique.mockResolvedValue(existing);
    const next = vi.fn();
    await jugadorController.updateMe(request({ telefono }), response(), next);
    expect(next).not.toHaveBeenCalled();
  });

  it.each([null, 'incompleto', telefono])('lee el perfil vinculado aunque falte un teléfono válido %#', async (value) => {
    mocks.jugador.findUnique.mockResolvedValue({ ...existing, telefono: value });
    const res = response(), next = vi.fn();
    await jugadorController.getMe(request({}), res, next);
    expect(next).not.toHaveBeenCalled();
    expect(mocks.jugador.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { userId: actor.id } }));
    expect(vi.mocked(res.json).mock.calls[0][0].data).toMatchObject({ id: existing.id, telefono: null, telefonoRegistrado: value === telefono });
  });

  it('completes a legacy profile without replacing its sporting id', async () => {
    mocks.jugador.findUnique.mockResolvedValue({ ...existing, telefono: null });
    mocks.jugador.findUniqueOrThrow.mockResolvedValue({ ...existing, telefono: null });
    const next = vi.fn();
    await jugadorController.updateMe(request({ telefono }), response(), next);
    expect(next).not.toHaveBeenCalled();
    expect(mocks.jugador.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: existing.id }, data: expect.objectContaining({ telefono }) }));
  });

  it('restricts recovery to support, with an audit inside the transaction', async () => {
    const denied = vi.fn();
    await jugadorController.resolveIdentity(request({ telefono, action: 'ACCOUNT_RECOVERY', userId: 'new-user' }), response(), denied);
    expect(denied).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403 }));

    mocks.jugador.findUnique.mockResolvedValue(existing);
    const next = vi.fn();
    await jugadorController.resolveIdentity(request({ telefono, action: 'ACCOUNT_RECOVERY', userId: 'new-user' }, { ...actor, rol: 'ADMINISTRADOR' }), response(), next);
    expect(next).not.toHaveBeenCalled();
    expect(mocks.jugador.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ userId: 'new-user' }) }));
    expect(mocks.jugadorIdentityAudit.create).toHaveBeenCalledWith({ data: { jugadorIdSnapshot: existing.id, actorIdSnapshot: actor.id, action: 'ACCOUNT_RECOVERY' } });
  });
});
