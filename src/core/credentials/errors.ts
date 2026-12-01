const EXIT_CODES = {
  INVALID_ARGUMENT: 2,
  CONFIG_INVALID: 2,
  CONFIG_INSECURE: 2,
  PROFILE_REQUIRED: 2,
  PROFILE_AMBIGUOUS: 2,
  PROFILE_NOT_FOUND: 2,
  AUTH_REQUIRED: 3,
  AUTH_FAILED: 3,
  FORBIDDEN: 3,
  WRITE_DISABLED: 4,
  CONFIRMATION_REQUIRED: 4,
  CONFIRMATION_MISMATCH: 4,
  CONFIRMATION_EXPIRED: 4,
  STRATEGY_OVERWRITE_REFUSED: 4,
  NOT_FOUND: 5,
  NOT_EDITABLE: 5,
  ALREADY_EXISTS: 5,
  INVALID_RESPONSE: 6,
  READBACK_MISMATCH: 6,
  UPSTREAM_ERROR: 6,
  UPSTREAM_UNREACHABLE: 6,
  UPSTREAM_TIMEOUT: 6,
  UNKNOWN_OUTCOME: 7,
} as const;

export type ErrorCode = keyof typeof EXIT_CODES;

export const isErrorCode = (value: string): value is ErrorCode => Object.hasOwn(EXIT_CODES, value);

export class AxiError extends Error {
  readonly code: ErrorCode;
  readonly help: readonly string[];

  constructor(code: ErrorCode, message: string, help: readonly string[] = []) {
    super(message);
    this.code = code;
    this.help = help;
  }

  get exitCode(): number {
    return EXIT_CODES[this.code];
  }
}

export function errnoCode(error: unknown): string | undefined {
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
}
