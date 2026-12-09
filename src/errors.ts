export const exitCodes = {
  USAGE: 1, API_ERROR: 1, INTERNAL: 1,
  AUTH_REQUIRED: 2, AUTH_BAD_CREDENTIALS: 2, AUTH_FAILED: 2, AUTH_UNEXPECTED_PAGE: 2,
  BUDGET: 3, QUOTA: 4, MODEL_SWAP: 5, TRUNCATED: 6,
  SITE_CHANGED: 7, NETWORK: 8, REVIEW_FAIL: 10, CHECK_FAIL: 10, INTERRUPTED: 130,
} as const;

export type ErrorCode = keyof typeof exitCodes;

export class KaiError extends Error {
  readonly exitCode: number;

  constructor(readonly code: ErrorCode, message: string) {
    super(message);
    this.name = 'KaiError';
    this.exitCode = exitCodes[code];
  }
}

export function failure(error: unknown, signal?: AbortSignal): KaiError {
  if (signal?.aborted) return new KaiError('INTERRUPTED', 'Interrupted.');
  return error instanceof KaiError ? error : new KaiError('INTERNAL', 'An unexpected local error occurred.');
}

export function readObject(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
}

export function authRequired() {
  return new KaiError('AUTH_REQUIRED', 'Not signed in. Run: kai login');
}

export async function allSettledOrThrow<T extends readonly unknown[]>(promises: T) {
  // Complete concurrent requests before releasing the lock or reporting failure.
  const settled = await Promise.allSettled(promises);
  return settled.map(item => {
    if (item.status === 'rejected') throw item.reason;
    return item.value;
  }) as { -readonly [P in keyof T]: Awaited<T[P]> };
}

