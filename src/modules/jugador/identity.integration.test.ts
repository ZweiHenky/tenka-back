import { afterAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { prisma } from '../../config/database';
import { fingerprintCurp } from './identity';

const prefix = `it-identity-${randomUUID()}`;

afterAll(async () => {
  await prisma.jugador.deleteMany({ where: { id: { startsWith: prefix } } });
  await prisma.$disconnect();
});

describe('player identity PostgreSQL constraints', () => {
  it('allows only one concurrent claim of a CURP and rolls back the losing profile', async () => {
    const curpFingerprint = fingerprintCurp('GODE561231HDFRRN00', prefix);
    const results = await Promise.allSettled([1, 2].map((index) => prisma.jugador.create({
      data: { id: `${prefix}-${index}`, nombre: 'Identity fixture', posicion: 'MEDIO', foto: 'fixture-photo', curpRegistradaEn: new Date(), identidad: { create: { curpFingerprint } } },
    })));
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((result) => result.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({ code: 'P2002' });
    const players = await prisma.jugador.findMany({ where: { id: { startsWith: prefix } } });
    expect(players).toHaveLength(1);
    expect(players[0].codigoPublico).toMatch(/^[A-F0-9]{32}$/);
    expect(players[0]).not.toHaveProperty('curpFingerprint');
    expect(players[0]).not.toHaveProperty('identidad');
  });
});
