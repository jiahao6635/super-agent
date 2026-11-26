export type UserErrorCode =
  | 'not_found'
  | 'invalid_state'
  | 'unauthorized'
  | 'policy_mismatch'
  | 'followup_owned'
  | 'handback_refused'
  | 'already_stopped'
  | 'paused'
  | 'validation_failed';

/**
 * Structured refusal raised by the domain Engine when a command violates
 * authorization, lifecycle, or validation invariants.
 */
export class UserError extends Error {
  readonly code: UserErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: UserErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'UserError';
    this.code = code;
    this.details = details;
  }
}
