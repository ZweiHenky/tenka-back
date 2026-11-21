import { AppError } from '../../utils/errors';

export const MAX_COMMERCE_CAPACITY = 10;

export function assertCommerceCapacity(capacity: number): void {
  if (!Number.isInteger(capacity) || capacity < 2 || capacity > MAX_COMMERCE_CAPACITY) {
    throw new AppError(422, 'Los planes disponibles incluyen de 2 a 10 divisiones; para más capacidad contacta a soporte', 'BILLING_CAPACITY_LIMIT');
  }
}

// Keep historical catalog variants for reconciliation. Restrict only commerce.
export function assertMonthlyCommerce(...intervals: Array<string | null | undefined>): void {
  if (intervals.some((interval) => interval !== 'MONTHLY')) {
    throw new AppError(422, 'Por ahora solo están disponibles los planes mensuales y sus cambios de capacidad', 'BILLING_MONTHLY_ONLY');
  }
}
