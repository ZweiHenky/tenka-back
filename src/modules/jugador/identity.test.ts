import { describe, expect, it } from 'vitest';
import { assertPlayerIdentity, phoneSchema } from './identity';

describe('private player phone', () => {
  it.each(['5512345678', '525512345678', '+52 (55) 1234-5678'])('normalizes %s', (value) => {
    expect(phoneSchema.parse(value)).toBe('+525512345678');
  });
  it.each(['', '551234567', '55123456789', '55a12345678', '+5215512345678', '+012345678', '+1234567890123456'])('rejects %s', (value) => {
    expect(phoneSchema.safeParse(value).success).toBe(false);
  });
  it('requires a valid phone and photo for participation', () => {
    const player = { nombre: 'Jugador', foto: 'photo', telefono: '+14155550123' };
    expect(() => assertPlayerIdentity(player)).not.toThrow();
    expect(() => assertPlayerIdentity({ ...player, telefono: 'bad' })).toThrow('teléfono y foto');
    expect(() => assertPlayerIdentity({ ...player, foto: null })).toThrow('teléfono y foto');
  });
});
