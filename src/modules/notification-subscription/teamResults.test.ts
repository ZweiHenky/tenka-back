import express from 'express';
import request from 'supertest';
import { expect, it, vi } from 'vitest';
import { notificationSubscriptionRouter } from './routes';

const mocks = vi.hoisted(() => ({ session: vi.fn(), update: vi.fn(), read: vi.fn() }));
vi.mock('../../auth', () => ({ auth: { api: { getSession: mocks.session } } }));
vi.mock('../../config/database', () => ({ prisma: { user: { update: mocks.update, findUniqueOrThrow: mocks.read } } }));
vi.mock('../../middlewares/rateLimits', () => ({ subscriptionLimiter: (_req: unknown, _res: unknown, next: () => void) => next() }));

const app = express().use(express.json()).use(notificationSubscriptionRouter);
app.use(((error, _req, res, _next) => res.sendStatus(error.statusCode)) as express.ErrorRequestHandler);

it('exige sesión para consultar o cambiar preferencias', async () => {
  mocks.session.mockResolvedValue(null);
  await request(app).get('/team-results').expect(401);
  await request(app).put('/team-results').send({ enabled: false }).expect(401);
});

it('solo permite guardar un booleano para la cuenta autenticada', async () => {
  mocks.session.mockResolvedValue({ user: { id: 'me', rol: 'CAPITAN' } });
  await request(app).put('/team-results').send({ enabled: false, userId: 'other' }).expect(422);
  await request(app).put('/team-results').send({ enabled: 'false' }).expect(422);
  expect(mocks.update).not.toHaveBeenCalled();
  mocks.update.mockResolvedValue({ notifyTeamResults: false });
  mocks.read.mockResolvedValue({ notifyTeamResults: false });
  await request(app).put('/team-results').send({ enabled: false }).expect(200);
  expect(mocks.update).toHaveBeenCalledWith({ where: { id: 'me' }, select: { notifyTeamResults: true }, data: { notifyTeamResults: false } });
  const response = await request(app).get('/team-results').expect(200);
  expect(response.body.data).toEqual({ enabled: false });
});
