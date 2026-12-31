import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ observe: vi.fn(), recalculate: vi.fn(), sync: vi.fn() }))
vi.mock('../billing/resourceAccessShadow', () => ({ observeResourceAccessShadowInTransaction: mocks.observe }))
vi.mock('../tabla-posicion/service', () => ({ tablaPosicionService: { recalcular: mocks.recalculate } }))
vi.mock('../ronda-playoff/service', () => ({ rondaPlayoffService: { syncAdvancement: mocks.sync } }))

import { writeResultInTransaction } from './resultWriter'

const context = {
  id: 'match-1',
  version: 3,
  estado: 'PROGRAMADO',
  golesLocal: 2,
  golesVisitante: 1,
  penalesLocal: null,
  penalesVisitante: null,
  tipoPartido: 'REGULAR',
  jornadaId: 'week-1',
  rondaPlayoffId: null,
  equipoLocalId: 'team-local',
  equipoVisitanteId: 'team-away',
  fecha: new Date('2026-08-02T18:00:00Z'),
  fechaFin: new Date('2026-08-02T19:00:00Z'),
  canchaId: null,
  jornada: { division: { id: 'division-1', registrarParticipaciones: false, registrarGoleo: true, usarPenalesEnEmpates: false, estadoLiga: { codigo: 'EN_CURSO' }, liga: { id: 'league-1', userId: 'owner-1', multiplesCanchas: false } } },
  rondaPlayoff: null,
}

function createTx() {
  return {
    partido: {
      findUnique: vi.fn().mockResolvedValueOnce(context).mockResolvedValue({ ...context, version: 4, estado: 'FINALIZADO' }),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    divisionJugador: {
      findMany: vi.fn().mockResolvedValue([{
        jugadorId: 'player-1',
        equipoId: 'team-local',
        dorsal: 9,
        jugador: { nombre: 'Ana', foto: 'photo-url', telefono: '+525512345678' },
        equipo: { nombre: 'Locales' },
      }]),
    },
    equipo: { findMany: vi.fn().mockResolvedValue([{ id: 'team-local', nombre: 'Locales' }, { id: 'team-away', nombre: 'Visita' }]) },
    rondaPlayoff: { findFirst: vi.fn().mockResolvedValue(null) },
    estadoLiga: { findFirst: vi.fn().mockResolvedValue({ id: 'estado-finalizada' }) },
    division: { update: vi.fn() },
    anotacionPartido: { findMany: vi.fn().mockResolvedValue([]), deleteMany: vi.fn(), createMany: vi.fn() },
    participacionPartido: { findMany: vi.fn().mockResolvedValue([]), deleteMany: vi.fn(), createMany: vi.fn() },
  }
}

function withParticipationEnabled(tx: any) {
  tx.partido.findUnique
    .mockReset()
    .mockResolvedValueOnce({
      ...context,
      jornada: { division: { id: 'division-1', registrarParticipaciones: true, registrarGoleo: true, usarPenalesEnEmpates: false, liga: { id: 'league-1', userId: 'owner-1', multiplesCanchas: false } } },
    })
    .mockResolvedValue({ ...context, version: 4, estado: 'FINALIZADO' })
  return tx
}

function withGoleoDisabled(tx: any) {
  tx.partido.findUnique
    .mockReset()
    .mockResolvedValueOnce({
      ...context,
      jornada: { division: { ...context.jornada.division, registrarGoleo: false } },
    })
    .mockResolvedValue({ ...context, version: 4, estado: 'FINALIZADO' })
  return tx
}

function withPenaltiesEnabled(tx: any) {
  tx.partido.findUnique
    .mockReset()
    .mockResolvedValueOnce({
      ...context,
      jornada: { division: { ...context.jornada.division, usarPenalesEnEmpates: true } },
    })
    .mockResolvedValue({ ...context, version: 4, estado: 'FINALIZADO' })
  return tx
}

describe('writeResultInTransaction', () => {
  it.each([
    { nombre: 'Ana', foto: 'photo-url', telefono: null },
    { nombre: 'Ana', foto: null, telefono: '+525512345678' },
  ])('rejects new attendance without complete identity %#', async (player) => {
    const tx = withParticipationEnabled(createTx())
    tx.divisionJugador.findMany.mockResolvedValue([{ jugadorId: 'player-1', equipoId: 'team-local', dorsal: 9, jugador: player, equipo: { nombre: 'Locales' } }] as never)
    await expect(writeResultInTransaction(tx as never, 'match-1', {
      expectedVersion: 3, estado: 'FINALIZADO', golesLocal: 0, golesVisitante: 0, allocations: [],
      participaciones: [{ ladoMarcador: 'LOCAL', jugadorId: 'player-1' }],
    })).rejects.toThrow('debe completar teléfono y foto')
    expect(tx.partido.updateMany).not.toHaveBeenCalled()
    expect(tx.participacionPartido.createMany).not.toHaveBeenCalled()
  })
  beforeEach(() => vi.clearAllMocks())

  it('guarda las tarjetas en la participación sin crear una asistencia adicional', async () => {
    const tx = withParticipationEnabled(createTx())
    await writeResultInTransaction(tx as any, 'match-1', {
      expectedVersion: 3, estado: 'FINALIZADO', golesLocal: 0, golesVisitante: 0, allocations: [],
      participaciones: [{ ladoMarcador: 'LOCAL', jugadorId: 'player-1' }],
      tarjetas: [{ ladoMarcador: 'LOCAL', jugadorId: 'player-1', amarillas: 2, rojaDirecta: false }],
    })
    expect(tx.participacionPartido.createMany).toHaveBeenCalledWith({ data: [expect.objectContaining({ jugadorIdSnapshot: 'player-1', amarillas: 2, rojaDirecta: false, suspensionAutorizada: false })] })
  })

  it('rechaza tarjetas para un jugador que no asistió', async () => {
    const tx = withParticipationEnabled(createTx())
    await expect(writeResultInTransaction(tx as any, 'match-1', {
      expectedVersion: 3, estado: 'FINALIZADO', golesLocal: 0, golesVisitante: 0, allocations: [], participaciones: [],
      tarjetas: [{ ladoMarcador: 'LOCAL', jugadorId: 'player-1', amarillas: 1, rojaDirecta: false }],
    })).rejects.toThrow('Todos los jugadores con tarjetas deben estar registrados como participantes')
    expect(tx.partido.updateMany).not.toHaveBeenCalled()
  })

  it('no permite capturar tarjetas con asistencias apagadas', async () => {
    await expect(writeResultInTransaction(createTx() as any, 'match-1', {
      expectedVersion: 3, estado: 'FINALIZADO', golesLocal: 0, golesVisitante: 0, allocations: [],
      tarjetas: [{ ladoMarcador: 'LOCAL', jugadorId: 'player-1', amarillas: 0, rojaDirecta: true }],
    })).rejects.toThrow('Activa el registro de participantes')
  })

  it('puede llevar asistencias sin habilitar tarjetas y rechaza tarjetas nuevas', async () => {
    const tx = createTx()
    tx.partido.findUnique.mockReset().mockResolvedValue({ ...context, jornada: { division: { ...context.jornada.division, registrarParticipaciones: true, registrarTarjetas: false } } })
    await expect(writeResultInTransaction(tx as any, 'match-1', {
      expectedVersion: 3, estado: 'FINALIZADO', golesLocal: 0, golesVisitante: 0, allocations: [],
      participaciones: [{ ladoMarcador: 'LOCAL', jugadorId: 'player-1' }],
      tarjetas: [{ ladoMarcador: 'LOCAL', jugadorId: 'player-1', amarillas: 1, rojaDirecta: false }],
    })).rejects.toThrow('Activa el registro de tarjetas')
    expect(tx.partido.updateMany).not.toHaveBeenCalled()
  })

  it('con tarjetas apagadas conserva la roja al corregir las asistencias', async () => {
    const tx = createTx()
    tx.partido.findUnique.mockReset().mockResolvedValue({ ...context, jornada: { division: { ...context.jornada.division, registrarParticipaciones: true, registrarTarjetas: false } } })
    const historical = { jugadorId: 'player-1', jugadorIdSnapshot: 'player-1', equipoId: 'team-local', equipoIdSnapshot: 'team-local', ladoMarcador: 'LOCAL', jugadorNombre: 'Ana', equipoNombre: 'Locales', dorsal: 9, amarillas: 0, rojaDirecta: true }
    tx.participacionPartido.findMany.mockResolvedValueOnce([historical]).mockResolvedValueOnce([historical]).mockResolvedValueOnce([])
    await writeResultInTransaction(tx as any, 'match-1', {
      expectedVersion: 3, estado: 'FINALIZADO', golesLocal: 0, golesVisitante: 0, allocations: [],
      participaciones: [{ ladoMarcador: 'LOCAL', jugadorId: 'player-1' }], tarjetas: [],
    })
    expect(tx.participacionPartido.createMany).toHaveBeenCalledWith({ data: [expect.objectContaining({ rojaDirecta: true })] })
  })

  it('con tarjetas apagadas impide borrar una expulsión quitando su asistencia', async () => {
    const tx = createTx()
    tx.partido.findUnique.mockReset().mockResolvedValue({ ...context, jornada: { division: { ...context.jornada.division, registrarParticipaciones: true, registrarTarjetas: false } } })
    tx.participacionPartido.findMany.mockResolvedValue([{ jugadorIdSnapshot: 'player-1', ladoMarcador: 'LOCAL' }])
    await expect(writeResultInTransaction(tx as any, 'match-1', {
      expectedVersion: 3, estado: 'FINALIZADO', golesLocal: 0, golesVisitante: 0, allocations: [], participaciones: [],
    })).rejects.toThrow('tarjetas históricas')
    expect(tx.partido.updateMany).not.toHaveBeenCalled()
  })

  it('rechaza una excepción sin la identidad del dueño', async () => {
    await expect(writeResultInTransaction(createTx() as any, 'match-1', {
      expectedVersion: 3, estado: 'FINALIZADO', golesLocal: 0, golesVisitante: 0, allocations: [], permitirSuspendidos: true,
    })).rejects.toThrow('Solo el dueño de la liga')
  })

  it.each([false, true])('valida suspensión y registra autorización del dueño: %s', async (authorize) => {
    const tx = withParticipationEnabled(createTx())
    tx.participacionPartido.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([{
      jugadorIdSnapshot: 'player-1', jugadorNombre: 'Ana', equipoIdSnapshot: 'team-local', equipoNombre: 'Locales', dorsal: 9,
      amarillas: 0, rojaDirecta: true, partido: { id: 'anterior', fecha: new Date('2026-07-26T18:00:00Z') },
    }])
    ;(tx.partido as any).findMany = vi.fn().mockResolvedValue([])
    const operation = writeResultInTransaction(tx as any, 'match-1', {
      expectedVersion: 3, estado: 'FINALIZADO', golesLocal: 0, golesVisitante: 0, allocations: [],
      participaciones: [{ ladoMarcador: 'LOCAL', jugadorId: 'player-1' }], tarjetas: [], permitirSuspendidos: authorize,
    }, authorize ? { id: 'owner-1', email: 'owner@test.com', rol: 'LIGA' } : undefined)
    if (authorize) {
      await operation
      expect(tx.participacionPartido.createMany).toHaveBeenCalledWith({ data: [expect.objectContaining({ suspensionAutorizada: true })] })
    } else {
      await expect(operation).rejects.toThrow('Jugador suspendido: Ana')
      expect(tx.partido.updateMany).not.toHaveBeenCalled()
    }
  })

  it('encola una vez para ambos planteles, incluso sin asistencia y con roles repetidos', async () => {
    const create = vi.fn()
    const tx = { ...createTx(), notificationOutbox: { create } }
    tx.equipo.findMany.mockResolvedValue([
      { id: 'team-local', userId: 'a', jugadores: [{ jugador: { userId: 'a' } }, { jugador: { userId: 'b' } }] },
      { id: 'team-away', userId: 'c', jugadores: [{ jugador: { userId: null } }, { jugador: { userId: 'd' } }] },
    ])
    await writeResultInTransaction(tx as never, 'match-1', {
      expectedVersion: 3, estado: 'FINALIZADO', golesLocal: 2, golesVisitante: 1, allocations: [],
    })
    expect(create).toHaveBeenCalledOnce()
    expect(create).toHaveBeenCalledWith({ data: expect.objectContaining({
      eventType: 'MATCH_RESULT', eventKey: 'match-result:match-1:4', targetUserIds: ['a', 'b', 'c', 'd'],
      payload: expect.objectContaining({ change: 'registered', score: '2-1' }),
    }) })
  })

  it('keeps the resource gate inside the result writer', async () => {
    const tx = createTx()

    await writeResultInTransaction(tx as any, 'match-1', {
      expectedVersion: 3, estado: 'FINALIZADO', golesLocal: 2, golesVisitante: 1, allocations: [],
    }, { id: 'owner-1', email: 'owner@test.com', rol: 'LIGA' })

    expect(mocks.observe).toHaveBeenCalledWith(tx, expect.objectContaining({
      operation: 'partido.result.update', capability: 'WRITE_RESULT', divisionId: 'division-1',
    }))
    expect(mocks.observe.mock.invocationCallOrder[0])
      .toBeLessThan(tx.partido.updateMany.mock.invocationCallOrder[0])
  })

  it('aplica la regla de empates configurada en la división', async () => {
    const withPenalties = withPenaltiesEnabled(createTx())
    await expect(writeResultInTransaction(withPenalties as any, 'match-1', {
      expectedVersion: 3, estado: 'FINALIZADO', golesLocal: 1, golesVisitante: 1, allocations: [],
    })).rejects.toThrow('debe definir un ganador por penales')

    const withoutPenalties = createTx()
    withoutPenalties.partido.findUnique
      .mockReset()
      .mockResolvedValueOnce({
        ...context,
        jornada: { division: { ...context.jornada.division, usarPenalesEnEmpates: false } },
      })
      .mockResolvedValue({ ...context, version: 4, estado: 'FINALIZADO' })
    await expect(writeResultInTransaction(withoutPenalties as any, 'match-1', {
      expectedVersion: 3, estado: 'FINALIZADO', golesLocal: 1, golesVisitante: 1, allocations: [],
    })).resolves.toBeTruthy()

    const forbiddenPenalties = createTx()
    forbiddenPenalties.partido.findUnique
      .mockReset()
      .mockResolvedValueOnce({
        ...context,
        jornada: { division: { ...context.jornada.division, usarPenalesEnEmpates: false } },
      })
    await expect(writeResultInTransaction(forbiddenPenalties as any, 'match-1', {
      expectedVersion: 3, estado: 'FINALIZADO', golesLocal: 1, golesVisitante: 1,
      penalesLocal: 5, penalesVisitante: 4, allocations: [],
    })).rejects.toThrow('no usa penales')
  })

  it('rechaza penales parciales, empatados o con un marcador no empatado', async () => {
    await expect(writeResultInTransaction(withPenaltiesEnabled(createTx()) as any, 'match-1', {
      expectedVersion: 3, estado: 'FINALIZADO', golesLocal: 1, golesVisitante: 1,
      penalesLocal: 4, allocations: [],
    })).rejects.toThrow('debe definir un ganador por penales')

    await expect(writeResultInTransaction(withPenaltiesEnabled(createTx()) as any, 'match-1', {
      expectedVersion: 3, estado: 'FINALIZADO', golesLocal: 1, golesVisitante: 1,
      penalesLocal: 4, penalesVisitante: 4, allocations: [],
    })).rejects.toThrow('debe definir un ganador por penales')

    await expect(writeResultInTransaction(createTx() as any, 'match-1', {
      expectedVersion: 3, estado: 'FINALIZADO', golesLocal: 2, golesVisitante: 1,
      penalesLocal: 4, penalesVisitante: 3, allocations: [],
    })).rejects.toThrow('marcador está empatado')
  })

  it('stores named snapshots and exactly one unattributed remainder', async () => {
    const tx = withParticipationEnabled(createTx())
    await writeResultInTransaction(tx as any, 'match-1', {
      expectedVersion: 3,
      estado: 'FINALIZADO',
      golesLocal: 3,
      golesVisitante: 1,
      allocations: [{ ladoMarcador: 'LOCAL', jugadorId: 'player-1', cantidad: 2 }],
      participaciones: [{ ladoMarcador: 'LOCAL', jugadorId: 'player-1' }],
    })

    expect(tx.partido.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'match-1', version: 3 } }))
    expect(tx.anotacionPartido.createMany).toHaveBeenCalledWith({ data: expect.arrayContaining([
      expect.objectContaining({ jugadorId: 'player-1', equipoId: 'team-local', jugadorNombre: 'Ana', equipoNombre: 'Locales', dorsal: 9, cantidad: 2 }),
      expect.objectContaining({ jugadorId: null, ladoMarcador: 'LOCAL', cantidad: 1 }),
      expect.objectContaining({ jugadorId: null, ladoMarcador: 'VISITANTE', cantidad: 1 }),
    ]) })
    expect(mocks.recalculate).toHaveBeenCalledWith('division-1', tx)
  })

  it('rejects over-allocation, duplicate players, invalid membership, and stale versions', async () => {
    const over = withParticipationEnabled(createTx())
    await expect(writeResultInTransaction(over as any, 'match-1', {
      expectedVersion: 3, estado: 'FINALIZADO', golesLocal: 1, golesVisitante: 0,
      allocations: [{ ladoMarcador: 'LOCAL', jugadorId: null, cantidad: 2 }],
    })).rejects.toThrow('superar el marcador')

    const duplicate = withParticipationEnabled(createTx())
    await expect(writeResultInTransaction(duplicate as any, 'match-1', {
      expectedVersion: 3, estado: 'FINALIZADO', golesLocal: 2, golesVisitante: 0,
      allocations: [
        { ladoMarcador: 'LOCAL', jugadorId: 'player-1', cantidad: 1 },
        { ladoMarcador: 'LOCAL', jugadorId: 'player-1', cantidad: 1 },
      ],
    })).rejects.toThrow('repetir un jugador')

    const invalid = withParticipationEnabled(createTx())
    invalid.divisionJugador.findMany.mockResolvedValue([])
    await expect(writeResultInTransaction(invalid as any, 'match-1', {
      expectedVersion: 3, estado: 'FINALIZADO', golesLocal: 1, golesVisitante: 0,
      allocations: [{ ladoMarcador: 'LOCAL', jugadorId: 'player-1', cantidad: 1 }],
      participaciones: [{ ladoMarcador: 'LOCAL', jugadorId: 'player-1' }],
    })).rejects.toThrow('no pertenece')

    const stale = createTx()
    await expect(writeResultInTransaction(stale as any, 'match-1', {
      expectedVersion: 2, estado: 'FINALIZADO', golesLocal: 0, golesVisitante: 0, allocations: [],
    })).rejects.toMatchObject({ statusCode: 409 })
  })

  it('clears allocations and participations on PROGRAMADO and retains them on SUSPENDIDO', async () => {
    const reopened = createTx()
    await writeResultInTransaction(reopened as any, 'match-1', {
      expectedVersion: 3, estado: 'PROGRAMADO', golesLocal: 9, golesVisitante: 9, allocations: [],
    })
    expect(reopened.partido.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ golesLocal: 0, golesVisitante: 0 }) }))
    expect(reopened.anotacionPartido.deleteMany).toHaveBeenCalledOnce()
    expect(reopened.participacionPartido.deleteMany).toHaveBeenCalledOnce()

    const suspended = createTx()
    await writeResultInTransaction(suspended as any, 'match-1', {
      expectedVersion: 3, estado: 'SUSPENDIDO', golesLocal: 2, golesVisitante: 1, allocations: [],
    })
    expect(suspended.anotacionPartido.deleteMany).not.toHaveBeenCalled()
    expect(suspended.anotacionPartido.createMany).not.toHaveBeenCalled()
    expect(suspended.participacionPartido.deleteMany).not.toHaveBeenCalled()
    expect(suspended.participacionPartido.createMany).not.toHaveBeenCalled()
    expect(suspended.partido.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ golesLocal: 2, golesVisitante: 1 }),
    }))
  })

  it('requires participaciones when the division enables them and the result is final', async () => {
    await expect(writeResultInTransaction(withParticipationEnabled(createTx()) as any, 'match-1', {
      expectedVersion: 3, estado: 'FINALIZADO', golesLocal: 0, golesVisitante: 0, allocations: [],
    })).rejects.toThrow('Debes registrar los jugadores que participaron')
  })

  it('rejects a final result where a named scorer is not registered as a participant', async () => {
    await expect(writeResultInTransaction(withParticipationEnabled(createTx()) as any, 'match-1', {
      expectedVersion: 3, estado: 'FINALIZADO', golesLocal: 1, golesVisitante: 0,
      allocations: [{ ladoMarcador: 'LOCAL', jugadorId: 'player-1', cantidad: 1 }],
      participaciones: [],
    })).rejects.toThrow('Todos los goleadores deben estar registrados como participantes')
  })

  it('rejects a player participating for both teams of the same match', async () => {
    const tx = withParticipationEnabled(createTx())
    tx.divisionJugador.findMany.mockResolvedValue([
      { jugadorId: 'player-1', equipoId: 'team-local', dorsal: 9, jugador: { nombre: 'Ana', foto: 'photo-url', telefono: '+525512345678' }, equipo: { nombre: 'Locales' } },
      { jugadorId: 'player-1', equipoId: 'team-away', dorsal: 10, jugador: { nombre: 'Ana', foto: 'photo-url', telefono: '+525512345678' }, equipo: { nombre: 'Visita' } },
    ])
    await expect(writeResultInTransaction(tx as any, 'match-1', {
      expectedVersion: 3, estado: 'FINALIZADO', golesLocal: 0, golesVisitante: 0, allocations: [],
      participaciones: [
        { ladoMarcador: 'LOCAL', jugadorId: 'player-1' },
        { ladoMarcador: 'VISITANTE', jugadorId: 'player-1' },
      ],
    })).rejects.toThrow('Un jugador no puede participar por ambos equipos')
  })

  it('rejects a participant not in the division roster', async () => {
    const tx = withParticipationEnabled(createTx())
    tx.divisionJugador.findMany.mockResolvedValue([])
    await expect(writeResultInTransaction(tx as any, 'match-1', {
      expectedVersion: 3, estado: 'FINALIZADO', golesLocal: 0, golesVisitante: 0, allocations: [],
      participaciones: [{ ladoMarcador: 'LOCAL', jugadorId: 'player-1' }],
    })).rejects.toThrow('El jugador no pertenece al equipo y división')
  })

  it('writes participation snapshots with player, team and dorsal when enabled', async () => {
    const tx = withParticipationEnabled(createTx())
    await writeResultInTransaction(tx as any, 'match-1', {
      expectedVersion: 3, estado: 'FINALIZADO', golesLocal: 1, golesVisitante: 0,
      allocations: [{ ladoMarcador: 'LOCAL', jugadorId: 'player-1', cantidad: 1 }],
      participaciones: [{ ladoMarcador: 'LOCAL', jugadorId: 'player-1' }],
    })

    expect(tx.participacionPartido.createMany).toHaveBeenCalledWith({ data: [expect.objectContaining({
      jugadorId: 'player-1', equipoId: 'team-local', jugadorIdSnapshot: 'player-1', equipoIdSnapshot: 'team-local',
      ladoMarcador: 'LOCAL', jugadorNombre: 'Ana', equipoNombre: 'Locales', dorsal: 9,
    })] })
  })

  it('keeps a historical participant after roster removal', async () => {
    const tx = withParticipationEnabled(createTx())
    tx.divisionJugador.findMany.mockResolvedValue([])
    tx.participacionPartido.findMany.mockResolvedValue([{
      jugadorId: 'player-1', equipoId: 'team-local', ladoMarcador: 'LOCAL',
      jugadorNombre: 'Ana histórica', equipoNombre: 'Locales', dorsal: 9,
    }])

    await writeResultInTransaction(tx as any, 'match-1', {
      expectedVersion: 3, estado: 'FINALIZADO', golesLocal: 0, golesVisitante: 0, allocations: [],
      participaciones: [{ ladoMarcador: 'LOCAL', jugadorId: 'player-1' }],
    })

    expect(tx.participacionPartido.createMany).toHaveBeenCalledWith({ data: [expect.objectContaining({
      jugadorId: 'player-1', equipoId: 'team-local', jugadorNombre: 'Ana histórica', dorsal: 9,
    })] })
  })

  it('seeds a participant from a historical scorer snapshot when the player left the roster', async () => {
    const tx = withParticipationEnabled(createTx())
    tx.divisionJugador.findMany.mockResolvedValue([])
    tx.participacionPartido.findMany.mockResolvedValue([])
    tx.anotacionPartido.findMany.mockResolvedValue([{
      jugadorId: 'player-1', equipoId: 'team-local', ladoMarcador: 'LOCAL',
      jugadorNombre: 'Ana histórica', equipoNombre: 'Locales', dorsal: 9,
    }])

    await writeResultInTransaction(tx as any, 'match-1', {
      expectedVersion: 3, estado: 'FINALIZADO', golesLocal: 1, golesVisitante: 0,
      allocations: [{ ladoMarcador: 'LOCAL', jugadorId: 'player-1', cantidad: 1 }],
      participaciones: [{ ladoMarcador: 'LOCAL', jugadorId: 'player-1' }],
    })

    expect(tx.participacionPartido.createMany).toHaveBeenCalledWith({ data: [expect.objectContaining({
      jugadorId: 'player-1', equipoId: 'team-local', jugadorIdSnapshot: 'player-1', equipoIdSnapshot: 'team-local',
      ladoMarcador: 'LOCAL', jugadorNombre: 'Ana histórica', equipoNombre: 'Locales', dorsal: 9,
    })] })
  })

  it('keeps a historical scorer after roster removal and distinguishes memberships by team', async () => {
    const historical = withParticipationEnabled(createTx())
    historical.divisionJugador.findMany.mockResolvedValue([])
    historical.anotacionPartido.findMany.mockResolvedValue([{
      jugadorId: 'player-1', equipoId: 'team-local', ladoMarcador: 'LOCAL',
      jugadorNombre: 'Ana histórica', equipoNombre: 'Locales', dorsal: 9,
    }])

    await writeResultInTransaction(historical as any, 'match-1', {
      expectedVersion: 3, estado: 'FINALIZADO', golesLocal: 1, golesVisitante: 0,
      allocations: [{ ladoMarcador: 'LOCAL', jugadorId: 'player-1', cantidad: 1 }],
      participaciones: [{ ladoMarcador: 'LOCAL', jugadorId: 'player-1' }],
    })

    expect(historical.anotacionPartido.createMany).toHaveBeenCalledWith({ data: [expect.objectContaining({
      jugadorId: 'player-1', equipoId: 'team-local', jugadorNombre: 'Ana histórica', dorsal: 9,
    })] })
  })

  it('preserves historical scorer and participation snapshots when the player is back in the roster', async () => {
    const tx = withParticipationEnabled(createTx())
    tx.divisionJugador.findMany.mockResolvedValue([{
      jugadorId: 'player-1', equipoId: 'team-local', dorsal: 18,
      jugador: { nombre: 'Ana actual' }, equipo: { nombre: 'Locales actuales' },
    }])
    tx.anotacionPartido.findMany.mockResolvedValue([{
      jugadorId: 'player-1', equipoId: 'team-local', jugadorIdSnapshot: 'snapshot-player', equipoIdSnapshot: 'snapshot-team', ladoMarcador: 'LOCAL',
      jugadorNombre: 'Ana histórica', equipoNombre: 'Locales históricos', dorsal: 9,
    }])
    tx.participacionPartido.findMany.mockResolvedValue([{
      jugadorId: 'player-1', equipoId: 'team-local', jugadorIdSnapshot: 'snapshot-player', equipoIdSnapshot: 'snapshot-team', ladoMarcador: 'LOCAL',
      jugadorNombre: 'Ana histórica', equipoNombre: 'Locales históricos', dorsal: 9,
    }])

    await writeResultInTransaction(tx as any, 'match-1', {
      expectedVersion: 3, estado: 'FINALIZADO', golesLocal: 1, golesVisitante: 0,
      allocations: [{ ladoMarcador: 'LOCAL', jugadorId: 'player-1', cantidad: 1 }],
      participaciones: [{ ladoMarcador: 'LOCAL', jugadorId: 'player-1' }],
    })

    const historicalSnapshot = {
      jugadorId: 'player-1', equipoId: 'team-local',
      jugadorIdSnapshot: 'snapshot-player', equipoIdSnapshot: 'snapshot-team',
      jugadorNombre: 'Ana histórica', equipoNombre: 'Locales históricos', dorsal: 9,
    }
    expect(tx.anotacionPartido.createMany).toHaveBeenCalledWith({ data: [expect.objectContaining(historicalSnapshot)] })
    expect(tx.participacionPartido.createMany).toHaveBeenCalledWith({ data: [expect.objectContaining(historicalSnapshot)] })
  })

  it('fills legacy null scorer snapshot ids while preserving historical metadata', async () => {
    const tx = withParticipationEnabled(createTx())
    tx.divisionJugador.findMany.mockResolvedValue([{
      jugadorId: 'player-1', equipoId: 'team-local', dorsal: 18,
      jugador: { nombre: 'Ana actual' }, equipo: { nombre: 'Locales actuales' },
    }])
    tx.anotacionPartido.findMany.mockResolvedValue([{
      jugadorId: 'player-1', equipoId: 'team-local', jugadorIdSnapshot: null, equipoIdSnapshot: null, ladoMarcador: 'LOCAL',
      jugadorNombre: 'Ana histórica', equipoNombre: 'Locales históricos', dorsal: 9,
    }])

    await writeResultInTransaction(tx as any, 'match-1', {
      expectedVersion: 3, estado: 'FINALIZADO', golesLocal: 1, golesVisitante: 0,
      allocations: [{ ladoMarcador: 'LOCAL', jugadorId: 'player-1', cantidad: 1 }],
      participaciones: [{ ladoMarcador: 'LOCAL', jugadorId: 'player-1' }],
    })

    expect(tx.anotacionPartido.createMany).toHaveBeenCalledWith({ data: [expect.objectContaining({
      jugadorIdSnapshot: 'player-1', equipoIdSnapshot: 'team-local',
      jugadorNombre: 'Ana histórica', equipoNombre: 'Locales históricos', dorsal: 9,
    })] })
  })

  it('ignores participaciones and keeps history when the division has the feature disabled', async () => {
    const tx = createTx()
    await writeResultInTransaction(tx as any, 'match-1', {
      expectedVersion: 3, estado: 'FINALIZADO', golesLocal: 1, golesVisitante: 0,
      allocations: [{ ladoMarcador: 'LOCAL', jugadorId: 'player-1', cantidad: 1 }],
      participaciones: [],
    })

    expect(tx.participacionPartido.deleteMany).not.toHaveBeenCalled()
    expect(tx.participacionPartido.createMany).not.toHaveBeenCalled()
  })

  it('ignores a non-empty participation list when the division has the feature disabled', async () => {
    const tx = createTx()
    await writeResultInTransaction(tx as any, 'match-1', {
      expectedVersion: 3, estado: 'FINALIZADO', golesLocal: 1, golesVisitante: 0,
      allocations: [{ ladoMarcador: 'LOCAL', jugadorId: 'player-1', cantidad: 1 }],
      participaciones: [{ ladoMarcador: 'LOCAL', jugadorId: 'player-2' }],
    })

    expect(tx.participacionPartido.deleteMany).not.toHaveBeenCalled()
    expect(tx.participacionPartido.createMany).not.toHaveBeenCalled()
  })

  it('rejects participaciones when suspending a match', async () => {
    const tx = withParticipationEnabled(createTx())
    tx.divisionJugador.findMany.mockResolvedValue([])
    await expect(writeResultInTransaction(tx as any, 'match-1', {
      expectedVersion: 3, estado: 'SUSPENDIDO', golesLocal: 2, golesVisitante: 1, allocations: [],
      participaciones: [{ ladoMarcador: 'LOCAL', jugadorId: 'player-1' }],
    })).rejects.toThrow('Las notas y los participantes solo pueden guardarse al finalizar el partido')
  })

  it('sin asistencias ignora goleadores nuevos aunque exista historial', async () => {
    const tx = createTx()
    tx.participacionPartido.findMany.mockResolvedValue([
      { jugadorId: 'player-1', jugadorIdSnapshot: null, ladoMarcador: 'LOCAL' },
    ])
    await expect(writeResultInTransaction(tx as any, 'match-1', {
      expectedVersion: 3, estado: 'FINALIZADO', golesLocal: 1, golesVisitante: 0,
      allocations: [{ ladoMarcador: 'LOCAL', jugadorId: 'player-other', cantidad: 1 }],
    })).resolves.toBeDefined()
    expect(tx.divisionJugador.findMany).not.toHaveBeenCalled()
    expect(tx.anotacionPartido.createMany).toHaveBeenCalledWith({ data: [expect.objectContaining({ jugadorId: null, cantidad: 1 })] })
  })

  it('sin asistencias conserva goleadores históricos sin reescribirlos', async () => {
    const tx = createTx()
    tx.participacionPartido.findMany.mockResolvedValue([
      { jugadorId: 'player-1', jugadorIdSnapshot: null, ladoMarcador: 'LOCAL' },
    ])
    tx.divisionJugador.findMany.mockResolvedValue([])
    tx.anotacionPartido.findMany.mockResolvedValue([{
      jugadorId: 'player-1', equipoId: 'team-local', ladoMarcador: 'LOCAL',
      jugadorNombre: 'Ana histórica', equipoNombre: 'Locales', dorsal: 9,
      cantidad: 1,
    }])

    await writeResultInTransaction(tx as any, 'match-1', {
      expectedVersion: 3, estado: 'FINALIZADO', golesLocal: 1, golesVisitante: 0,
      allocations: [{ ladoMarcador: 'LOCAL', jugadorId: 'player-1', cantidad: 1 }],
    })

    expect(tx.anotacionPartido.deleteMany).toHaveBeenCalledWith({ where: { partidoId: 'match-1', jugadorIdSnapshot: null } })
    expect(tx.anotacionPartido.createMany).not.toHaveBeenCalled()
  })

  it('accepts an empty participation list as incomparecencia when enabled', async () => {
    const tx = withParticipationEnabled(createTx())
    await writeResultInTransaction(tx as any, 'match-1', {
      expectedVersion: 3, estado: 'FINALIZADO', golesLocal: 0, golesVisitante: 0, allocations: [],
      participaciones: [],
    })

    expect(tx.participacionPartido.deleteMany).toHaveBeenCalledOnce()
    expect(tx.participacionPartido.createMany).not.toHaveBeenCalled()
  })

  it('recreates a deleted participant using snapshots and null foreign keys', async () => {
    const tx = withParticipationEnabled(createTx())
    tx.divisionJugador.findMany.mockResolvedValue([])
    tx.participacionPartido.findMany.mockResolvedValue([{
      jugadorId: null, equipoId: null, jugadorIdSnapshot: 'player-deleted', equipoIdSnapshot: 'team-local', ladoMarcador: 'LOCAL',
      jugadorNombre: 'Ana histórica', equipoNombre: 'Locales', dorsal: 9,
    }])

    await writeResultInTransaction(tx as any, 'match-1', {
      expectedVersion: 3, estado: 'FINALIZADO', golesLocal: 0, golesVisitante: 0, allocations: [],
      participaciones: [{ ladoMarcador: 'LOCAL', jugadorId: 'player-deleted' }],
    })

    expect(tx.participacionPartido.createMany).toHaveBeenCalledWith({ data: [expect.objectContaining({
      jugadorId: null, equipoId: null, jugadorIdSnapshot: 'player-deleted', equipoIdSnapshot: 'team-local',
      jugadorNombre: 'Ana histórica', equipoNombre: 'Locales', dorsal: 9,
    })] })
  })

  it('recreates a deleted scorer using snapshots and null foreign keys', async () => {
    const tx = withParticipationEnabled(createTx())
    tx.divisionJugador.findMany.mockResolvedValue([])
    tx.anotacionPartido.findMany.mockResolvedValue([{
      jugadorId: null, equipoId: null, jugadorIdSnapshot: 'player-deleted', equipoIdSnapshot: 'team-local', ladoMarcador: 'LOCAL',
      jugadorNombre: 'Ana histórica', equipoNombre: 'Locales', dorsal: 9,
    }])

    await writeResultInTransaction(tx as any, 'match-1', {
      expectedVersion: 3, estado: 'FINALIZADO', golesLocal: 1, golesVisitante: 0,
      allocations: [{ ladoMarcador: 'LOCAL', jugadorId: 'player-deleted', cantidad: 1 }],
      participaciones: [{ ladoMarcador: 'LOCAL', jugadorId: 'player-deleted' }],
    })

    expect(tx.anotacionPartido.createMany).toHaveBeenCalledWith({ data: [expect.objectContaining({
      jugadorId: null, equipoId: null, jugadorIdSnapshot: 'player-deleted', equipoIdSnapshot: 'team-local',
      jugadorNombre: 'Ana histórica', equipoNombre: 'Locales', dorsal: 9,
    })] })
  })

  it('writes notas when the result is finalized', async () => {
    const tx = createTx()
    await writeResultInTransaction(tx as any, 'match-1', {
      expectedVersion: 3, estado: 'FINALIZADO', golesLocal: 0, golesVisitante: 0, allocations: [], notas: 'Incidencias del partido',
    })

    expect(tx.partido.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ notas: 'Incidencias del partido' }),
    }))
  })

  it('clears notas when explicitly set to null', async () => {
    const tx = createTx()
    await writeResultInTransaction(tx as any, 'match-1', {
      expectedVersion: 3, estado: 'FINALIZADO', golesLocal: 0, golesVisitante: 0, allocations: [], notas: null,
    })

    expect(tx.partido.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ notas: null }),
    }))
  })

  it('preserves notas when the client omits the field', async () => {
    const tx = createTx()
    await writeResultInTransaction(tx as any, 'match-1', {
      expectedVersion: 3, estado: 'FINALIZADO', golesLocal: 0, golesVisitante: 0, allocations: [],
    })

    expect(tx.partido.updateMany.mock.calls[0][0].data).not.toHaveProperty('notas')
  })

  it('rejects notas on PROGRAMADO and SUSPENDIDO transitions', async () => {
    const reopened = createTx()
    await expect(writeResultInTransaction(reopened as any, 'match-1', {
      expectedVersion: 3, estado: 'PROGRAMADO', golesLocal: 0, golesVisitante: 0, allocations: [], notas: 'Debe conservarse',
    })).rejects.toThrow('Las notas y los participantes solo pueden guardarse al finalizar el partido')

    const suspended = createTx()
    await expect(writeResultInTransaction(suspended as any, 'match-1', {
      expectedVersion: 3, estado: 'SUSPENDIDO', golesLocal: 2, golesVisitante: 1, allocations: [], notas: 'Debe conservarse',
    })).rejects.toThrow('Las notas y los participantes solo pueden guardarse al finalizar el partido')
  })
})

// El interruptor de la división: apagado, el servidor deja de aceptar atribuciones nuevas pero no
// puede perder las guardadas — el editor está deshabilitado y nadie podría recapturarlas.
describe('tabla de goleo desactivada', () => {
  beforeEach(() => vi.clearAllMocks())

  it('conserva las anotaciones con jugador y solo rehace los goles sin dueño', async () => {
    const tx = withGoleoDisabled(createTx())
    tx.anotacionPartido.findMany.mockResolvedValue([{ ladoMarcador: 'LOCAL', cantidad: 2 }])

    await writeResultInTransaction(tx as any, 'match-1', {
      expectedVersion: 3, estado: 'FINALIZADO', golesLocal: 3, golesVisitante: 1, allocations: [],
    })

    // Solo se borran las filas sin jugador: las atribuidas sobreviven.
    expect(tx.anotacionPartido.deleteMany).toHaveBeenCalledWith({ where: { partidoId: 'match-1', jugadorIdSnapshot: null } })
    expect(tx.anotacionPartido.deleteMany).not.toHaveBeenCalledWith({ where: { partidoId: 'match-1' } })
    // 3 - 2 atribuidos = 1 sin dueño del lado local, y el gol del visitante.
    expect(tx.anotacionPartido.createMany).toHaveBeenCalledWith({ data: [
      expect.objectContaining({ ladoMarcador: 'LOCAL', jugadorId: null, cantidad: 1 }),
      expect.objectContaining({ ladoMarcador: 'VISITANTE', jugadorId: null, cantidad: 1 }),
    ] })
  })

  it('ignora las atribuciones que mande el cliente en vez de guardarlas', async () => {
    const tx = withGoleoDisabled(createTx())
    tx.anotacionPartido.findMany.mockResolvedValue([])

    await writeResultInTransaction(tx as any, 'match-1', {
      expectedVersion: 3, estado: 'FINALIZADO', golesLocal: 2, golesVisitante: 0,
      allocations: [{ ladoMarcador: 'LOCAL', jugadorId: 'player-1', cantidad: 2 }],
    })

    const filas = tx.anotacionPartido.createMany.mock.calls[0][0].data
    expect(filas.every((fila: any) => fila.jugadorId === null)).toBe(true)
    expect(filas).toEqual([expect.objectContaining({ ladoMarcador: 'LOCAL', cantidad: 2 })])
  })

  // Con el goleo apagado no hay lista de goleadores en pantalla, así que exigir que el goleador
  // esté en la alineación dejaría un error imposible de resolver.
  it('no valida las atribuciones que ignora', async () => {
    const tx = withGoleoDisabled(createTx())
    tx.anotacionPartido.findMany.mockResolvedValue([])

    await expect(writeResultInTransaction(tx as any, 'match-1', {
      expectedVersion: 3, estado: 'FINALIZADO', golesLocal: 1, golesVisitante: 0,
      allocations: [{ ladoMarcador: 'LOCAL', jugadorId: 'ajeno', cantidad: 5 }],
    })).resolves.toBeDefined()
  })

  it('con el goleo encendido reescribe todo, como siempre', async () => {
    const tx = withParticipationEnabled(createTx())
    await writeResultInTransaction(tx as any, 'match-1', {
      expectedVersion: 3, estado: 'FINALIZADO', golesLocal: 2, golesVisitante: 0,
      allocations: [{ ladoMarcador: 'LOCAL', jugadorId: 'player-1', cantidad: 2 }],
      participaciones: [{ ladoMarcador: 'LOCAL', jugadorId: 'player-1' }],
    })

    expect(tx.anotacionPartido.deleteMany).toHaveBeenCalledWith({ where: { partidoId: 'match-1' } })
    expect(tx.anotacionPartido.createMany).toHaveBeenCalledWith({ data: [
      expect.objectContaining({ jugadorId: 'player-1', cantidad: 2 }),
    ] })
  })
})

describe('divisiones de solo lectura', () => {
  beforeEach(() => vi.clearAllMocks())

  function withEstado(tx: any, codigo: string) {
    tx.partido.findUnique
      .mockReset()
      .mockResolvedValueOnce({
        ...context,
        jornada: { division: { ...context.jornada.division, estadoLiga: { codigo } } },
      })
      .mockResolvedValue({ ...context, version: 4, estado: 'FINALIZADO' })
    return tx
  }

  // Un solo punto cubre la app y el enlace del árbitro: los dos escriben por aquí.
  it.each(['FINALIZADA', 'CANCELADA'])('rechaza guardar un resultado en %s', async (codigo) => {
    const tx = withEstado(createTx(), codigo)

    await expect(writeResultInTransaction(tx as any, 'match-1', {
      expectedVersion: 3, estado: 'FINALIZADO', golesLocal: 1, golesVisitante: 0, allocations: [],
    })).rejects.toMatchObject({ statusCode: 422 })
    expect(tx.partido.updateMany).not.toHaveBeenCalled()
  })

  it('deja guardar en En Curso', async () => {
    const tx = withEstado(createTx(), 'EN_CURSO')

    await expect(writeResultInTransaction(tx as any, 'match-1', {
      expectedVersion: 3, estado: 'FINALIZADO', golesLocal: 1, golesVisitante: 0, allocations: [],
    })).resolves.toBeDefined()
  })
})

// Cerrar la final cierra la temporada. Va en el servidor porque la final también puede cerrarla un
// árbitro desde su enlace por token, y los dos caminos escriben por aquí.
describe('cierre automático de la división', () => {
  beforeEach(() => vi.clearAllMocks())

  /** Un partido de cuadro, con la división en el estado indicado. */
  function playoffTx(codigo = 'EN_CURSO', cuadroTerminado = true) {
    const tx = createTx()
    const contexto = {
      ...context,
      jornadaId: null,
      rondaPlayoffId: 'ronda-final',
      jornada: null,
      rondaPlayoff: { division: { ...context.jornada.division, estadoLiga: { codigo } } },
    }
    tx.partido.findUnique
      .mockReset()
      .mockResolvedValueOnce(contexto)
      .mockResolvedValue({ ...contexto, version: 4, estado: 'FINALIZADO' })
    tx.rondaPlayoff.findFirst.mockResolvedValue(
      cuadroTerminado
        ? { partidos: [{ estado: 'FINALIZADO' }] }
        : { partidos: [{ estado: 'FINALIZADO' }, { estado: 'PROGRAMADO' }] },
    )
    return tx
  }

  const finalizar = { expectedVersion: 3, estado: 'FINALIZADO' as const, golesLocal: 2, golesVisitante: 1, allocations: [] }

  it('finaliza la división al cerrar el último partido del cuadro', async () => {
    const tx = playoffTx()

    await writeResultInTransaction(tx as any, 'match-1', finalizar)

    expect(tx.division.update).toHaveBeenCalledWith({
      where: { id: 'division-1' },
      data: { estadoLigaId: 'estado-finalizada' },
    })
  })

  // El falso positivo obvio: una ronda intermedia no cierra nada.
  it('no la finaliza si el cuadro todavía tiene partidos pendientes', async () => {
    const tx = playoffTx('EN_CURSO', false)

    await writeResultInTransaction(tx as any, 'match-1', finalizar)

    expect(tx.division.update).not.toHaveBeenCalled()
  })

  it('un partido de jornada regular nunca finaliza nada', async () => {
    const tx = createTx()
    tx.rondaPlayoff.findFirst.mockResolvedValue({ partidos: [{ estado: 'FINALIZADO' }] })

    await writeResultInTransaction(tx as any, 'match-1', finalizar)

    expect(tx.division.update).not.toHaveBeenCalled()
    expect(tx.rondaPlayoff.findFirst).not.toHaveBeenCalled()
  })

  // FINALIZADA es pública: auto-finalizar un borrador lo publicaría de golpe.
  it('no finaliza —ni publica— una división en borrador', async () => {
    const tx = playoffTx('BORRADOR')

    await writeResultInTransaction(tx as any, 'match-1', finalizar)

    expect(tx.division.update).not.toHaveBeenCalled()
  })

  // No hay guarda contra "ya finalizada" porque no se llega: el gate de solo lectura rechaza la
  // escritura antes. Para corregir la final hay que reabrir la división primero.
  it('una división ya finalizada rechaza la escritura antes de llegar al cierre', async () => {
    const tx = playoffTx('FINALIZADA')

    await expect(writeResultInTransaction(tx as any, 'match-1', finalizar)).rejects.toMatchObject({ statusCode: 422 })
    expect(tx.division.update).not.toHaveBeenCalled()
  })

  // Un hueco del catálogo no puede tumbar la captura de un resultado.
  it('guarda el resultado igual si falta la fila FINALIZADA del catálogo', async () => {
    const tx = playoffTx()
    tx.estadoLiga.findFirst.mockResolvedValue(null)

    await expect(writeResultInTransaction(tx as any, 'match-1', finalizar)).resolves.toBeDefined()
    expect(tx.partido.updateMany).toHaveBeenCalled()
    expect(tx.division.update).not.toHaveBeenCalled()
  })

  it('no finaliza al reabrir o suspender un partido del cuadro', async () => {
    const tx = playoffTx()

    await writeResultInTransaction(tx as any, 'match-1', { expectedVersion: 3, estado: 'SUSPENDIDO', golesLocal: 0, golesVisitante: 0, allocations: [] })

    expect(tx.division.update).not.toHaveBeenCalled()
  })
})
