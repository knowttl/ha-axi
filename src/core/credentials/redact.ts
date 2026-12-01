const REDACTED = "[REDACTED]";
const SECRET_KEY = /token|secret|passw|credential|api_?key|private_?key|authorization|cookie/i;

const PATTERNS: readonly (readonly [RegExp, string])[] = [
  [/-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/g, REDACTED],
  [/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, REDACTED],
  [/\b(Bearer\s+)[\w.~+/=-]+/gi, `$1${REDACTED}`],
  [/\b(AccountKey|SharedAccessSignature)=(?:(\\"|["'])(?:(?!\2)[^\r\n])*\2|[^;\s"'&]+)/gi, `$1=$2${REDACTED}$2`],
  [/([?&]sig=)[^&\s"']+/gi, `$1${REDACTED}`],
  [/([?&](?:access_token|token|api_password)=)[^&\s"']+/gi, `$1${REDACTED}`],
];

export class Redactor {
  readonly #secrets = new Set<string>();

  register(secret: string): void {
    if (secret === "") return;
    this.#secrets.add(secret);
    this.#secrets.add(JSON.stringify(secret).slice(1, -1));
    if (secret.isWellFormed()) this.#secrets.add(encodeURIComponent(secret));
  }

  text(value: string): string {
    let result = value;
    for (const secret of [...this.#secrets].sort((a, b) => b.length - a.length)) result = result.split(secret).join(REDACTED);
    for (const [pattern, replacement] of PATTERNS) result = result.replace(pattern, replacement);
    return result;
  }
}

export function redactPayload(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactPayload);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, SECRET_KEY.test(key) && item !== null ? REDACTED : redactPayload(item)]),
  );
}

export function redactJsonPrefix(text: string): string {
  for (const token of text.matchAll(/("(?:[^"\\]|\\.)*")(\s*:)?/gsu)) {
    const [field, literal = "", colon] = token;
    if (colon === undefined) continue;
    let key: unknown;
    try {
      key = JSON.parse(literal);
    } catch {
      return text.slice(0, token.index) + REDACTED;
    }
    if (typeof key === "string" && SECRET_KEY.test(key)) return text.slice(0, token.index) + field + JSON.stringify(REDACTED);
  }
  return text;
}
