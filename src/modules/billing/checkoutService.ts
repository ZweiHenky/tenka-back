import { createHash, randomUUID } from 'node:crypto';
import { env } from '../../config/env';
import { prisma } from '../../config/database';
import { Prisma, type BillingCheckoutAttemptStatus, type PrismaClient } from '../../generated/prisma/client';
import { AppError, ConflictError, NotFoundError, ValidationError } from '../../utils/errors';
import { configureRawQuerySchema } from '../../utils/rawDatabaseSchema';
import { assertCanonicalBillingIdentity } from './canonicalIdentity';
import { billingEnvironmentForApp, getActiveBillingCatalog } from './catalog';
import type {
  BillingCheckoutAbandonInput,
  BillingCheckoutOutcomeInput,
  BillingCheckoutStartInput,
} from './checkoutValidator';
import { reconcilePeriodicCandidateNow } from './periodicReconciliationWorker';
import { acquireBillingAccountLock, ensureBillingAccount } from './service';
import { assertCommerceCapacity, assertMonthlyCommerce } from './monthlyCommercePolicy';
import { signalBackgroundJob } from '../../workers/jobSignals';
import { logger } from '../../config/logger';

interface CheckoutActor { userId: string; requestId: string }

const TERMINAL_STATUSES: BillingCheckoutAttemptStatus[] = [
  'VERIFIED', 'CANCELED', 'REJECTED', 'OWNERSHIP_CONFLICT', 'ABANDONED',
];

const checkoutProjection = {
  id: true,
  purchaseSelectionId: true,
  changeOperationId: true,
  purpose: true,
  store: true,
  logicalProductIdSnapshot: true,
  billingIntervalSnapshot: true,
  targetCapacitySnapshot: true,
  offeringIdSnapshot: true,
  packageIdSnapshot: true,
  storeProductIdSnapshot: true,
  basePlanIdSnapshot: true,
  revenueCatProductIdentifierSnapshot: true,
  status: true,
  version: true,
  startedAt: true,
  nextVerificationAt: true,
  terminalAt: true,
  lastErrorCode: true,
} satisfies Prisma.BillingCheckoutAttemptSelect;

type CheckoutProjection = Prisma.BillingCheckoutAttemptGetPayload<{ select: typeof checkoutProjection }>;

export interface BillingCheckoutAttemptDto {
  id: string;
  purchaseSelectionId: string | null;
  changeOperationId: string | null;
  purpose: 'INITIAL_PURCHASE' | 'PRODUCT_CHANGE_FIRST_STEP' | 'PRODUCT_CHANGE_FINAL_STEP';
  store: 'GOOGLE';
  logicalProductId: string;
  billingInterval: 'MONTHLY' | 'QUARTERLY' | 'ANNUAL';
  targetCapacity: number;
  offeringId: string;
  packageId: string;
  productIdentifier: string;
  basePlanId: string;
  status: BillingCheckoutAttemptStatus;
  version: number;
  startedAt: Date;
  nextVerificationAt: Date | null;
  terminalAt: Date | null;
  lastErrorCode: string | null;
}

export interface BillingCheckoutSyncResult {
  status: 'SYNCHRONIZED' | 'PENDING';
  reason?: string;
  attempt: BillingCheckoutAttemptDto | null;
}

export interface BillingCheckoutAbandonResult {
  status: 'ABANDONED' | 'PENDING' | 'SYNCHRONIZED';
  reason?: 'reconciliation_busy' | 'reconciliation_failed' | 'commercial_evidence' | 'checkout_busy' | 'settlement_window';
  attempt: BillingCheckoutAttemptDto;
}

function dto(attempt: CheckoutProjection): BillingCheckoutAttemptDto {
  if (attempt.store !== 'GOOGLE' || !attempt.basePlanIdSnapshot) {
    throw new Error('invalid_google_checkout_attempt_projection');
  }
  return {
    id: attempt.id,
    purchaseSelectionId: attempt.purchaseSelectionId,
    changeOperationId: attempt.changeOperationId,
    purpose: attempt.purpose,
    store: 'GOOGLE',
    logicalProductId: attempt.logicalProductIdSnapshot,
    billingInterval: attempt.billingIntervalSnapshot,
    targetCapacity: attempt.targetCapacitySnapshot,
    offeringId: attempt.offeringIdSnapshot,
    packageId: attempt.packageIdSnapshot,
    productIdentifier: attempt.revenueCatProductIdentifierSnapshot
      ?? `${attempt.storeProductIdSnapshot}:${attempt.basePlanIdSnapshot}`,
    basePlanId: attempt.basePlanIdSnapshot,
    status: attempt.status,
    version: attempt.version,
    startedAt: attempt.startedAt,
    nextVerificationAt: attempt.nextVerificationAt,
    terminalAt: attempt.terminalAt,
    lastErrorCode: attempt.lastErrorCode,
  };
}

function fingerprint(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

async function assertLeagueActor(client: Pick<Prisma.TransactionClient, 'user'>, userId: string): Promise<void> {
  const user = await client.user.findUnique({ where: { id: userId }, select: { rol: true } });
  if (!user) throw new NotFoundError('Usuario');
  if (user.rol !== 'LIGA') throw new ValidationError('Solo una cuenta con rol LIGA puede iniciar una compra');
}

async function transactionWithRetry<T>(
  client: PrismaClient,
  operation: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await client.$transaction(operation, { isolationLevel: 'Serializable', maxWait: 5_000, timeout: 30_000 });
    } catch (error) {
      const code = (error as { code?: unknown })?.code;
      if (code === 'P2034' && attempt < 2) continue;
      if (code === 'P2034' || code === 'P2002') {
        throw new AppError(409, 'El estado del checkout cambió; vuelve a cargarlo', 'BILLING_CHECKOUT_CHANGED');
      }
      throw error;
    }
  }
  throw new AppError(409, 'El estado del checkout cambió; vuelve a cargarlo', 'BILLING_CHECKOUT_CHANGED');
}

export async function startBillingCheckout(input: {
  checkout: BillingCheckoutStartInput;
  idempotencyKey: string;
  actor: CheckoutActor;
}, client: PrismaClient = prisma): Promise<BillingCheckoutAttemptDto> {
  const requestFingerprint = fingerprint(input.checkout);
  const result = await transactionWithRetry(client, async (tx) => {
    await configureRawQuerySchema(tx);
    await assertLeagueActor(tx, input.actor.userId);
    const account = await ensureBillingAccount(tx, input.actor.userId);
    await assertLeagueActor(tx, input.actor.userId);

    const prior = await tx.billingCheckoutAttempt.findUnique({
      where: { billingAccountId_idempotencyKey: { billingAccountId: account.id, idempotencyKey: input.idempotencyKey } },
      select: { requestFingerprint: true, ...checkoutProjection },
    });
    if (prior) {
      if (prior.requestFingerprint !== requestFingerprint) {
        throw new ConflictError('Idempotency-Key ya fue utilizada con otra solicitud');
      }
      assertMonthlyCommerce(prior.billingIntervalSnapshot);
      assertCommerceCapacity(prior.targetCapacitySnapshot);
      return dto(prior);
    }

    const unfinishedChange = await tx.billingChangeOperation.findFirst({
      where: { billingAccountId: account.id, status: { notIn: ['COMPLETED', 'CANCELED', 'ABANDONED'] } },
      select: { id: true },
    });
    if (unfinishedChange) throw new AppError(409, 'Hay un cambio de plan pendiente de resolver; no inicies otra compra', 'BILLING_CHANGE_IN_PROGRESS');

    const [{ now, verificationAt }] = await tx.$queryRaw<Array<{ now: Date; verificationAt: Date }>>`
      SELECT NOW() AS now, NOW() + INTERVAL '5 minutes' AS "verificationAt"
    `;
    const storeEnvironment = env.APP_ENV === 'production' ? 'PRODUCTION' : 'SANDBOX';
    const [subscription, period, localGrace] = await Promise.all([
      tx.billingProviderSubscription.findFirst({
        where: {
          chain: { billingAccountId: account.id, store: 'GOOGLE' },
          storeEnvironment,
          ownershipType: 'PURCHASED',
          providerStatus: { in: ['ACTIVE', 'BILLING_RETRY', 'STORE_GRACE', 'ACCOUNT_HOLD', 'PAUSED'] },
          OR: [{ providerAccessEndsAt: null }, { providerAccessEndsAt: { gt: now } }],
        },
        select: { id: true },
      }),
      tx.billingPeriod.findFirst({
        where: {
          billingAccountId: account.id,
          source: 'STORE',
          effectiveStart: { lte: now },
          effectiveEnd: { gt: now },
          OR: [{ endedEarlyAt: null }, { endedEarlyAt: { gt: now } }],
        },
        select: { id: true },
      }),
      tx.billingLocalGrace.findFirst({
        where: {
          billingAccountId: account.id,
          status: 'ACTIVE',
          startedAt: { lte: now },
          endsAt: { gt: now },
        },
        select: { id: true },
      }),
    ]);
    if (subscription || period || localGrace) {
      throw new AppError(
        409,
        'La cuenta ya tiene acceso de pago activo; la compra inicial no está disponible',
        'BILLING_INITIAL_PURCHASE_NOT_ALLOWED',
      );
    }

    const catalog = await getActiveBillingCatalog(billingEnvironmentForApp(), tx);
    if (!catalog.available || !catalog.release) {
      throw new AppError(503, 'El catálogo de billing no está disponible', 'BILLING_CATALOG_UNAVAILABLE');
    }
    if (!catalog.purchasesEnabled) {
      throw new AppError(409, 'Las compras están pausadas temporalmente', 'BILLING_PURCHASES_PAUSED');
    }
    const selection = await tx.billingPurchaseSelection.findFirst({
      where: { id: input.checkout.purchaseSelectionId, billingAccountId: account.id },
      select: {
        id: true, status: true, version: true, logicalProductId: true,
        billingInterval: true, targetCapacity: true,
      },
    });
    if (!selection) throw new NotFoundError('Selección de compra');
    assertMonthlyCommerce(selection.billingInterval);
    assertCommerceCapacity(selection.targetCapacity);
    if (selection.status !== 'DRAFT') {
      throw new AppError(409, 'La selección no está disponible para iniciar checkout', 'BILLING_SELECTION_LOCKED');
    }
    if (selection.version !== input.checkout.expectedVersion) {
      throw new AppError(409, 'La selección cambió; vuelve a cargar su estado', 'BILLING_SELECTION_CHANGED');
    }
    const variant = catalog.release.products.find((product) =>
      product.store === 'GOOGLE'
      && product.logicalProductId === selection.logicalProductId
      && product.billingInterval === selection.billingInterval
      && product.capacity === selection.targetCapacity);
    if (!variant || !variant.basePlanId) {
      throw new AppError(503, 'La variante de Google Play no está disponible', 'BILLING_CHECKOUT_VARIANT_UNAVAILABLE');
    }
    const attempt = await tx.billingCheckoutAttempt.create({
      data: {
        billingAccountId: account.id,
        purchaseSelectionId: selection.id,
        store: 'GOOGLE',
        catalogReleaseIdSnapshot: catalog.release.id,
        logicalProductIdSnapshot: variant.logicalProductId,
        billingIntervalSnapshot: variant.billingInterval,
        targetCapacitySnapshot: variant.capacity,
        offeringIdSnapshot: variant.revenueCatOfferingId,
        packageIdSnapshot: variant.revenueCatPackageId,
        storeProductIdSnapshot: variant.storeProductId,
        basePlanIdSnapshot: variant.basePlanId,
        revenueCatProductIdentifierSnapshot: variant.revenueCatProductIdentifier,
        idempotencyKey: input.idempotencyKey,
        requestFingerprint,
        startedAt: now,
        nextVerificationAt: verificationAt,
      },
      select: checkoutProjection,
    });
    const locked = await tx.billingPurchaseSelection.updateMany({
      where: { id: selection.id, status: 'DRAFT', version: input.checkout.expectedVersion },
      data: {
        status: 'LOCKED', lockedAt: now, checkoutAttemptId: attempt.id,
        version: { increment: 1 },
      },
    });
    if (locked.count !== 1) {
      throw new AppError(409, 'La selección cambió durante el inicio de checkout', 'BILLING_SELECTION_CHANGED');
    }
    await tx.billingAuditLog.create({
      data: {
        action: 'BILLING_CHECKOUT_ATTEMPT_STARTED', actorType: 'USER',
        actorUserId: input.actor.userId, actorUserIdSnapshot: input.actor.userId,
        targetType: 'BillingCheckoutAttempt', targetId: attempt.id,
        requestId: input.actor.requestId, idempotencyKey: input.idempotencyKey,
        requestFingerprint,
        metadataRedacted: {
          store: 'GOOGLE', logicalProductId: variant.logicalProductId,
          billingInterval: variant.billingInterval, targetCapacity: variant.capacity,
          selectionVersion: selection.version + 1,
        } satisfies Prisma.InputJsonObject,
      },
    });
    return dto(attempt);
  });
  if (env.BILLING_REVENUECAT_ENABLED && result.nextVerificationAt) {
    signalBackgroundJob('billing-checkout', result.nextVerificationAt);
  }
  return result;
}

export async function getActiveBillingCheckout(
  userId: string,
  client: PrismaClient = prisma,
): Promise<BillingCheckoutAttemptDto | null> {
  await assertLeagueActor(client, userId);
  const account = await client.billingAccount.findUnique({ where: { userId }, select: { id: true } });
  if (!account) return null;
  const attempt = await client.billingCheckoutAttempt.findFirst({
    where: {
      billingAccountId: account.id,
      purpose: 'INITIAL_PURCHASE',
      status: { notIn: TERMINAL_STATUSES },
    },
    orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
    select: checkoutProjection,
  });
  return attempt ? dto(attempt) : null;
}

export async function reportBillingCheckoutOutcome(input: {
  attemptId: string;
  outcome: BillingCheckoutOutcomeInput;
  idempotencyKey: string;
  actor: CheckoutActor;
}, client: PrismaClient = prisma): Promise<BillingCheckoutAttemptDto> {
  const requestFingerprint = fingerprint(input.outcome);
  const result = await transactionWithRetry(client, async (tx) => {
    await configureRawQuerySchema(tx);
    await assertLeagueActor(tx, input.actor.userId);
    const account = await tx.billingAccount.findUnique({ where: { userId: input.actor.userId }, select: { id: true } });
    if (!account) throw new NotFoundError('Cuenta de billing');
    await tx.$executeRawUnsafe('SELECT pg_advisory_xact_lock(hashtext($1))', `billing-account:${account.id}`);
    const attempt = await tx.billingCheckoutAttempt.findFirst({
      where: { id: input.attemptId, billingAccountId: account.id },
      select: { requestFingerprint: true, ...checkoutProjection },
    });
    if (!attempt) throw new NotFoundError('Intento de checkout');
    const replay = await tx.billingAuditLog.findFirst({
      where: {
        action: 'BILLING_CHECKOUT_OUTCOME_REPORTED', actorUserIdSnapshot: input.actor.userId,
        targetType: 'BillingCheckoutAttempt', targetId: attempt.id, idempotencyKey: input.idempotencyKey,
      },
      select: { requestFingerprint: true },
    });
    if (replay) {
      if (replay.requestFingerprint !== requestFingerprint) {
        throw new ConflictError('Idempotency-Key ya fue utilizada con otro resultado');
      }
      return dto(attempt);
    }
    if (attempt.status === 'VERIFIED' && ['SDK_CONFIRMED', 'ALREADY_PURCHASED'].includes(input.outcome.outcome)) {
      // Webhooks/canonical reconciliation can win the race against the SDK
      // report. Acknowledge it without mutating immutable terminal history.
      await tx.billingAuditLog.create({ data: {
        action: 'BILLING_CHECKOUT_OUTCOME_REPORTED', actorType: 'USER',
        actorUserId: input.actor.userId, actorUserIdSnapshot: input.actor.userId,
        targetType: 'BillingCheckoutAttempt', targetId: attempt.id,
        requestId: input.actor.requestId, idempotencyKey: input.idempotencyKey, requestFingerprint,
        metadataRedacted: { outcome: input.outcome.outcome, resultingStatus: 'VERIFIED', canonicalAlreadyVerified: true },
      } });
      return dto(attempt);
    }
    if (TERMINAL_STATUSES.includes(attempt.status)) {
      throw new AppError(409, 'El intento de checkout ya terminó', 'BILLING_CHECKOUT_TERMINAL');
    }
    const [{ now }] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT NOW() AS now`;
    const status: BillingCheckoutAttemptStatus = input.outcome.outcome === 'PENDING'
      ? 'STORE_PENDING'
      : input.outcome.outcome === 'CANCELED'
        ? 'CANCEL_REPORTED'
        : 'VERIFICATION_PENDING';
    const updated = await tx.billingCheckoutAttempt.update({
      where: { id: attempt.id },
      data: {
        status, sdkOutcomeAt: now, nextVerificationAt: now,
        lastErrorCode: input.outcome.outcome === 'OWNERSHIP_CONFLICT' ? 'sdk_ownership_conflict' : null,
        version: { increment: 1 },
      },
      select: checkoutProjection,
    });
    if (status !== 'CANCEL_REPORTED') {
      await tx.billingVerification.upsert({
        where: { checkoutAttemptId: attempt.id },
        create: {
          billingAccountId: account.id, checkoutAttemptId: attempt.id, store: 'GOOGLE',
          idempotencyKey: input.idempotencyKey, requestFingerprint, requestedAt: now,
        },
        update: {},
      });
      await tx.billingAuditLog.create({
        data: {
          action: 'BILLING_VERIFICATION_REQUESTED', actorType: 'USER',
          actorUserId: input.actor.userId, actorUserIdSnapshot: input.actor.userId,
          targetType: 'BillingCheckoutAttempt', targetId: attempt.id,
          requestId: input.actor.requestId,
          metadataRedacted: { store: 'GOOGLE' },
        },
      });
      if (attempt.purpose === 'PRODUCT_CHANGE_FIRST_STEP' && attempt.changeOperationId) {
        await tx.billingChangeOperation.updateMany({
          where: {
            id: attempt.changeOperationId, billingAccountId: account.id,
            status: 'FIRST_PURCHASE_PENDING',
          },
          data: { status: 'FIRST_VERIFICATION_PENDING', version: { increment: 1 } },
        });
      }
    }
    await tx.billingAuditLog.create({
      data: {
        action: 'BILLING_CHECKOUT_OUTCOME_REPORTED', actorType: 'USER',
        actorUserId: input.actor.userId, actorUserIdSnapshot: input.actor.userId,
        targetType: 'BillingCheckoutAttempt', targetId: attempt.id,
        requestId: input.actor.requestId, idempotencyKey: input.idempotencyKey,
        requestFingerprint,
        metadataRedacted: {
          outcome: input.outcome.outcome, resultingStatus: status,
          ...(input.outcome.nativeErrorCode ? { nativeErrorCode: input.outcome.nativeErrorCode } : {}),
          ...(input.outcome.nativeErrorReason ? { nativeErrorReason: input.outcome.nativeErrorReason } : {}),
        },
      },
    });
    return dto(updated);
  });
  if (input.outcome.nativeErrorCode || input.outcome.nativeErrorReason) logger.warn({
    event: 'billing.native_purchase_failed', nativeErrorCode: input.outcome.nativeErrorCode,
    nativeErrorReason: input.outcome.nativeErrorReason,
    purpose: result.purpose, outcome: input.outcome.outcome, requestId: input.actor.requestId,
  }, 'Native purchase reported a redacted SDK error');
  if (env.BILLING_REVENUECAT_ENABLED) signalBackgroundJob('billing-checkout', result.nextVerificationAt ?? new Date());
  return result;
}

export async function syncBillingCheckout(input: {
  userId: string;
  requestId: string;
  checkoutAttemptId?: string;
}, client: PrismaClient = prisma): Promise<BillingCheckoutSyncResult> {
  await assertLeagueActor(client, input.userId);
  const account = await client.billingAccount.findUnique({ where: { userId: input.userId }, select: { id: true } });
  if (!account) throw new NotFoundError('Cuenta de billing');
  await assertCanonicalBillingIdentity(account.id, client);
  if (!env.BILLING_REVENUECAT_ENABLED) {
    throw new AppError(503, 'La sincronización de billing no está disponible', 'BILLING_REVENUECAT_DISABLED');
  }
  if (input.checkoutAttemptId) {
    const owned = await client.billingCheckoutAttempt.findFirst({
      where: { id: input.checkoutAttemptId, billingAccountId: account.id }, select: { id: true },
    });
    if (!owned) throw new NotFoundError('Intento de checkout');
  }
  const outcome = await reconcilePeriodicCandidateNow(account.id, `billing-sync:${randomUUID()}`, client);
  const attempt = input.checkoutAttemptId
    ? await client.billingCheckoutAttempt.findUnique({ where: { id: input.checkoutAttemptId }, select: checkoutProjection })
    : await client.billingCheckoutAttempt.findFirst({
      where: { billingAccountId: account.id }, orderBy: [{ startedAt: 'desc' }, { id: 'desc' }], select: checkoutProjection,
    });
  const projectedAttempt = attempt ? dto(attempt) : null;
  if (attempt && TERMINAL_STATUSES.includes(attempt.status)) {
    return { status: 'SYNCHRONIZED', attempt: projectedAttempt };
  }
  if (outcome.kind === 'SUCCESS') {
    return attempt
      ? { status: 'PENDING', reason: 'checkout_pending', attempt: projectedAttempt }
      : { status: 'SYNCHRONIZED', attempt: null };
  }
  return { status: 'PENDING', reason: outcome.kind.toLowerCase(), attempt: projectedAttempt };
}

export async function abandonPreviewBillingCheckout(input: {
  attemptId: string;
  abandon: BillingCheckoutAbandonInput;
  idempotencyKey: string;
  actor: CheckoutActor;
}, client: PrismaClient = prisma): Promise<BillingCheckoutAbandonResult> {
  if (env.APP_ENV !== 'preview') throw new NotFoundError('Operación de checkout');
  await assertLeagueActor(client, input.actor.userId);
  const account = await client.billingAccount.findUnique({
    where: { userId: input.actor.userId }, select: { id: true },
  });
  if (!account) throw new NotFoundError('Cuenta de billing');
  const requestFingerprint = fingerprint({ operation: 'preview_abandon', ...input.abandon });
  const initial = await client.billingCheckoutAttempt.findFirst({
    where: { id: input.attemptId, billingAccountId: account.id },
    select: checkoutProjection,
  });
  if (!initial) throw new NotFoundError('Intento de checkout');
  const replay = await client.billingAuditLog.findFirst({
    where: {
      action: 'BILLING_CHECKOUT_ATTEMPT_COMPLETED', actorUserIdSnapshot: input.actor.userId,
      targetType: 'BillingCheckoutAttempt', targetId: input.attemptId, idempotencyKey: input.idempotencyKey,
    },
    select: { requestFingerprint: true },
  });
  if (replay) {
    if (replay.requestFingerprint !== requestFingerprint) {
      throw new ConflictError('Idempotency-Key ya fue utilizada con otra solicitud');
    }
    return { status: initial.status === 'ABANDONED' ? 'ABANDONED' : 'SYNCHRONIZED', attempt: dto(initial) };
  }
  if (TERMINAL_STATUSES.includes(initial.status)) {
    return { status: initial.status === 'ABANDONED' ? 'ABANDONED' : 'SYNCHRONIZED', attempt: dto(initial) };
  }
  if (initial.status !== 'VERIFICATION_PENDING' || initial.version !== input.abandon.expectedVersion) {
    throw new AppError(409, 'El intento cambió; vuelve a cargar su estado', 'BILLING_CHECKOUT_CHANGED');
  }
  if (!env.BILLING_REVENUECAT_ENABLED) {
    throw new AppError(503, 'La reconciliación de billing no está disponible', 'BILLING_REVENUECAT_DISABLED');
  }
  await assertCanonicalBillingIdentity(account.id, client);

  const reconciliation = await reconcilePeriodicCandidateNow(
    account.id,
    `checkout-abandon:${randomUUID()}`,
    client,
  );
  if (reconciliation.kind === 'BUSY') {
    return { status: 'PENDING', reason: 'reconciliation_busy', attempt: dto(initial) };
  }
  if (reconciliation.kind !== 'SUCCESS') {
    return { status: 'PENDING', reason: 'reconciliation_failed', attempt: dto(initial) };
  }
  if (reconciliation.result.issues.length !== 0) {
    return { status: 'PENDING', reason: 'reconciliation_failed', attempt: dto(initial) };
  }

  return transactionWithRetry(client, async (tx) => {
    await configureRawQuerySchema(tx);
    await acquireBillingAccountLock(tx, account.id);
    const current = await tx.billingCheckoutAttempt.findFirst({
      where: { id: input.attemptId, billingAccountId: account.id },
      select: {
        ...checkoutProjection,
        billingAccountId: true,
        startedAt: true,
        lockedBy: true,
        leaseUntil: true,
        storeProductIdSnapshot: true,
        logicalProductIdSnapshot: true,
        billingIntervalSnapshot: true,
        targetCapacitySnapshot: true,
        basePlanIdSnapshot: true,
      },
    });
    if (!current) throw new NotFoundError('Intento de checkout');
    const transactionReplay = await tx.billingAuditLog.findFirst({
      where: {
        action: 'BILLING_CHECKOUT_ATTEMPT_COMPLETED', actorUserIdSnapshot: input.actor.userId,
        targetType: 'BillingCheckoutAttempt', targetId: input.attemptId, idempotencyKey: input.idempotencyKey,
      }, select: { requestFingerprint: true },
    });
    if (transactionReplay) {
      if (transactionReplay.requestFingerprint !== requestFingerprint) {
        throw new ConflictError('Idempotency-Key ya fue utilizada con otra solicitud');
      }
      return { status: current.status === 'ABANDONED' ? 'ABANDONED' : 'SYNCHRONIZED', attempt: dto(current) };
    }
    if (TERMINAL_STATUSES.includes(current.status)) {
      return { status: current.status === 'ABANDONED' ? 'ABANDONED' : 'SYNCHRONIZED', attempt: dto(current) };
    }
    if (current.status !== 'VERIFICATION_PENDING' || current.version !== input.abandon.expectedVersion) {
      throw new AppError(409, 'El intento cambió; vuelve a cargar su estado', 'BILLING_CHECKOUT_CHANGED');
    }
    const exactProduct = {
      logicalProductId: current.logicalProductIdSnapshot,
      storeProductId: current.storeProductIdSnapshot,
      basePlanId: current.basePlanIdSnapshot,
      billingInterval: current.billingIntervalSnapshot,
      capacity: current.targetCapacitySnapshot,
    };
    const [{ now }] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT NOW() AS now`;
    if (current.lockedBy && current.leaseUntil && current.leaseUntil > now) {
      return { status: 'PENDING', reason: 'checkout_busy', attempt: dto(current) };
    }
    if (now.getTime() - current.startedAt.getTime() < 60 * 60_000) {
      return { status: 'PENDING', reason: 'settlement_window', attempt: dto(current) };
    }

    const [subscriptionEvidence, transactionEvidence, providerPeriodEvidence, billingPeriodEvidence] = await Promise.all([
      tx.billingProviderSubscription.findFirst({
        where: {
          chain: { billingAccountId: account.id, store: 'GOOGLE' },
          storeEnvironment: 'SANDBOX',
          providerStatus: { in: ['ACTIVE', 'BILLING_RETRY', 'STORE_GRACE', 'ACCOUNT_HOLD', 'PAUSED'] },
          OR: [
            {
              currentLogicalProductId: exactProduct.logicalProductId,
              currentStoreProductId: exactProduct.storeProductId,
              currentBasePlanId: exactProduct.basePlanId,
              currentBillingInterval: exactProduct.billingInterval,
              currentCapacity: exactProduct.capacity,
            },
            {
              pendingLogicalProductId: exactProduct.logicalProductId,
              pendingStoreProductId: exactProduct.storeProductId,
              pendingBasePlanId: exactProduct.basePlanId,
              pendingBillingInterval: exactProduct.billingInterval,
              pendingCapacity: exactProduct.capacity,
            },
          ],
        },
        select: { id: true },
      }),
      tx.billingTransaction.findFirst({
        where: {
          billingAccountId: account.id, store: 'GOOGLE', storeEnvironment: 'SANDBOX',
          ...exactProduct, purchasedAt: { gte: current.startedAt },
        }, select: { id: true },
      }),
      tx.billingProviderPeriod.findFirst({
        where: {
          billingAccountId: account.id, store: 'GOOGLE', storeEnvironment: 'SANDBOX',
          ...exactProduct, providerPeriodStart: { gte: current.startedAt },
        }, select: { id: true },
      }),
      tx.billingPeriod.findFirst({
        where: {
          billingAccountId: account.id, source: 'STORE',
          logicalProductIdSnapshot: exactProduct.logicalProductId,
          billingIntervalAtStart: exactProduct.billingInterval,
          capacityAtStart: exactProduct.capacity,
          effectiveStart: { gte: current.startedAt },
          primaryProviderPeriod: {
            store: 'GOOGLE', storeEnvironment: 'SANDBOX',
            storeProductId: exactProduct.storeProductId, basePlanId: exactProduct.basePlanId,
          },
        }, select: { id: true },
      }),
    ]);
    if (subscriptionEvidence || transactionEvidence || providerPeriodEvidence || billingPeriodEvidence) {
      return { status: 'PENDING', reason: 'commercial_evidence', attempt: dto(current) };
    }

    if ((current.purpose && current.purpose !== 'INITIAL_PURCHASE') || !current.purchaseSelectionId) {
      throw new AppError(409, 'Este intento no pertenece a una compra inicial', 'BILLING_CHECKOUT_PURPOSE_MISMATCH');
    }
    const selection = await tx.billingPurchaseSelection.findUnique({
      where: { id: current.purchaseSelectionId },
      select: { status: true, checkoutAttemptId: true, version: true },
    });
    const verification = await tx.billingVerification.findUnique({
      where: { checkoutAttemptId: current.id },
      select: { id: true, status: true, providerSubscriptionChainId: true, providerTransactionId: true },
    });
    if (!selection || selection.status !== 'LOCKED' || selection.checkoutAttemptId !== current.id
      || !verification || verification.status !== 'PENDING'
      || verification.providerSubscriptionChainId || verification.providerTransactionId) {
      throw new AppError(409, 'El intento cambió; vuelve a cargar su estado', 'BILLING_CHECKOUT_CHANGED');
    }
    await tx.billingVerification.update({
      where: { id: verification.id },
      data: {
        status: 'REJECTED', lastAttemptAt: now, attemptCount: { increment: 1 },
        lastErrorCode: 'preview_abandoned_no_commercial_evidence',
      },
    });
    await tx.billingPurchaseSelection.update({
      where: { id: current.purchaseSelectionId },
      data: { status: 'DRAFT', lockedAt: null, checkoutAttemptId: null, version: { increment: 1 } },
    });
    const abandoned = await tx.billingCheckoutAttempt.update({
      where: { id: current.id },
      data: {
        status: 'ABANDONED', terminalAt: now, nextVerificationAt: null,
        lastVerificationAt: now, lastErrorCode: null, version: { increment: 1 },
      },
      select: checkoutProjection,
    });
    await tx.billingAuditLog.createMany({
      data: [
        {
          action: 'BILLING_VERIFICATION_COMPLETED', actorType: 'USER',
          actorUserId: input.actor.userId, actorUserIdSnapshot: input.actor.userId,
          targetType: 'BillingVerification', targetId: verification.id, requestId: input.actor.requestId,
          metadataRedacted: { resultingStatus: 'REJECTED', reasonCode: 'preview_abandoned_no_commercial_evidence' },
        },
        {
          action: 'BILLING_CHECKOUT_ATTEMPT_COMPLETED', actorType: 'USER',
          actorUserId: input.actor.userId, actorUserIdSnapshot: input.actor.userId,
          targetType: 'BillingCheckoutAttempt', targetId: current.id, requestId: input.actor.requestId,
          idempotencyKey: input.idempotencyKey, requestFingerprint,
          metadataRedacted: {
            resultingStatus: 'ABANDONED', reasonCode: 'preview_abandoned_no_commercial_evidence',
            selectionVersion: selection.version + 1,
          },
        },
      ],
    });
    return { status: 'ABANDONED', attempt: dto(abandoned) };
  });
}

export const checkoutServiceInternals = { fingerprint, dto, TERMINAL_STATUSES };
