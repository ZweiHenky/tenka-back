import { randomUUID } from 'node:crypto';
import type { Prisma, Partido } from '../../generated/prisma/client';

type Score = Pick<Partido, 'estado' | 'golesLocal' | 'golesVisitante' | 'penalesLocal' | 'penalesVisitante'>;
type Match = Score & Pick<Partido, 'id' | 'version' | 'jornadaId' | 'equipoLocalId' | 'equipoVisitanteId'>;

export function scoreText(match: Score) {
  const penalties = match.penalesLocal != null && match.penalesVisitante != null
    ? ` (penales ${match.penalesLocal}-${match.penalesVisitante})` : '';
  return `${match.golesLocal}-${match.golesVisitante}${penalties}`;
}

export function resultChange(before: Score, after: Score) {
  if (after.estado === 'FINALIZADO') {
    if (before.estado !== 'FINALIZADO') return 'registered';
    if (scoreText(before) !== scoreText(after)) return 'updated';
  } else if (before.estado === 'FINALIZADO' && (after.estado === 'PROGRAMADO' || after.estado === 'SUSPENDIDO')) {
    return 'removed';
  }
  return null;
}

export const resultTeamSelect = {
  id: true, nombre: true, userId: true,
  jugadores: { select: { jugador: { select: { userId: true } } } },
} satisfies Prisma.EquipoSelect;

type Team = Prisma.EquipoGetPayload<{ select: typeof resultTeamSelect }>;

export async function enqueueMatchResult(
  tx: Prisma.TransactionClient, divisionId: string, before: Score, match: Match, teams: Team[],
) {
  const change = resultChange(before, match);
  if (!change) return;
  const targets = new Set<string>();
  for (const team of teams) {
    if (team.id !== match.equipoLocalId && team.id !== match.equipoVisitanteId) continue;
    if (team.userId) targets.add(team.userId);
    for (const { jugador } of team.jugadores ?? []) {
      if (jugador.userId) targets.add(jugador.userId);
    }
  }
  if (!targets.size) return;
  await tx.notificationOutbox.create({
    data: {
      eventType: 'MATCH_RESULT', eventKey: `match-result:${match.id}:${match.version}`,
      divisionId, jornadaId: match.jornadaId, audience: 'REGISTERED',
      targetUserIds: [...targets], providerIdempotencyKey: randomUUID(),
      payload: {
        partidoId: match.id, change, estado: match.estado, score: scoreText(match),
        previous: change === 'registered' ? null : scoreText(before),
        localId: match.equipoLocalId, visitorId: match.equipoVisitanteId,
      },
    },
  });
}
