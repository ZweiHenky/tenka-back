import { afterAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { prisma } from '../../config/database';

const prefix = `it-identity-${randomUUID()}`;

afterAll(async () => {
  await prisma.jugador.deleteMany({ where: { id: { startsWith: prefix } } });
  await prisma.$disconnect();
});

describe('player identity PostgreSQL constraints', () => {
  it('allows only one concurrent claim of a phone number and rolls back the losing profile', async () => {
    const results = await Promise.allSettled([1, 2].map((index) => prisma.jugador.create({
      data: { id: `${prefix}-${index}`, nombre: 'Identity fixture', posicion: 'MEDIO', foto: 'fixture-photo', telefono: '+525512345678' },
    })));
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((result) => result.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({ code: 'P2002' });
    const players = await prisma.jugador.findMany({ where: { id: { startsWith: prefix } } });
    expect(players).toHaveLength(1);
    expect(players[0].telefono).toBe('+525512345678');
    expect(players[0].codigoPublico).toMatch(/^[A-F0-9]{32}$/);
  });
});
