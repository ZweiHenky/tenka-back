import type { Request, Response, NextFunction } from 'express';
import { auth } from '../../auth';
import { BadRequestError, UnauthorizedError } from '../../utils/errors';
import { ok } from '../../utils/response';
import { getAdminDashboard, getDashboardDirectory } from './service';
import { dashboardQuerySchema } from './validator';
import { firstIssueMessage } from '../../utils/validation';

export async function adminDashboardController(req: Request, res: Response, next: NextFunction) {
  try {
    const session = await auth.api.getSession({
      headers: req.headers as Record<string, string>,
      query: { disableCookieCache: true },
    });
    if (!session?.user) throw new UnauthorizedError();
    ok(res, await getAdminDashboard(session.user.id));
  } catch (error) {
    next(error);
  }
}

export function dashboardDirectoryController(directory: 'users' | 'leagues' | 'subscriptions') {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const session = await auth.api.getSession({ headers: req.headers as Record<string, string>, query: { disableCookieCache: true } });
      if (!session?.user) throw new UnauthorizedError();
      const parsed = dashboardQuerySchema.safeParse(req.query);
      if (!parsed.success) throw new BadRequestError(firstIssueMessage(parsed.error));
      const allowed = directory === 'users' ? ['Todas', 'LIGA', 'CAPITAN', 'ADMINISTRADOR']
        : directory === 'subscriptions' ? ['Todas', 'Gratis', 'Plan 1'] : ['Todas', 'BORRADOR', 'ABIERTA', 'EN_CURSO', 'FINALIZADA', 'CANCELADA'];
      if (!allowed.includes(parsed.data.category)) throw new BadRequestError('Filtro no válido');
      ok(res, await getDashboardDirectory(session.user.id, directory, parsed.data));
    } catch (error) { next(error); }
  };
}
