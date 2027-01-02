import type { NextFunction, Request, Response } from 'express';
import type { ZodError } from 'zod';
import { ok } from '../../utils/response';
import { ValidationError } from '../../utils/errors';
import { firstIssueMessage } from '../../utils/validation';
import { bootstrapBillingAccount, getBillingState } from './service';
import { getActiveBillingCatalog } from './catalog';
import {
  getAdminBillingWebhookEvent,
  listAdminBillingWebhookEvents,
  replayAdminBillingWebhookEvent,
} from './adminWebhookService';
import {
  billingWebhookEventParamsSchema,
  billingWebhookIdempotencyKeySchema,
  billingWebhookListQuerySchema,
  billingWebhookReplayBodySchema,
} from './adminWebhookValidator';
import {
  billingAdminIdempotencyKeySchema,
  billingOperationalControlBodySchema,
} from './operationalControlValidator';
import {
  getAdminBillingOperationalControl,
  setAdminBillingOperationalControl,
} from './operationalControlService';
function validated<T>(result: { success: true; data: T } | { success: false; error: ZodError }): T {
  if (!result.success) throw new ValidationError(firstIssueMessage(result.error));
  return result.data;
}

export const billingController = {
  async operationalControl(req: Request, res: Response, next: NextFunction) {
    try {
      ok(res, await getAdminBillingOperationalControl({
        userId: req.user!.id,
        requestId: req.requestId,
      }));
    } catch (error) {
      next(error);
    }
  },

  async updateOperationalControl(req: Request, res: Response, next: NextFunction) {
    try {
      const control = validated(billingOperationalControlBodySchema.safeParse(req.body));
      const idempotencyKey = validated(billingAdminIdempotencyKeySchema.safeParse(req.get('Idempotency-Key')));
      ok(res, await setAdminBillingOperationalControl({
        control,
        idempotencyKey,
        actor: { userId: req.user!.id, requestId: req.requestId },
      }));
    } catch (error) {
      next(error);
    }
  },

  async state(req: Request, res: Response, next: NextFunction) {
    try {
      ok(res, await getBillingState(req.user!.id));
    } catch (error) {
      next(error);
    }
  },

  async bootstrap(req: Request, res: Response, next: NextFunction) {
    try {
      ok(res, await bootstrapBillingAccount(req.user!.id));
    } catch (error) {
      next(error);
    }
  },

  async catalog(_req: Request, res: Response, next: NextFunction) {
    try {
      ok(res, await getActiveBillingCatalog());
    } catch (error) {
      next(error);
    }
  },

  async listWebhookEvents(req: Request, res: Response, next: NextFunction) {
    try {
      const query = validated(billingWebhookListQuerySchema.safeParse(req.query));
      ok(res, await listAdminBillingWebhookEvents(query, {
        userId: req.user!.id,
        requestId: req.requestId,
      }));
    } catch (error) {
      next(error);
    }
  },

  async webhookEvent(req: Request, res: Response, next: NextFunction) {
    try {
      const { eventId } = validated(billingWebhookEventParamsSchema.safeParse(req.params));
      ok(res, await getAdminBillingWebhookEvent(eventId, {
        userId: req.user!.id,
        requestId: req.requestId,
      }));
    } catch (error) {
      next(error);
    }
  },

  async replayWebhookEvent(req: Request, res: Response, next: NextFunction) {
    try {
      const { eventId } = validated(billingWebhookEventParamsSchema.safeParse(req.params));
      const { reason } = validated(billingWebhookReplayBodySchema.safeParse(req.body));
      const idempotencyKey = validated(billingWebhookIdempotencyKeySchema.safeParse(req.get('Idempotency-Key')));
      const data = await replayAdminBillingWebhookEvent({
        eventId,
        reason,
        idempotencyKey,
        actor: { userId: req.user!.id, requestId: req.requestId },
      });
      res.status(202).json({ success: true, data });
    } catch (error) {
      next(error);
    }
  },
};
