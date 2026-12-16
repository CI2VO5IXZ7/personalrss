export const FETCH_ERROR = {
  RATE_LIMITED: 'rate_limited',
  RESTRICTED: 'restricted',
  TRANSIENT: 'transient',
  ANOMALOUS_EMPTY: 'anomalous_empty'
};

export class ProviderFetchError extends Error {
  constructor(message, { category = FETCH_ERROR.TRANSIENT, status = null, retryAfterSeconds = null } = {}) {
    super(message);
    this.name = 'ProviderFetchError';
    this.category = category;
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export class LeaseLostError extends Error {
  constructor(message = 'Refresh lease lost before commit') {
    super(message);
    this.name = 'LeaseLostError';
    this.code = 'lease_lost';
  }
}

export class LeaseBusyError extends Error {
  constructor(id) {
    super(`Lease held for instance ${id}`);
    this.name = 'LeaseBusyError';
    this.code = 'lease_held';
  }
}
