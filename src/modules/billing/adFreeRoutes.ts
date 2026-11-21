import { Router } from 'express';
import { z } from 'zod';
import { requireRole } from '../../middlewares/authMiddleware';
import { billingSyncLimiter } from '../../middlewares/rateLimits';
import { ok } from '../../utils/response';
import { ValidationError } from '../../utils/errors';
import { getAdFreeState, reportAdFreeOutcome, startAdFreeAttempt, syncAdFree } from './adFreeService';
import { putLeaguePlanSelection } from './leaguePlan';

const router = Router();
router.use(requireRole('LIGA'));
router.get('/', async (req, res, next) => {
  try { ok(res, await getAdFreeState(req.user!.id)); } catch (error) { next(error); }
});
router.put('/selection', billingSyncLimiter, async (req, res, next) => {
  try {
    const input = z.object({ leagueId: z.string().min(1).max(100), freeDivisionIds: z.array(z.string().min(1).max(100)).max(3), expectedVersion: z.number().int().nonnegative() }).strict().safeParse(req.body);
    if (!input.success) throw new ValidationError('Elige una liga y hasta tres divisiones propias');
    await putLeaguePlanSelection(req.user!.id, input.data);
    ok(res, await getAdFreeState(req.user!.id));
  } catch (error) { next(error); }
});
router.post('/attempts', billingSyncLimiter, async (req, res, next) => {
  try {
    const input = z.object({ store: z.enum(['APPLE', 'GOOGLE']), kind: z.enum(['PURCHASE', 'RESTORE']) }).strict().safeParse(req.body);
    const key = z.string().min(8).max(100).safeParse(req.get('Idempotency-Key'));
    if (!input.success || !key.success) throw new ValidationError('Solicitud de suscripción inválida');
    ok(res, await startAdFreeAttempt(req.user!.id, input.data, key.data));
  } catch (error) { next(error); }
});
router.post('/attempts/:attemptId/outcome', billingSyncLimiter, async (req, res, next) => {
  try {
    const input = z.object({ outcome: z.enum(['SUCCESS', 'CANCELED', 'PENDING', 'AMBIGUOUS', 'NOT_OPENED']) }).strict().safeParse(req.body);
    const id = z.string().uuid().safeParse(req.params.attemptId);
    if (!input.success || !id.success) throw new ValidationError('Resultado de suscripción inválido');
    ok(res, await reportAdFreeOutcome(req.user!.id, id.data, input.data.outcome));
  } catch (error) { next(error); }
});
router.post('/sync', billingSyncLimiter, async (req, res, next) => {
  try { ok(res, await syncAdFree(req.user!.id)); } catch (error) { next(error); }
});
export { router as adFreeRouter };
