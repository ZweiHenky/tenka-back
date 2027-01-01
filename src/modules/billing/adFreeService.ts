import { randomUUID } from 'node:crypto';
import { prisma } from '../../config/database';
import { env } from '../../config/env';
import { AppError, ConflictError, NotFoundError } from '../../utils/errors';
import { acquireBillingAccountLock, ensureBillingAccount } from './service';
import { billingEnvironmentForApp } from './catalog';
import { AD_FREE_CATALOG_VERSION, AD_FREE_ENTITLEMENT, AD_FREE_PRODUCTS, adFreeIsActive, evaluateAdFreeSnapshot } from './adFreePolicy';
import { getRevenueCatCustomer } from './revenueCatClient';
import type { RevenueCatCustomerSnapshot } from './revenueCatSchemas';
import { reconcilePeriodicCandidateNow } from './periodicReconciliationWorker';
import { signalBackgroundJob } from '../../workers/jobSignals';
import { resolveLeaguePlan } from './leaguePlan';

const environment = () => billingEnvironmentForApp();

export async function persistAdFreeSnapshot(accountId: string, snapshot: RevenueCatCustomerSnapshot) {
  const projection = evaluateAdFreeSnapshot(snapshot, accountId, env.APP_ENV === 'production' ? 'production' : 'sandbox');
  await prisma.$transaction(async (tx) => {
    await acquireBillingAccountLock(tx, accountId);
    const account = await tx.billingAccount.findUnique({ where: { id: accountId }, select: { userId: true, detachedAt: true } });
    if (!account?.userId || account.detachedAt) throw new ConflictError('La cuenta de facturación ya no está vinculada');
    const existing = await tx.billingAdFreeCoverage.findUnique({ where: { billingAccountId_environment: { billingAccountId: accountId, environment: environment() } } });
    const verifiedAt = new Date(snapshot.observedAt);
    if (!Number.isFinite(verifiedAt.getTime())) throw new ConflictError('Evidencia de suscripción inválida');
    if (existing && existing.verifiedAt >= verifiedAt) return;
    await tx.billingAdFreeCoverage.upsert({
      where: { billingAccountId_environment: { billingAccountId: accountId, environment: environment() } },
      create: { billingAccountId: accountId, environment: environment(), verifiedAt, ...projection },
      update: { verifiedAt, ...projection },
    });
    const [{ now }] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT NOW() AS now`;
    const attempts = await tx.billingAdFreeAttempt.findMany({ where: { billingAccountId: accountId, environment: environment(), terminalAt: null } });
    for (const attempt of attempts) {
      // Only provider evidence completes a purchase. Ambiguous purchases stay recoverable.
      const active = adFreeIsActive(projection, now);
      const canceled = !projection.blockedReason && !active && ['CANCELED', 'NOT_OPENED'].includes(attempt.sdkOutcome ?? '');
      const restoredEmpty = !projection.blockedReason && !active && attempt.kind === 'RESTORE' && attempt.sdkOutcome === 'SUCCESS';
      const settledEmpty = !projection.blockedReason && !active && now.getTime() - attempt.createdAt.getTime() >= 24 * 60 * 60_000;
      if (active || canceled || restoredEmpty || settledEmpty) {
        await tx.billingAdFreeAttempt.update({ where: { id: attempt.id }, data: {
          status: active ? 'VERIFIED' : canceled ? 'CANCELED' : 'NOT_FOUND', terminalAt: now,
        } });
      }
    }
  });
  return projection;
}

export async function reconcileAdFree(accountId: string, getCustomer = getRevenueCatCustomer) {
  const snapshot = await getCustomer(accountId);
  const projection = await persistAdFreeSnapshot(accountId, snapshot);
  return {
    subscriptionsObserved: snapshot.subscriptions.length, subscriptionsPersisted: 0, transactionsCreated: 0, periodsCreated: 0,
    issues: projection.blockedReason ? [{ code: 'CONTRADICTORY_PROVIDER_STATE' as const, severity: 'BLOCKING' as const, count: 1 }] : [],
  };
}

export async function getAdFreeCoverageForOwner(userId: string, leagueId?: string) {
  if (!env.BILLING_AD_FREE_ENABLED) return { adsSuppressed: false, validUntil: null as Date | null };
  const account = await prisma.billingAccount.findUnique({ where: { userId }, select: { id: true, detachedAt: true } });
  if (!account || account.detachedAt) return { adsSuppressed: false, validUntil: null as Date | null };
  const plan = await resolveLeaguePlan(userId);
  const active = plan.code === 'PLAN_1' && !!plan.selectedLeagueId && (!leagueId || leagueId === plan.selectedLeagueId);
  // This DTO is safe for anonymous readers: no billing/account/provider identifiers.
  return { adsSuppressed: active, validUntil: active ? plan.paidUntil : null };
}

async function purchasesEnabled() {
  if (!env.BILLING_AD_FREE_ENABLED || !env.BILLING_AD_FREE_PURCHASES_ENABLED || !env.BILLING_REVENUECAT_ENABLED
    || !env.BILLING_PERIODIC_RECONCILIATION_ENABLED) return false;
  const control = await prisma.billingOperationalControl.findUnique({ where: { environment: environment() }, select: { mode: true } });
  return control?.mode === 'ENABLED';
}

export async function getAdFreeState(userId: string) {
  const account = await prisma.billingAccount.findUnique({ where: { userId }, select: { id: true } });
  const coverage = account && env.BILLING_AD_FREE_ENABLED ? await prisma.billingAdFreeCoverage.findUnique({
    where: { billingAccountId_environment: { billingAccountId: account.id, environment: environment() } },
  }) : null;
  const attempt = account && env.BILLING_AD_FREE_ENABLED ? await prisma.billingAdFreeAttempt.findFirst({
    where: { billingAccountId: account.id, environment: environment(), terminalAt: null }, orderBy: { createdAt: 'desc' },
    select: { id: true, kind: true, store: true, status: true },
  }) : null;
  const management = await resolveLeaguePlan(userId);
  const covered = management.code === 'PLAN_1' && !!management.selectedLeagueId;
  return {
    management,
    enabled: env.BILLING_AD_FREE_ENABLED, billingAccountId: account?.id ?? null,
    coverage: { adsSuppressed: covered, validUntil: covered ? management.paidUntil : null }, store: coverage?.store ?? null,
    willRenew: coverage?.willRenew ?? null, verificationBlocked: !!coverage?.blockedReason,
    verificationBlockedReason: coverage?.blockedReason ?? null,
    activeAttempt: attempt, purchasesEnabled: await purchasesEnabled(),
    catalog: { version: AD_FREE_CATALOG_VERSION, planCode: 'PLAN_1', entitlement: AD_FREE_ENTITLEMENT, billingInterval: 'MONTHLY', products: AD_FREE_PRODUCTS },
  };
}

export async function startAdFreeAttempt(userId: string, input: { store: 'APPLE' | 'GOOGLE'; kind: 'PURCHASE' | 'RESTORE' }, idempotencyKey: string) {
  if (!env.BILLING_AD_FREE_ENABLED || !env.BILLING_REVENUECAT_ENABLED) throw new AppError(503, 'La suscripción sin anuncios aún no está disponible', 'AD_FREE_UNAVAILABLE');
  if (input.kind === 'PURCHASE' && !await purchasesEnabled()) throw new AppError(503, 'Las compras sin anuncios aún no están disponibles', 'AD_FREE_PURCHASES_DISABLED');
  const account = await prisma.$transaction((tx) => ensureBillingAccount(tx, userId));
  if (input.kind === 'PURCHASE') {
    // Refresh both stores before selling, so a stale local projection cannot
    // invite a second subscription on another device/platform.
    const verification = await reconcilePeriodicCandidateNow(account.id, `ad-free-preflight-${randomUUID()}`);
    if (verification.kind !== 'SUCCESS') throw new AppError(409, 'Primero verifica el estado de tu suscripción antes de comprar', 'AD_FREE_VERIFICATION_REQUIRED');
  }
  const result = await prisma.$transaction(async (tx) => {
    await acquireBillingAccountLock(tx, account.id);
    const replay = await tx.billingAdFreeAttempt.findUnique({ where: { billingAccountId_idempotencyKey: { billingAccountId: account.id, idempotencyKey } } });
    if (replay) {
      if (replay.environment !== environment() || replay.store !== input.store || replay.kind !== input.kind) {
        throw new ConflictError('La solicitud ya se usó para otra operación');
      }
      // Never reopen a store for a replay, including a completed attempt.
      return { attemptId: replay.id, openStore: false };
    }
    // The partial unique index allows only one open attempt across all environments.
    const pending = await tx.billingAdFreeAttempt.findFirst({ where: { billingAccountId: account.id, terminalAt: null } });
    if (pending) throw new AppError(409, 'Hay una operación pendiente de verificación. Sincroniza antes de continuar.', 'AD_FREE_ATTEMPT_PENDING');
    if (input.kind === 'PURCHASE') {
      const coverage = await tx.billingAdFreeCoverage.findUnique({ where: { billingAccountId_environment: { billingAccountId: account.id, environment: environment() } } });
      const [{ now }] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT NOW() AS now`;
      if (coverage?.blockedReason || adFreeIsActive(coverage, now)) throw new ConflictError('Revisa tu suscripción existente antes de comprar');
    }
    const attempt = await tx.billingAdFreeAttempt.create({ data: { id: randomUUID(), billingAccountId: account.id, environment: environment(), ...input, idempotencyKey } });
    return { attemptId: attempt.id, openStore: true };
  });
  // Only enroll a new account. Existing provider retry/backoff and leases must
  // never be shortened by repeated checkout or restore requests.
  await prisma.billingRevenueCatReconciliation.createMany({ data: [{ billingAccountId: account.id }], skipDuplicates: true });
  signalBackgroundJob('billing-reconciliation');
  return { ...result, billingAccountId: account.id, selection: AD_FREE_PRODUCTS[input.store] };
}

export async function reportAdFreeOutcome(userId: string, attemptId: string, outcome: 'SUCCESS' | 'CANCELED' | 'PENDING' | 'AMBIGUOUS' | 'NOT_OPENED') {
  const account = await prisma.billingAccount.findUnique({ where: { userId }, select: { id: true } });
  if (!account) throw new NotFoundError('Cuenta de facturación');
  const where = { id: attemptId, billingAccountId: account.id, environment: environment() };
  const attempt = await prisma.billingAdFreeAttempt.findFirst({ where });
  if (!attempt) throw new NotFoundError('Operación');
  if (!attempt.terminalAt) {
    // First outcome wins; retries cannot turn an ambiguous purchase into a cancellation.
    await prisma.billingAdFreeAttempt.updateMany({ where: { ...where, terminalAt: null, sdkOutcome: null }, data: { sdkOutcome: outcome, status: 'VERIFYING' } });
  }
  return syncAdFree(userId);
}

export async function syncAdFree(userId: string) {
  if (!env.BILLING_AD_FREE_ENABLED || !env.BILLING_REVENUECAT_ENABLED) throw new AppError(503, 'La verificación sin anuncios aún no está disponible', 'AD_FREE_UNAVAILABLE');
  const account = await prisma.billingAccount.findUnique({ where: { userId }, select: { id: true } });
  if (!account) throw new NotFoundError('Cuenta de facturación');
  // The shared claim inserts a candidate when necessary and respects RETRY.
  const result = await reconcilePeriodicCandidateNow(account.id, `ad-free-${randomUUID()}`);
  return { verification: result.kind, state: await getAdFreeState(userId) };
}
