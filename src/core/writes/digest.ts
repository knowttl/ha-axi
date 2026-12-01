import { createHash } from "node:crypto";
import type { GrantId } from "../registry/types.ts";

export const CONFIRMATION_TTL_SECONDS = 300;
export const STATELESS = "none";

export type DigestInput = {
  readonly grantId: GrantId;
  readonly origin: string;
  readonly normalizedRequest: unknown;
  readonly baseStateHash: string;
};

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("Canonical JSON numbers must be finite");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((item: unknown) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
  if (typeof value === "object") {
    const members = Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`);
    return `{${members.join(",")}}`;
  }
  throw new TypeError(`Canonical JSON cannot encode ${typeof value}`);
}

export const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

export const stateHash = (state: unknown): string => sha256(canonicalJson(state));

export const confirmationToken = (input: DigestInput, issuedAtEpoch: number): string =>
  `${String(issuedAtEpoch)}.${sha256(canonicalJson({ ...input, issuedAtEpoch }))}`;

export function parseToken(token: string): { readonly issuedAtEpoch: number } | undefined {
  const match = /^(\d{1,12})\.[0-9a-f]{64}$/.exec(token);
  return match === null ? undefined : { issuedAtEpoch: Number(match[1]) };
}
