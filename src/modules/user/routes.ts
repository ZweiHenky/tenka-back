import { Router } from 'express';
import { requireAuth } from '../../middlewares/authMiddleware';
import { destructiveOperationLimiter } from '../../middlewares/rateLimits';
import { userController } from './controller';
import { userPlatformController } from './platform';

const router = Router();

router.use(requireAuth);
router.get('/me/quota', userController.quota);
router.put('/me/platform', userPlatformController);
router.get('/:userId/quota', userController.quotaByUser);
router.post('/me/activate-league-role', userController.activateLeagueRole);
router.patch('/me', userController.updateMe);
router.patch('/me/phone-visibility', userController.updatePhoneVisibility);
router.delete('/me', destructiveOperationLimiter, userController.deleteAccount);

export { router as userRouter };
