import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';

const mocks = vi.hoisted(() => ({ getSession: vi.fn(), findUnique: vi.fn() }));
vi.mock('../../auth', () => ({ auth: { api: { getSession: mocks.getSession } } }));
vi.mock('../../config/database', () => ({ prisma: { user: { findUnique: mocks.findUnique } } }));

import { adminDashboardRouter } from './routes';
import { AppError } from '../../utils/errors';
import { dashboardRepository } from './repository';

const snapshot = { mode: 'live' as const, snapshotAt: '2026-11-26T12:00:00.000Z', environment: 'PREVIEW' as const,
  totals: { users: 2, leagues: 0, divisions: 0, teams: 0, players: 0, matches: 0, organizers: 0, captains: 2, inProgress: 0, locations: 0, paid: 0 },
  platforms: { androidOnly: 0, iosOnly: 0, both: 0, unknown: 2 }, trend: [], queues: [], catalogs: [] };
const readSnapshot = vi.spyOn(dashboardRepository, 'snapshot');
const readUsers = vi.spyOn(dashboardRepository, 'users');
const readLeagues = vi.spyOn(dashboardRepository, 'leagues');
const readSubscriptions = vi.spyOn(dashboardRepository, 'subscriptions');

const app = express();
app.use('/api/admin/dashboard', adminDashboardRouter);
app.use((error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  res.status(error instanceof AppError ? error.statusCode : 500).json({ success: false, error: error.message });
});

describe('private dashboard access', () => {
  const owner = { id: 'owner', name: 'Ronnhy', email: 'ronnhy7@gmail.com', emailVerified: true, accounts: [{ id: 'google-account' }] };
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getSession.mockResolvedValue({ user: { id: 'owner', rol: 'CAPITAN' } });
    mocks.findUnique.mockResolvedValue(owner);
    readSnapshot.mockResolvedValue(snapshot);
    for (const read of [readUsers, readLeagues, readSubscriptions]) read.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 20 });
  });

  it('returns only 401 without examples for anonymous or expired sessions', async () => {
    mocks.getSession.mockResolvedValue(null);
    const response = await request(app).get('/api/admin/dashboard');
    expect(response.status).toBe(401);
    expect(response.body.data).toBeUndefined();
    expect(mocks.findUnique).not.toHaveBeenCalled();
    expect(response.headers['cache-control']).toBe('private, no-store');
  });

  it.each([
    ['another account, even with admin role', { ...owner, email: 'someone@example.com' }],
    ['unverified email', { ...owner, emailVerified: false }],
    ['no linked Google account', { ...owner, accounts: [] }],
    ['deleted account', null],
  ])('denies %s', async (_label, user) => {
    mocks.getSession.mockResolvedValue({ user: { id: 'owner', email: owner.email, rol: 'ADMINISTRADOR', emailVerified: true } });
    mocks.findUnique.mockResolvedValue(user);
    const response = await request(app).get('/api/admin/dashboard');
    expect(response.status).toBe(403);
    expect(response.body.data).toBeUndefined();
    expect(response.headers['cache-control']).toBe('private, no-store');
  });

  it('allows the verified owner without granting or requiring a global admin role', async () => {
    const response = await request(app).get('/api/admin/dashboard');
    expect(response.status).toBe(200);
    expect(response.body.data.viewer).toEqual({ name: 'Ronnhy', email: owner.email });
    expect(response.body.data.mode).toBe('live');
    expect(response.body.data.totals.users).toBe(2);
    expect(readSnapshot).toHaveBeenCalledOnce();
    expect(response.body.data.viewer.accounts).toBeUndefined();
    expect(mocks.getSession).toHaveBeenCalledWith(expect.objectContaining({ query: { disableCookieCache: true } }));
    expect(mocks.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'owner' } }));
    expect(response.headers['x-robots-tag']).toBe('noindex, nofollow');
  });

  it('fails closed when identity verification is unavailable', async () => {
    mocks.findUnique.mockRejectedValue(new Error('database unavailable'));
    const response = await request(app).get('/api/admin/dashboard');
    expect(response.status).toBe(500);
    expect(response.body.data).toBeUndefined();
  });

  it('exposes no dashboard write endpoint', async () => {
    expect((await request(app).post('/api/admin/dashboard').send({ email: owner.email })).status).toBe(404);
    expect(mocks.getSession).not.toHaveBeenCalled();
  });

  it.each(['', '/users', '/leagues', '/subscriptions'])('never reads platform data before authorization: %s', async (path) => {
    mocks.findUnique.mockResolvedValue({ ...owner, email: 'someone@example.com' });
    const response = await request(app).get(`/api/admin/dashboard${path}`);
    expect(response.status).toBe(403);
    expect(response.headers['cache-control']).toBe('private, no-store');
    for (const read of [readSnapshot, readUsers, readLeagues, readSubscriptions]) expect(read).not.toHaveBeenCalled();
  });

  it.each(['/users', '/leagues', '/subscriptions'])('requires a session for directory %s', async path => {
    mocks.getSession.mockResolvedValue(null);
    expect((await request(app).get(`/api/admin/dashboard${path}`)).status).toBe(401);
    expect(mocks.findUnique).not.toHaveBeenCalled();
  });

  it('validates and forwards paginated search without changing it', async () => {
    const response = await request(app).get('/api/admin/dashboard/users').query({ page: 2, search: '  María + López  ', category: 'LIGA' });
    expect(response.status).toBe(200);
    expect(readUsers).toHaveBeenCalledWith({ page: 2, search: 'María + López', category: 'LIGA' });
    expect(response.body.data.items).toEqual([]);
  });

  it.each([{ page: 0 }, { page: 1.5 }, { page: 100001 }, { search: 'a'.repeat(101) }, { category: 'INVALID' }])('rejects invalid directory input: %o', async query => {
    expect((await request(app).get('/api/admin/dashboard/users').query(query)).status).toBe(400);
    expect(readUsers).not.toHaveBeenCalled();
  });

  it('does not return examples when real metrics fail', async () => {
    readSnapshot.mockRejectedValueOnce(new Error('read failed'));
    const response = await request(app).get('/api/admin/dashboard');
    expect(response.status).toBe(500);
    expect(response.body.data).toBeUndefined();
  });

  it.each(['/users', '/leagues', '/subscriptions'])('exposes no directory mutation: %s', async path => {
    for (const method of ['post', 'put', 'patch', 'delete'] as const) {
      expect((await request(app)[method](`/api/admin/dashboard${path}`)).status).toBe(404);
    }
    expect(mocks.getSession).not.toHaveBeenCalled();
  });
});
