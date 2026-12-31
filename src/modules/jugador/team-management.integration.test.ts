import { afterAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { prisma } from '../../config/database';
import { assertPlayerCanJoinTeam, managedTeamId } from './team-management';

const prefix = `it-team-player-${randomUUID()}`;

afterAll(async () => {
  await prisma.jugador.deleteMany({ where: { id: { startsWith: prefix } } });
  await prisma.equipo.deleteMany({ where: { id: { startsWith: prefix } } });
  await prisma.user.deleteMany({ where: { id: { startsWith: prefix } } });
});

describe('team-managed player PostgreSQL lifecycle', () => {
  it('keeps the originating team restriction after team deletion, and the same identity when linked to an account', async () => {
    const ownerId = `${prefix}-owner`, accountId = `${prefix}-account`;
    const originId = `${prefix}-origin`, targetId = `${prefix}-target`;
    await prisma.user.createMany({ data: [ownerId, accountId].map((id) => ({ id, name: 'Fixture user', email: `${id}@example.test` })) });
    await prisma.equipo.createMany({ data: [originId, targetId].map((id) => ({ id, userId: ownerId, nombre: id, nombreNormalizado: id })) });
    const original = await prisma.jugador.create({ data: {
      id: `${prefix}-player`, nombre: 'Fixture player', posicion: 'MEDIO', foto: 'fixture-photo',
      equipoRegistroId: originId, telefono: '+525512345679',
      equipos: { create: { equipoId: originId, dorsal: 10 } },
    } });

    await prisma.equipo.delete({ where: { id: originId } });
    const orphan = await prisma.jugador.findUniqueOrThrow({ where: { id: original.id }, include: { equipos: true } });
    expect(orphan.equipos).toEqual([]);
    expect(managedTeamId(orphan)).toBe(originId);
    expect(() => assertPlayerCanJoinTeam(orphan, targetId)).toThrow(/exclusivamente/);

    const linked = await prisma.jugador.update({ where: { id: original.id }, data: { userId: accountId } });
    expect(managedTeamId(linked)).toBeNull();
    expect(() => assertPlayerCanJoinTeam(linked, targetId)).not.toThrow();
    await prisma.equipoJugador.create({ data: { equipoId: targetId, jugadorId: linked.id, dorsal: 7 } });
    expect(linked.id).toBe(original.id);
    expect(linked.codigoPublico).toBe(original.codigoPublico);
    expect(linked.telefono).toEqual(original.telefono);
    expect(await prisma.jugador.count({ where: { id: { startsWith: prefix } } })).toBe(1);
  });
});
