import { HarnessServiceError } from '../service-error.js';

export type ComputerErrorCode = 'computer-work-not-found' | 'computer-execution-stale'
  | 'computer-input-release-unconfirmed' | 'computer-runtime-format-unsupported' | 'computer-runtime-record-invalid'
  | 'computer-owner-unavailable' | 'computer-request-invalid' | 'computer-driver-unavailable';

/** Initialization failed before any task input was dispatched to this helper. */
export class ComputerDriverStartupError extends Error {
  constructor(readonly desktopId: string, override readonly cause: unknown) {
    super(`Desktop driver could not start: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = 'ComputerDriverStartupError';
  }
}

/** Safe, actionable Computer-domain failures at the authenticated public boundary. */
export class ComputerError extends HarnessServiceError {
  constructor(readonly computerCode: ComputerErrorCode, message: string) {
    super(computerCode === 'computer-work-not-found' ? 'not-found' : computerCode === 'computer-request-invalid' ? 'invalid-params' : 'unavailable', message);
  }
}

/** The original owner confirmed that this attempt did not dispatch input. */
export class ComputerBeforeDispatchError extends HarnessServiceError {
  readonly toolCode: string;

  constructor(error: unknown, code?: HarnessServiceError['harnessCode']) {
    super(code ?? (error instanceof HarnessServiceError ? error.harnessCode : 'unavailable'),
      error instanceof Error ? error.message : String(error));
    this.toolCode = error instanceof ComputerError ? error.computerCode : this.harnessCode;
  }
}

/** The original release callback returned normally with released:false. Its own attempt
 * ended, while the previous physical input owner remains unconfirmed. */
export class ComputerReleaseUnconfirmed extends ComputerError {
  constructor() {
    super('computer-input-release-unconfirmed', 'The original release attempt ended without confirming the previous desktop input release');
  }
}
