export type CommissioningErrorCode =
  | "UNAUTHENTICATED_REQUEST_REFUSED"
  | "UNEXPECTED_CHANGE"
  | "DISPOSABLE_DEVICE_REQUIRED"
  | "INVALID_CONFIG"
  | "TRANSPORT_ERROR"
  | "CASE_FAILED";

export class CommissioningError extends Error {
  readonly code: CommissioningErrorCode;
  readonly details: Readonly<Record<string, unknown>> | undefined;

  constructor(code: CommissioningErrorCode, message: string, details?: Readonly<Record<string, unknown>>) {
    super(`${code}: ${message}`);
    this.name = "CommissioningError";
    this.code = code;
    this.details = details;
  }
}
