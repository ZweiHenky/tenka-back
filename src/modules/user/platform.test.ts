import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
const mocks = vi.hoisted(() => ({ session: vi.fn(), execute: vi.fn(), query: vi.fn(), transaction: vi.fn() }));
vi.mock('../../auth', () => ({ auth: { api: { getSession: mocks.session } } }));
vi.mock('../../config/database', () => ({ prisma: { $transaction: mocks.transaction } }));
import { requireAuth } from '../../middlewares/authMiddleware';
import { userPlatformController } from './platform';
import { AppError } from '../../utils/errors';

const app = express();
app.use(express.json());
app.put('/me/platform', requireAuth, userPlatformController);
app.use((error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  res.status(error instanceof AppError ? error.statusCode : 500).json({ error: error.message });
});

describe('authenticated platform observation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.session.mockResolvedValue({ user: { id: 'session-user', rol: 'CAPITAN' } });
    mocks.transaction.mockImplementation(fn => fn({ $queryRaw: mocks.query, $executeRaw: mocks.execute }));
    mocks.execute.mockResolvedValue(1);
  });

  it('rejects anonymous requests before any write', async () => {
    mocks.session.mockResolvedValue(null);
    expect((await request(app).put('/me/platform').send({ platform: 'IOS' })).status).toBe(401);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it.each(['ANDROID', 'IOS'])('records %s for the authenticated identity', async platform => {
    expect((await request(app).put('/me/platform').send({ platform })).status).toBe(204);
    const [, userId, value] = mocks.execute.mock.calls[0];
    expect(userId).toBe('session-user');
    expect(value).toBe(platform);
  });

  it.each([{}, { platform: 'WEB' }, { platform: 'ios' }, { platform: 'IOS', userId: 'someone-else' }, { platform: 'IOS', lastSeenAt: '2099-01-01' }])('rejects invalid or forged input: %o', async input => {
    expect((await request(app).put('/me/platform').send(input)).status).toBe(422);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
});
