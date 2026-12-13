import { describe, expect, it } from 'vitest';
import { assertPlayerIdentity, curpSchema, fingerprintCurp, isValidCurp } from './identity';

// Synthetic test identities; these are never sent to an external registry.
const curp = 'GODE561231HDFRRN00';
const key = 'test-identity-key-at-least-32-characters';

describe('private player identity', () => {
  it('normalizes CURP without treating format validity as identity verification', () => {
    expect(curpSchema.parse(' gode561231hdfrrn00 ')).toBe(curp);
    expect(isValidCurp(curp)).toBe(true);
  });

  it.each([
    'GODE561231HDFRRN09', // invalid check digit
    'GODE560231HDFRRN00', // impossible date
    'GODE561231HXXRRN00', // invalid entity
    'GODE561231HDFRRN0',
  ])('rejects inconsistent CURP %s', (value) => {
    expect(isValidCurp(value)).toBe(false);
  });

  it('handles 2000+ birth dates and NE without allowing future births', () => {
    // A homonym character letter encodes the 2000 century.
    const prefix = 'GODE101231HNERRNA';
    const alphabet = '0123456789ABCDEFGHIJKLMNÑOPQRSTUVWXYZ';
    const digit = (10 - [...prefix].reduce((sum, char, i) => sum + alphabet.indexOf(char) * (18 - i), 0) % 10) % 10;
    const value = prefix + digit;
    expect(isValidCurp(value, new Date('2026-12-10'))).toBe(true);
    expect(isValidCurp(value, new Date('2009-12-10'))).toBe(false);
  });

  it('uses a keyed, normalized, domain-separated digest and fails closed without a key', () => {
    const digest = fingerprintCurp(curp, key);
    expect(digest).toMatch(/^[a-f0-9]{64}$/);
    expect(digest).not.toContain(curp);
    expect(fingerprintCurp(curp.toLowerCase(), key)).toBe(digest);
    expect(fingerprintCurp(curp, key + 'other')).not.toBe(digest);
    expect(() => fingerprintCurp(curp, undefined)).toThrow('no está disponible');
  });

  it('requires both identity registration and a face photo for participation', () => {
    expect(() => assertPlayerIdentity({ nombre: 'Jugador', foto: 'photo', curpRegistradaEn: new Date() })).not.toThrow();
    expect(() => assertPlayerIdentity({ nombre: 'Jugador', foto: 'photo' })).toThrow('completar CURP y foto');
    expect(() => assertPlayerIdentity({ nombre: 'Jugador', curpRegistradaEn: new Date() })).toThrow('completar CURP y foto');
  });
});
