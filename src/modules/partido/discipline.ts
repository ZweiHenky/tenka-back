import type { Prisma } from '../../generated/prisma/client'

export interface Suspension {
  jugadorId: string
  jugadorNombre: string
  equipoId: string
  equipoNombre: string
  dorsal: number | null
  partidoOrigenId: string
  fechaOrigen: string
  motivo: 'DOBLE_AMARILLA' | 'ROJA_DIRECTA'
}

export interface DisciplineMatch {
  id: string
  fecha: Date | null
  tipoPartido?: string
  equipoLocalId: string | null
  equipoVisitanteId: string | null
}

export function isExpelled(row: { amarillas?: number; rojaDirecta?: boolean }): boolean {
  return row.rojaDirecta === true || row.amarillas === 2
}

function precedes(a: { id: string; fecha: Date }, b: { id: string; fecha: Date }): boolean {
  return a.fecha.getTime() < b.fecha.getTime() || (a.fecha.getTime() === b.fecha.getTime() && a.id < b.id)
}

/** A completed official team match consumes one suspension, without requiring attendance.
 * Pending/suspended matches and friendlies never consume it. Derived from history so correcting
 * a result or a card cannot leave a stale suspension or duplicate a penalty.
 */
export async function findSuspensions(
  tx: Pick<Prisma.TransactionClient, 'participacionPartido' | 'partido'>,
  divisionId: string,
  target: DisciplineMatch,
): Promise<Suspension[]> {
  if (!target.fecha || target.tipoPartido === 'AMISTOSO') return []
  const teamIds = [target.equipoLocalId, target.equipoVisitanteId].filter((id): id is string => !!id)
  const sources = await tx.participacionPartido.findMany({
    where: {
      equipoIdSnapshot: { in: teamIds },
      OR: [{ amarillas: 2 }, { rojaDirecta: true }],
      partido: {
        id: { not: target.id }, estado: 'FINALIZADO',
        fecha: { lte: target.fecha },
        OR: [{ jornada: { divisionId } }, { rondaPlayoff: { divisionId } }],
      },
    },
    select: {
      jugadorIdSnapshot: true, jugadorNombre: true, equipoIdSnapshot: true, equipoNombre: true,
      dorsal: true, amarillas: true, rojaDirecta: true,
      partido: { select: { id: true, fecha: true } },
    },
  })
  const orderedTarget = { id: target.id, fecha: target.fecha }
  const expulsions = sources.filter((row) => isExpelled(row) && row.partido.fecha && precedes(
    { id: row.partido.id, fecha: row.partido.fecha }, orderedTarget,
  ))
  if (expulsions.length === 0) return []
  const earliest = new Date(Math.min(...expulsions.map((row) => row.partido.fecha!.getTime())))
  const completed = await tx.partido.findMany({
    where: {
      id: { not: target.id }, estado: 'FINALIZADO', tipoPartido: { not: 'AMISTOSO' },
      fecha: { gte: earliest, lte: target.fecha },
      AND: [
        { OR: [{ jornada: { divisionId } }, { rondaPlayoff: { divisionId } }] },
        { OR: [{ equipoLocalId: { in: teamIds } }, { equipoVisitanteId: { in: teamIds } }] },
      ],
    },
    select: { id: true, fecha: true, equipoLocalId: true, equipoVisitanteId: true },
  })
  return expulsions.filter((row) => !completed.some((match) => match.fecha
    && (match.equipoLocalId === row.equipoIdSnapshot || match.equipoVisitanteId === row.equipoIdSnapshot)
    && precedes({ id: row.partido.id, fecha: row.partido.fecha! }, { id: match.id, fecha: match.fecha })
    && precedes({ id: match.id, fecha: match.fecha }, orderedTarget)))
    .map((row) => ({
      jugadorId: row.jugadorIdSnapshot, jugadorNombre: row.jugadorNombre,
      equipoId: row.equipoIdSnapshot, equipoNombre: row.equipoNombre, dorsal: row.dorsal,
      partidoOrigenId: row.partido.id, fechaOrigen: row.partido.fecha!.toISOString(),
      motivo: row.rojaDirecta ? 'ROJA_DIRECTA' as const : 'DOBLE_AMARILLA' as const,
    }))
}
