import { describe, expect, it } from 'vitest'
import { matchRegistration } from './matchRegistration'

describe('dependencias del registro de partidos', () => {
  it('ignora preferencias dependientes sin asistencias y permite reactivarlas sin perderlas', () => {
    const preferences = { registrarParticipaciones: false, registrarGoleo: true, registrarTarjetas: true }
    expect(matchRegistration(preferences)).toEqual({ asistencias: false, goleadores: false, tarjetas: false })
    expect(matchRegistration({ ...preferences, registrarParticipaciones: true })).toEqual({ asistencias: true, goleadores: true, tarjetas: true })
  })
  it('goleadores y tarjetas se pueden apagar independientemente', () => {
    expect(matchRegistration({ registrarParticipaciones: true, registrarGoleo: false, registrarTarjetas: true })).toEqual({ asistencias: true, goleadores: false, tarjetas: true })
  })
})
