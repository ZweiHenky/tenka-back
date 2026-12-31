import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { divisionId, jornadaRepository, jornadaService, mockDivision, mockJornadaCreated, mockNoPreviousJornadas, mockTeams, partidoRepository, resetGenerateNextHarness } from './support/generateNextHarness';

beforeEach(() => {
  resetGenerateNextHarness();
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-06T16:00:00Z'));
  mockTeams(['t1', 't2']);
  mockNoPreviousJornadas();
  mockJornadaCreated();
});
afterEach(() => vi.useRealTimers());

const slot = { fecha: '2026-12-06', horaInicio: '12:00', horaFin: '13:00', tipo: 'regular' as const };
const configure = (fechaInicio: Date | null) => mockDivision({ fechaInicio, diasPartido: 'D', horarioPartido: '12:00 - 14:00', duracionPartido: 60, timeZone: 'America/Mexico_City' });

describe('primera jornada con fecha elegida', () => {
  it('un inicio vencido ya no permite generar partidos en el pasado', async () => {
    configure(new Date('2026-11-01T00:00:00Z'));
    await expect(jornadaService.generateNext(divisionId, [{ ...slot, fecha: '2026-11-29' }])).rejects.toThrow('antes de mañana');
    expect(partidoRepository.create).not.toHaveBeenCalled();
  });

  it('después de una pausa conserva la numeración al saltar semanas', async () => {
    configure(null);
    vi.mocked(jornadaRepository.findByDivision).mockResolvedValue({ rows: [{ numero: 1, fechaInicio: new Date('2026-11-01T06:01:00Z'), partidos: [] }] } as any);
    await jornadaService.generateNext(divisionId, [{ ...slot, fecha: '2026-12-20' }]);
    expect((jornadaRepository as any).create).toHaveBeenCalledTimes(1);
    expect((jornadaRepository as any).create).toHaveBeenCalledWith(expect.objectContaining({ numero: 2 }));
    expect(partidoRepository.create).toHaveBeenCalledWith(expect.objectContaining({ fecha: new Date('2026-12-20T18:00:00Z') }));
  });
  it('permite comenzar hoy y guarda el instante en la zona horaria de la liga', async () => {
    configure(new Date('2026-12-06T00:00:00Z'));
    await jornadaService.generateNext(divisionId, [slot]);
    expect(partidoRepository.create).toHaveBeenCalledWith(expect.objectContaining({ fecha: new Date('2026-12-06T18:00:00Z') }));
  });

  it('rechaza programar antes del inicio elegido, sin escribir partidos', async () => {
    configure(new Date('2026-12-13T00:00:00Z'));
    await expect(jornadaService.generateNext(divisionId, [slot])).rejects.toThrow('fecha de inicio (2026-12-13)');
    expect(partidoRepository.create).not.toHaveBeenCalled();
  });

  it('permite una primera jornada varias semanas después de la fecha del servidor', async () => {
    configure(new Date('2026-12-20T00:00:00Z'));
    await jornadaService.generateNext(divisionId, [{ ...slot, fecha: '2026-12-20' }]);
    expect(partidoRepository.create).toHaveBeenCalledWith(expect.objectContaining({ fecha: new Date('2026-12-20T18:00:00Z') }));
  });

  it('sin fecha conserva el requisito de empezar desde mañana', async () => {
    configure(null);
    await expect(jornadaService.generateNext(divisionId, [slot])).rejects.toThrow('antes de mañana');
  });

  it('una jornada posterior no vuelve a usar el inicio configurado', async () => {
    configure(new Date('2026-12-06T00:00:00Z'));
    vi.mocked(jornadaRepository.findByDivision).mockResolvedValue({ rows: [{ numero: 1, fechaInicio: new Date('2026-12-06T06:01:00Z'), partidos: [] }] } as any);
    await expect(jornadaService.generateNext(divisionId, [slot])).rejects.toThrow('antes de mañana');
  });
});
