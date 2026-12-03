import { Router } from 'express';
import { adminDashboardController, dashboardDirectoryController } from './controller';

const router = Router();
router.use((_req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  res.set('X-Robots-Tag', 'noindex, nofollow');
  next();
});
router.get('/', adminDashboardController);
router.get('/users', dashboardDirectoryController('users'));
router.get('/leagues', dashboardDirectoryController('leagues'));
router.get('/subscriptions', dashboardDirectoryController('subscriptions'));

export { router as adminDashboardRouter };
