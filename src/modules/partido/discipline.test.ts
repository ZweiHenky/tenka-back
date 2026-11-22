import { describe, expect, it, vi } from 'vitest'
import { findSuspensions } from './discipline'
import { resultSchema, tarjetaSchema } from './validator'
import { refereeResultSchema } from '../referee-access/validator'

const date = (day: number) => new Date(Date.UTC(2026, 10, day, 14))
const target = { id: 'match-2', fecha: date(29), tipoPartido: 'REGULAR', equipoLocalId: 'team-1', equipoVisitanteId: 'team-2' }
const expulsion = {
  jugadorIdSnapshot: 'player-1', jugadorNombre: 'Ana', equipoIdSnapshot: 'team-1', equipoNombre: 'Equipo',
  dorsal: 9, amarillas: 2, rojaDirecta: false, partido: { id: 'match-1', fecha: date(22) },
}

function client(sources = [expulsion], completed: unknown[] = []) {
  return {
    participacionPartido: { findMany: vi.fn().mockResolvedValue(sources) },
    partido: { findMany: vi.fn().mockResolvedValue(completed) },
  }
}

describe('suspensión de un partido por expulsión', () => {
  it('la doble amarilla produce una sola suspensión con el snapshot del jugador', async () => {
    const tx = client()
    const rows = await findSuspensions(tx as any, 'division-1', target)
    expect(rows).toEqual([expect.objectContaining({ jugadorId: 'player-1', motivo: 'DOBLE_AMARILLA', dorsal: 9, partidoOrigenId: 'match-1' })])
    expect(tx.participacionPartido.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ partido: expect.objectContaining({ estado: 'FINALIZADO', OR: [{ jornada: { divisionId: 'division-1' } }, { rondaPlayoff: { divisionId: 'division-1' } }] }) }),
    }))
  })

  it('distingue la roja directa', async () => {
    const tx = client([{ ...expulsion, amarillas: 1, rojaDirecta: true }])
    expect(await findSuspensions(tx as any, 'division-1', target)).toMatchObject([{ motivo: 'ROJA_DIRECTA' }])
  })

  it('un partido oficial finalizado de su equipo consume la sanción sin consultar asistencias', async () => {
    const tx = client([expulsion], [{ id: 'intermedio', fecha: date(25), equipoLocalId: 'team-3', equipoVisitanteId: 'team-1' }])
    expect(await findSuspensions(tx as any, 'division-1', target)).toEqual([])
    expect(tx.partido.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ estado: 'FINALIZADO', tipoPartido: { not: 'AMISTOSO' } }) }))
  })

  it('un partido de otro equipo no consume la sanción', async () => {
    const tx = client([expulsion], [{ id: 'intermedio', fecha: date(25), equipoLocalId: 'team-3', equipoVisitanteId: 'team-4' }])
    expect(await findSuspensions(tx as any, 'division-1', target)).toHaveLength(1)
  })

  it('editar el mismo partido no lo cuenta como cumplimiento ni como origen de su sanción', async () => {
    const tx = client([{ ...expulsion, partido: { id: target.id, fecha: target.fecha } }])
    expect(await findSuspensions(tx as any, 'division-1', target)).toEqual([])
  })

  it('no aplica la suspensión a amistosos', async () => {
    const tx = client()
    expect(await findSuspensions(tx as any, 'division-1', { ...target, tipoPartido: 'AMISTOSO' })).toEqual([])
    expect(tx.participacionPartido.findMany).not.toHaveBeenCalled()
  })

  it('al quitar la expulsión deja de haber suspensión', async () => {
    const tx = client([])
    expect(await findSuspensions(tx as any, 'division-1', target)).toEqual([])
    expect(tx.partido.findMany).not.toHaveBeenCalled()
  })

  it('una expulsión posterior no sanciona un partido anterior', async () => {
    const tx = client([{ ...expulsion, partido: { id: 'posterior', fecha: date(30) } }])
    expect(await findSuspensions(tx as any, 'division-1', target)).toEqual([])
  })
})

describe('contrato de tarjetas y excepción', () => {
  const card = { ladoMarcador: 'LOCAL', jugadorId: 'p1', amarillas: 2, rojaDirecta: false }
  it('no permite doble expulsión ni cantidades inválidas', () => {
    expect(tarjetaSchema.safeParse(card).success).toBe(true)
    expect(tarjetaSchema.safeParse({ ...card, rojaDirecta: true }).success).toBe(false)
    for (const amarillas of [-1, 3, 1.5]) expect(tarjetaSchema.safeParse({ ...card, amarillas }).success).toBe(false)
  })
  it('el árbitro no puede enviar la excepción del dueño', () => {
    const payload = { expectedVersion: 0, estado: 'FINALIZADO', golesLocal: 0, golesVisitante: 0, allocations: [], tarjetas: [card], permitirSuspendidos: true }
    expect(resultSchema.safeParse(payload).success).toBe(true)
    expect(refereeResultSchema.safeParse(payload).success).toBe(false)
    const { permitirSuspendidos: _override, ...referee } = payload
    expect(refereeResultSchema.safeParse(referee).success).toBe(true)
  })
})
