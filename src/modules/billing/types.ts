import type { UserRole } from '../../types/auth';

export type AccountAccessKind = 'ADMIN' | 'ENTERPRISE' | 'PAID' | 'FREE_LIGA' | 'CAPITAN';
export type EffectiveBillingAccess = 'FREE' | 'PAID' | 'LOCAL_GRACE' | 'ENTERPRISE' | 'ADMIN';

export interface FreeManagementGrantSummary {
  divisionId: string;
  divisionName: string;
  leagueId: string;
  leagueName: string;
  grantedAt: Date;
}

export interface AccountAccessPolicy {
  role: UserRole;
  accessKind: AccountAccessKind;
  effectiveAccess: EffectiveBillingAccess;
  billingAccountId: string | null;
  effectiveCapacity: number;
  ownedTeamLimit: number | null;
  ownedLeagueLimit: number | null;
  ownedDivisionLimit: number | null;
  activeDivisionLimit: number | null;
  canConsumePaidSlot: boolean;
  freeDivisionId: string | null;
  freeManagementGrant: FreeManagementGrantSummary | null;
}

export interface StoreSubscriptionManagementDto {
  billingInterval?: BillingIntervalName | null;
  url: string;
  store: BillingStoreName;
  storeProductId: string | null;
  willRenew: boolean | null;
}

export interface BillingStateDto {
  role: UserRole;
  effectiveAccess: EffectiveBillingAccess;
  billingAccountId: string | null;
  revenueCatAppUserId: string | null;
  effectiveCapacity: number;
  limits: {
    teams: number | null;
    leagues: number | null;
    divisions: number | null;
  };
  freeManagementGrant: FreeManagementGrantSummary | null;
  purchasesEnabled: boolean;
  subscriptionManagement: StoreSubscriptionManagementDto | null;
  nextAction: null;
  activeChangeOperation: null;
}

export type BillingStoreName = 'APPLE' | 'GOOGLE';
export type BillingIntervalName = 'MONTHLY' | 'QUARTERLY' | 'ANNUAL';
export type BillingEnvironmentName = 'PREVIEW' | 'PRODUCTION';

export interface BillingCatalogProductInput {
  id?: string;
  logicalProductId: string;
  store: BillingStoreName;
  storeProductId: string;
  basePlanId: string | null;
  revenueCatOfferingId: string;
  revenueCatPackageId: string;
  revenueCatProductIdentifier: string;
  capacity: number;
  billingInterval: BillingIntervalName;
  intervalMonths: number;
  active: boolean;
}

export interface BillingCatalogManifest {
  version: string;
  pricingCatalogVersion?: string;
  entitlementId: string;
  territories: readonly string[];
  products: ReadonlyArray<BillingCatalogProductInput>;
}

export interface BillingCatalogDto {
  available: boolean;
  environment: BillingEnvironmentName;
  release: null | {
    id: string;
    version: string;
    products: BillingCatalogProductInput[];
  };
  purchasesEnabled: boolean;
}
