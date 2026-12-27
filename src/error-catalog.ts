import { MoltError } from './client.js';

export { MoltError } from './client.js';

/** Match MoltError and optionally narrow its HTTP status. */
export function isMoltError<Code extends MoltError['status']>(
  error: unknown, status: Code, ...others: Code[]
): error is MoltError & { readonly status: Code };
export function isMoltError(
  error: unknown, ...statuses: MoltError['status'][]
): error is MoltError;
export function isMoltError(
  error: unknown, ...statuses: MoltError['status'][]
): error is MoltError {
  return error instanceof MoltError &&
    (statuses.length === 0 || statuses.includes(error.status));
}
