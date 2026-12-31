import { Router } from 'express';
import { notificationSubscriptionController } from './controller';
import { subscriptionLimiter } from '../../middlewares/rateLimits';
import { optionalAuth, requireAuth } from '../../middlewares/authMiddleware';

const router = Router();

router.get('/team-results', requireAuth, notificationSubscriptionController.getTeamResults);
router.put('/team-results', requireAuth, subscriptionLimiter, notificationSubscriptionController.setTeamResults);

router.post('/sync', subscriptionLimiter, optionalAuth, notificationSubscriptionController.sync);
router.post('/subscribe', subscriptionLimiter, optionalAuth, notificationSubscriptionController.subscribe);
router.post('/unsubscribe', subscriptionLimiter, optionalAuth, notificationSubscriptionController.unsubscribe);

export { router as notificationSubscriptionRouter };
