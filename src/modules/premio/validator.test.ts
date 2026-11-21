import { describe, expect, it } from 'vitest';
import { createSchema, premiosSchema, updateSchema } from './validator';
import { prizeNestedWrite } from './write';

const places = [1, 2, 3].map((posicion) => ({ tipo: 'POSICION', posicion, titulo: `Lugar ${posicion}` }));
const scorer = { tipo: 'GOLEADOR', posicion: 0, titulo: 'Goleador' };

describe('division prizes', () => {
  it('accepts no prizes, only scorer, or all three places plus scorer', () => {
    for (const rows of [[], [scorer], places, [...places, scorer]]) expect(premiosSchema.safeParse(rows).success).toBe(true);
  });
  it('rejects duplicate places, duplicate scorer, and fourth place', () => {
    for (const rows of [[places[0], places[0]], [scorer, scorer], [{ ...places[0], posicion: 4 }], [{ ...scorer, posicion: 1 }]]) {
      expect(premiosSchema.safeParse(rows).success).toBe(false);
    }
  });
  it('allows optional amount and description but rejects negative amounts and blank titles', () => {
    expect(premiosSchema.safeParse([{ ...scorer, monto: null, descripcion: null }]).success).toBe(true);
    expect(premiosSchema.safeParse([{ ...scorer, monto: -1 }]).success).toBe(false);
    expect(premiosSchema.safeParse([{ ...scorer, titulo: '  ' }]).success).toBe(false);
  });
  it('keeps old API clients as position prizes and validates their position', () => {
    expect(createSchema.parse({ divisionId: 'd1', posicion: 1, titulo: 'Campeón' }).tipo).toBe('POSICION');
    expect(createSchema.safeParse({ divisionId: 'd1', posicion: 0, titulo: 'Campeón' }).success).toBe(false);
  });
  it('builds an atomic replacement, including removing all prizes', () => {
    expect(prizeNestedWrite([], true)).toEqual({ deleteMany: {}, create: [] });
    expect(prizeNestedWrite([scorer], false)).toEqual({ create: [scorer] });
  });
  it('does not change a scorer prize kind when editing only its title', () => {
    expect(updateSchema.parse({ titulo: 'Nuevo' })).toEqual({ titulo: 'Nuevo' });
  });
});
