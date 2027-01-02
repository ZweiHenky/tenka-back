import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  bootstrapBillingAccount: vi.fn(),
  getBillingState: vi.fn(),
  getActiveBillingCatalog: vi.fn(),
  getAdminBillingOperationalControl: vi.fn(),
  setAdminBillingOperationalControl: vi.fn(),
  getBillingPurchaseSelection: vi.fn(),
  getActiveBillingCheckout: vi.fn(),
  abandonPreviewBillingCheckout: vi.fn(),
  reportBillingCheckoutOutcome: vi.fn(),
  syncBillingCheckout: vi.fn(),
  abandonBillingChangeOperation: vi.fn(),
}));

vi.mock('./service', () => ({
  bootstrapBillingAccount: mocks.bootstrapBillingAccount,
  getBillingState: mocks.getBillingState,
}));
vi.mock('./catalog', () => ({ getActiveBillingCatalog: mocks.getActiveBillingCatalog }));
vi.mock('./operationalControlService', () => ({
  getAdminBillingOperationalControl: mocks.getAdminBillingOperationalControl,
  setAdminBillingOperationalControl: mocks.setAdminBillingOperationalControl,
}));
vi.mock('./purchaseSelectionService', () => ({
  getBillingPurchaseSelection: mocks.getBillingPurchaseSelection,
}));
vi.mock('./checkoutService', () => ({
  getActiveBillingCheckout: mocks.getActiveBillingCheckout,
  abandonPreviewBillingCheckout: mocks.abandonPreviewBillingCheckout,
  reportBillingCheckoutOutcome: mocks.reportBillingCheckoutOutcome,
  syncBillingCheckout: mocks.syncBillingCheckout,
}));
vi.mock('./changePreviewService', () => ({
  abandonBillingChangeOperation: mocks.abandonBillingChangeOperation,
}));

import { billingController } from './controller';

describe('billingController.state', () => {
  beforeEach(() => vi.clearAllMocks());

  it('returns billing state only for the authenticated identity', async () => {
    const state = {
      role: 'LIGA',
      effectiveAccess: 'FREE',
      billingAccountId: 'billing-1',
      revenueCatAppUserId: 'billing-1',
      effectiveCapacity: 1,
      limits: { teams: 40, leagues: 1, divisions: 1 },
      freeManagementGrant: null,
      purchasesEnabled: false,
    };
    mocks.getBillingState.mockResolvedValue(state);
    const req = { user: { id: 'session-user' }, query: { userId: 'other-user' } } as any;
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn() } as any;
    const next = vi.fn();

    await billingController.state(req, res, next);

    expect(mocks.getBillingState).toHaveBeenCalledWith('session-user');
    expect(res.json).toHaveBeenCalledWith({ success: true, data: state });
    expect(next).not.toHaveBeenCalled();
  });

  it('forwards resolver errors', async () => {
    const error = new Error('resolver failed');
    mocks.getBillingState.mockRejectedValue(error);
    const next = vi.fn();

    await billingController.state({ user: { id: 'user-1' } } as any, {} as any, next);

    expect(next).toHaveBeenCalledWith(error);
  });
});

describe('billingController.bootstrap', () => {
  beforeEach(() => vi.clearAllMocks());

  it('bootstraps only the authenticated identity and returns its billing state', async () => {
    const state = {
      role: 'LIGA',
      billingAccountId: 'billing-1',
      revenueCatAppUserId: 'billing-1',
      purchasesEnabled: false,
    };
    mocks.bootstrapBillingAccount.mockResolvedValue(state);
    const req = { user: { id: 'session-user' }, body: { userId: 'other-user' } } as any;
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn() } as any;
    const next = vi.fn();

    await billingController.bootstrap(req, res, next);

    expect(mocks.bootstrapBillingAccount).toHaveBeenCalledWith('session-user');
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({ success: true, data: state });
    expect(next).not.toHaveBeenCalled();
  });

  it('forwards bootstrap errors', async () => {
    const error = new Error('bootstrap failed');
    mocks.bootstrapBillingAccount.mockRejectedValue(error);
    const next = vi.fn();

    await billingController.bootstrap({ user: { id: 'user-1' } } as any, {} as any, next);

    expect(next).toHaveBeenCalledWith(error);
  });
});

describe('billingController.catalog', () => {
  beforeEach(() => vi.clearAllMocks());

  it('returns only the server catalog projection', async () => {
    const catalog = { available: false, environment: 'PREVIEW', release: null, purchasesEnabled: false };
    mocks.getActiveBillingCatalog.mockResolvedValue(catalog);
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn() } as any;
    const next = vi.fn();

    await billingController.catalog({} as any, res, next);

    expect(res.json).toHaveBeenCalledWith({ success: true, data: catalog });
    expect(next).not.toHaveBeenCalled();
  });
});

describe('billingController operational control', () => {
  beforeEach(() => vi.clearAllMocks());

  it('returns the current operational control for an administrator', async () => {
    const control = { environment: 'PREVIEW', mode: 'PURCHASES_PAUSED', version: 1 };
    mocks.getAdminBillingOperationalControl.mockResolvedValue(control);
    const req = { user: { id: 'admin-1' }, requestId: 'request-1' } as any;
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn() } as any;
    const next = vi.fn();

    await billingController.operationalControl(req, res, next);

    expect(mocks.getAdminBillingOperationalControl).toHaveBeenCalledWith({
      userId: 'admin-1', requestId: 'request-1',
    });
    expect(res.json).toHaveBeenCalledWith({ success: true, data: control });
  });

  it('validates and applies an idempotent control change', async () => {
    const control = { environment: 'PREVIEW', mode: 'ENABLED', version: 2 };
    mocks.setAdminBillingOperationalControl.mockResolvedValue(control);
    const req = {
      user: { id: 'admin-1' }, requestId: 'request-1',
      body: { mode: 'ENABLED', reason: 'Enable controlled billing rollout', expectedVersion: 1 },
      get: vi.fn().mockReturnValue('control-change-1'),
    } as any;
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn() } as any;
    const next = vi.fn();

    await billingController.updateOperationalControl(req, res, next);

    expect(mocks.setAdminBillingOperationalControl).toHaveBeenCalledWith({
      control: req.body,
      idempotencyKey: 'control-change-1',
      actor: { userId: 'admin-1', requestId: 'request-1' },
    });
    expect(res.json).toHaveBeenCalledWith({ success: true, data: control });
  });
});

describe('billingController purchase selection', () => {
  beforeEach(() => vi.clearAllMocks());

  it('reads selection only for the authenticated identity', async () => {
    mocks.getBillingPurchaseSelection.mockResolvedValue(null);
    const req = { user: { id: 'session-user' }, query: { userId: 'other-user' } } as any;
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn() } as any;
    const next = vi.fn();

    await billingController.purchaseSelection(req, res, next);

    expect(mocks.getBillingPurchaseSelection).toHaveBeenCalledWith('session-user');
    expect(res.json).toHaveBeenCalledWith({ success: true, data: null });
  });
});

describe('billingController change operations', () => {
  beforeEach(() => vi.clearAllMocks());

  it('abandons a normalized operation with user and idempotency context', async () => {
    const operation = { id: 'operation-1', status: 'ABANDONED', version: 6 };
    mocks.abandonBillingChangeOperation.mockResolvedValue(operation);
    const req = {
      user: { id: 'user-1' }, requestId: 'request-2', params: { operationId: ' operation-1 ' },
      get: vi.fn().mockReturnValue('change-abandon-1'),
    } as any;
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn() } as any;
    const next = vi.fn();

    await billingController.abandonChangeOperation(req, res, next);

    expect(mocks.abandonBillingChangeOperation).toHaveBeenCalledWith({
      operation: { operationId: 'operation-1' },
      idempotencyKey: 'change-abandon-1',
      actor: { userId: 'user-1', requestId: 'request-2' },
    });
    expect(res.json).toHaveBeenCalledWith({ success: true, data: operation });
    expect(next).not.toHaveBeenCalled();
  });
});

describe('billingController checkout abandonment', () => {
  beforeEach(() => vi.clearAllMocks());

  it('forwards a validated owner request and returns accepted while evidence is pending', async () => {
    const result = { status: 'PENDING', reason: 'settlement_window', attempt: { id: 'attempt-1' } };
    mocks.abandonPreviewBillingCheckout.mockResolvedValue(result);
    const req = {
      user: { id: 'league-1' }, requestId: 'request-1', params: { attemptId: ' attempt-1 ' },
      body: { expectedVersion: 3 }, get: vi.fn().mockReturnValue('abandon-checkout-1'),
    } as any;
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn() } as any;
    const next = vi.fn();

    await billingController.abandonCheckout(req, res, next);

    expect(mocks.abandonPreviewBillingCheckout).toHaveBeenCalledWith({
      attemptId: 'attempt-1', abandon: { expectedVersion: 3 }, idempotencyKey: 'abandon-checkout-1',
      actor: { userId: 'league-1', requestId: 'request-1' },
    });
    expect(res.status).toHaveBeenCalledWith(202);
    expect(res.json).toHaveBeenCalledWith({ success: true, data: result });
  });

  it('rejects an invalid version before calling the service', async () => {
    const req = {
      user: { id: 'league-1' }, requestId: 'request-1', params: { attemptId: 'attempt-1' },
      body: { expectedVersion: 0 }, get: vi.fn().mockReturnValue('abandon-checkout-1'),
    } as any;
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn() } as any;
    const next = vi.fn();

    await billingController.abandonCheckout(req, res, next);

    expect(mocks.abandonPreviewBillingCheckout).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 422 }));
  });
});
