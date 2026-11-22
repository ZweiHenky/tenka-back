export function matchRegistration(source: {
  registrarParticipaciones?: boolean
  registrarGoleo?: boolean
  registrarTarjetas?: boolean
}) {
  const asistencias = source.registrarParticipaciones === true
  return {
    asistencias,
    goleadores: asistencias && source.registrarGoleo !== false,
    tarjetas: asistencias && source.registrarTarjetas !== false,
  }
}
