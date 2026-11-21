import { describe, expect, it } from 'vitest';
import { createSchema, findOrCreateSchema, updateSchema } from './validator';

const location = {
  lat: 19.4326,
  lng: -99.1332,
  nombreCompleto: 'Centro',
  estado: 'CDMX',
  municipio: 'Cuauhtemoc',
};

describe('validacion geografica de ubicaciones', () => {
  it.each(['', '   ', null, undefined])('usa No disponible para datos administrativos ausentes: %s', (value) => {
    for (const schema of [createSchema, findOrCreateSchema]) {
      expect(schema.parse({ ...location, estado: value, municipio: value })).toMatchObject({
        estado: 'No disponible', municipio: 'No disponible', lat: location.lat, lng: location.lng,
      });
    }
  });

  it('conserva los campos omitidos en una actualizacion parcial', () => {
    const parsed = updateSchema.parse({ nombreCompleto: 'Otra direccion' });
    expect(parsed).not.toHaveProperty('estado');
    expect(parsed).not.toHaveProperty('municipio');
    expect(updateSchema.parse({ municipio: ' ' })).toEqual({ municipio: 'No disponible' });
  });

  it('acepta coordenadas validas en todos los flujos', () => {
    expect(createSchema.safeParse(location).success).toBe(true);
    expect(findOrCreateSchema.safeParse(location).success).toBe(true);
    expect(updateSchema.safeParse({ lat: 0, lng: 0 }).success).toBe(true);
  });

  it.each([
    { lat: 91 },
    { lat: -91 },
    { lng: 181 },
    { lng: -181 },
    { lat: Number.NaN },
  ])('rechaza coordenadas fuera de rango: %o', (invalid) => {
    expect(createSchema.safeParse({ ...location, ...invalid }).success).toBe(false);
  });
});
