import { beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('./service', () => ({ divisionService: { update: vi.fn() } }));
import { divisionService } from './service';
import { divisionController } from './controller';
import type { Request, Response } from 'express';

beforeEach(() => vi.clearAllMocks());

describe('guardar fecha de inicio', () => {
  it.each([
    ['2026-12-06', new Date('2026-12-06T00:00:00.000Z')],
    [null, null],
    [undefined, undefined],
  ])('conserva el día civil y distingue quitar de omitir: %s', async (input, expected) => {
    const req = { params: { id: 'd1' }, body: { fechaInicio: input }, user: { id: 'u1' } } as unknown as Request;
    const res = { json: vi.fn(), status: vi.fn().mockReturnThis() } as unknown as Response;
    const next = vi.fn();
    await divisionController.update(req, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(divisionService.update).toHaveBeenCalledWith('d1', expect.objectContaining({ fechaInicio: expected }), req.user);
  });
});
