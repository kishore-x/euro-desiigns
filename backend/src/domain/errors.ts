export type ErrCode = 'validation' | 'not_found' | 'conflict' | 'insufficient_stock' | 'forbidden' | 'unauthorized' | 'invalid_state' | 'over_receipt';
const STATUS: Record<ErrCode, number> = {
  validation: 422, not_found: 404, conflict: 409, insufficient_stock: 409, forbidden: 403,
  unauthorized: 401, invalid_state: 409, over_receipt: 409,
};
export class DomainError extends Error {
  readonly status: number;
  constructor(readonly code: ErrCode, message: string, readonly detail?: unknown) {
    super(message);
    this.status = STATUS[code];
  }
}
