import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';

const mocks = vi.hoisted(() => ({
  user: { findUnique: vi.fn() },
  jugador: { findUnique: vi.fn(), findUniqueOrThrow: vi.fn(), create: vi.fn(), update: vi.fn() },
  jugadorIdentidad: { create: vi.fn(), findUnique: vi.fn(), upsert: vi.fn() },
  jugadorIdentityAudit: { create: vi.fn() },
  lock: vi.fn(), photo: vi.fn(),
}));
vi.mock('../../config/env', () => ({ env: { CURP_HMAC_KEY: 'test-curp-key-with-at-least-32-characters' } }));
vi.mock('../../config/database', () => ({ prisma: { ...mocks, $transaction: (work: any) => work(mocks) } }));
vi.mock('../media/service', () => ({ mediaService: { lockAttachmentTarget: mocks.lock, prepareAttachment: mocks.photo } }));
vi.mock('../../workers/jobSignals', () => ({ signalBackgroundJob: vi.fn() }));
vi.mock('./service', () => ({ jugadorService: {} }));

import { jugadorController } from './controller';
import { fingerprintCurp } from './identity';

const curp = 'GODE561231HDFRRN00';
const actor = { id: 'user-1', email: 'player@example.test', rol: 'CAPITAN' };
const existing = { id: 'player-1', nombre: 'Jugador', userId: actor.id, foto: 'photo-url', curpRegistradaEn: new Date() };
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

  it('creates a profile and private fingerprint atomically without a phone', async () => {
    const res = response();
    const next = vi.fn();
    await jugadorController.createMe(request({ nombre: 'Jugador', curp, posicion: 'MEDIO', photoAssetId: 'asset-1' }), res, next);
    expect(next).not.toHaveBeenCalled();
    const args = mocks.jugador.create.mock.calls[0][0];
    expect(args.data).toMatchObject({ userId: actor.id, foto: 'photo-url', identidad: { create: { curpFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) } } });
    expect(JSON.stringify(args)).not.toContain(curp);
    expect(JSON.stringify(vi.mocked(res.json).mock.calls)).not.toMatch(/curpFingerprint|GODE561231/);
  });

  it('does not auto-link a duplicate CURP to the caller', async () => {
    mocks.jugador.create.mockRejectedValue({ code: 'P2002' });
    const next = vi.fn();
    await jugadorController.createMe(request({ nombre: 'Jugador', curp, posicion: 'MEDIO', photoAssetId: 'asset-1' }), response(), next);
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 409 }));
    expect(mocks.jugador.update).not.toHaveBeenCalled();
  });

  it('rejects a null photo and never creates an incomplete new profile', async () => {
    mocks.photo.mockResolvedValue({ url: null, publicId: null });
    const next = vi.fn();
    await jugadorController.createMe(request({ nombre: 'Jugador', curp, posicion: 'MEDIO', photoAssetId: null }), response(), next);
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 422 }));
    expect(mocks.jugador.create).not.toHaveBeenCalled();
  });

  it('does not forward Prisma arguments with a private fingerprint to logs or Sentry', async () => {
    mocks.jugador.create.mockRejectedValue(new Error('Prisma mutation arguments: private-fingerprint-value'));
    const next = vi.fn();
    await jugadorController.createMe(request({ nombre: 'Jugador', curp, posicion: 'MEDIO', photoAssetId: 'asset-1' }), response(), next);
    const error = next.mock.calls[0][0] as Error;
    expect(error.message).toBe('No se pudo guardar la identidad deportiva');
    expect(error.stack).not.toContain('private-fingerprint-value');
    expect(error).not.toHaveProperty('cause');
  });

  it('does not allow a user to change a registered CURP', async () => {
    mocks.jugador.findUnique.mockResolvedValue(existing);
    mocks.jugadorIdentidad.findUnique.mockResolvedValue({ curpFingerprint: 'another-fingerprint' });
    const next = vi.fn();
    await jugadorController.updateMe(request({ curp }), response(), next);
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ message: 'Para corregir tu CURP, contacta a soporte' }));
    expect(mocks.jugador.update).not.toHaveBeenCalled();
    expect(mocks.jugadorIdentidad.create).not.toHaveBeenCalled();
  });

  it('allows a retry of the same CURP without changing the private identity', async () => {
    mocks.jugador.findUnique.mockResolvedValue(existing);
    mocks.jugadorIdentidad.findUnique.mockResolvedValue({ curpFingerprint: fingerprintCurp(curp, 'test-curp-key-with-at-least-32-characters') });
    const next = vi.fn();
    await jugadorController.updateMe(request({ curp }), response(), next);
    expect(next).not.toHaveBeenCalled();
    expect(mocks.jugadorIdentidad.create).not.toHaveBeenCalled();
  });

  it('completes a legacy profile without replacing its sporting id', async () => {
    mocks.jugador.findUnique.mockResolvedValue({ ...existing, curpRegistradaEn: null });
    mocks.jugador.findUniqueOrThrow.mockResolvedValue({ ...existing, curpRegistradaEn: null });
    const next = vi.fn();
    await jugadorController.updateMe(request({ curp }), response(), next);
    expect(next).not.toHaveBeenCalled();
    expect(mocks.jugadorIdentidad.create).toHaveBeenCalledWith({ data: { jugadorId: existing.id, curpFingerprint: expect.any(String) } });
    expect(mocks.jugador.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: existing.id }, data: expect.objectContaining({ curpRegistradaEn: expect.any(Date) }) }));
  });

  it('restricts recovery to support, with an audit inside the transaction', async () => {
    const denied = vi.fn();
    await jugadorController.resolveIdentity(request({ curp, action: 'ACCOUNT_RECOVERY', userId: 'new-user' }), response(), denied);
    expect(denied).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403 }));
    expect(mocks.jugadorIdentidad.upsert).not.toHaveBeenCalled();

    mocks.jugador.findUnique.mockResolvedValue(existing);
    const next = vi.fn();
    await jugadorController.resolveIdentity(request({ curp, action: 'ACCOUNT_RECOVERY', userId: 'new-user' }, { ...actor, rol: 'ADMINISTRADOR' }), response(), next);
    expect(next).not.toHaveBeenCalled();
    expect(mocks.jugador.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ userId: 'new-user' }) }));
    expect(mocks.jugadorIdentityAudit.create).toHaveBeenCalledWith({ data: { jugadorIdSnapshot: existing.id, actorIdSnapshot: actor.id, action: 'ACCOUNT_RECOVERY' } });
  });
});
