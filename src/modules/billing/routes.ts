import { Router } from 'express';
import { requireAuth, requireRole } from '../../middlewares/authMiddleware';
import { billingSyncLimiter, billingCheckoutOutcomeLimiter, destructiveOperationLimiter } from '../../middlewares/rateLimits';
import { billingController } from './controller';
import { adFreeRouter } from './adFreeRoutes';
import { AppError } from '../../utils/errors';

const router = Router();

// Las versiones anteriores pueden terminar operaciones existentes, pero no abrir otras.
export function retiredCapacitySale(): never {
  throw new AppError(410, 'Los planes por división se retiraron. Actualiza la app para consultar los planes vigentes.', 'BILLING_CAPACITY_RETIRED');
}

router.use(requireAuth);
router.use('/ad-free', adFreeRouter);
router.get('/admin/operational-control', requireRole('ADMINISTRADOR'), billingController.operationalControl);
router.put(
  '/admin/operational-control',
  requireRole('ADMINISTRADOR'),
  destructiveOperationLimiter,
  billingController.updateOperationalControl,
);
router.get('/admin/webhook-events', requireRole('ADMINISTRADOR'), billingController.listWebhookEvents);
router.get('/admin/webhook-events/:eventId', requireRole('ADMINISTRADOR'), billingController.webhookEvent);
router.post(
  '/admin/webhook-events/:eventId/replay',
  requireRole('ADMINISTRADOR'),
  destructiveOperationLimiter,
  billingController.replayWebhookEvent,
);
router.get('/state', billingController.state);
router.post('/bootstrap', requireRole('LIGA'), billingController.bootstrap);
router.get('/catalog', requireRole('LIGA'), billingController.catalog);
router.get('/purchase-selection', requireRole('LIGA'), billingController.purchaseSelection);
router.put('/purchase-selection', requireRole('LIGA'), retiredCapacitySale);
router.get('/checkout-attempts/active', requireRole('LIGA'), billingController.activeCheckout);
router.post('/checkout-attempts', requireRole('LIGA'), billingSyncLimiter, retiredCapacitySale);
router.post(
  '/checkout-attempts/:attemptId/outcome',
  requireRole('LIGA'),
  billingCheckoutOutcomeLimiter,
  billingController.checkoutOutcome,
);
router.post(
  '/checkout-attempts/:attemptId/abandon',
  requireRole('LIGA'),
  billingSyncLimiter,
  destructiveOperationLimiter,
  billingController.abandonCheckout,
);
router.post('/sync', requireRole('LIGA'), billingSyncLimiter, billingController.sync);
router.post('/change-preview', requireRole('LIGA'), billingSyncLimiter, retiredCapacitySale);
router.post(
  '/change-operations/confirm',
  requireRole('LIGA'),
  billingSyncLimiter,
  destructiveOperationLimiter,
  retiredCapacitySale,
);
router.post(
  '/change-operations/:operationId/final-step/confirm',
  requireRole('LIGA'),
  billingSyncLimiter,
  destructiveOperationLimiter,
  retiredCapacitySale,
);
router.post(
  '/change-operations/:operationId/abandon',
  requireRole('LIGA'),
  billingSyncLimiter,
  destructiveOperationLimiter,
  billingController.abandonChangeOperation,
);

export { router as billingRouter };
