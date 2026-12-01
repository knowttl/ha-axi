const REDACTED = "[REDACTED]";
const SECRET_KEY = /token|secret|passw|credential|api_?key|private_?key|authorization|cookie/i;

const PATTERNS: readonly (readonly [RegExp, string])[] = [
  [/-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/g, REDACTED],
  [/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, REDACTED],
  [/\b(Bearer\s+)[\w.~+/=-]+/gi, `$1${REDACTED}`],
  [/\b(AccountKey|SharedAccessSignature)=(?:(\\"|["'])(?:(?!\2)[^\r\n])*\2|[^;\s"'&]+)/gi, `$1=$2${REDACTED}$2`],
  [/((?:[?&]|\\u00(?:26|3f))(?:sig|key|[\w.-]*?(?:signature|token|secret|passw|credential|api_?key|access_?key)[\w.-]*)=)[^&\s"'\\]+/gi, `$1${REDACTED}`],
];

function redactTextFields(text: string): string {
  const field = /(?<!\\)(\\?")([^"\r\n]*?)\1[ \t\r\n]*:[ \t\r\n]*(?=\1)/g;
  const plainValue = /(?:[^"\\\r\n]|\\[^\r\n])*("?)/y;
  const escapedValue = /(?:[^\\\r\n]|\\\\(?:\\[^\r\n]|[^\\\r\n])|\\[^"\\\r\n])*(\\")?/y;
  let result = "";
  let end = 0;
  for (let match = field.exec(text); match !== null; match = field.exec(text)) {
    const [, quote = "", spelling = ""] = match;
    const key = spelling.replace(/\\{1,2}u([\da-f]{4})/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
    if (!SECRET_KEY.test(key)) continue;
    const start = field.lastIndex + quote.length;
    const value = quote === '"' ? plainValue : escapedValue;
    value.lastIndex = start;
    const closing = value.exec(text)?.[1] ?? "";
    result += text.slice(end, start) + REDACTED + closing;
    end = value.lastIndex;
    field.lastIndex = end;
  }
  return result + text.slice(end);
}

export class Redactor {
  readonly #secrets = new Set<string>();

  register(secret: string): void {
    if (secret === "") return;
    this.#secrets.add(secret);
    this.#secrets.add(JSON.stringify(secret).slice(1, -1));
    if (secret.isWellFormed()) this.#secrets.add(encodeURIComponent(secret));
  }

  text(value: string): string {
    return this.#replace(redactTextFields(value));
  }

  output(value: string): string {
    return value.replace(/[^\r\n\u2028\u2029]+/g, (line) => this.#replace(line));
  }

  #replace(value: string): string {
    let result = value;
    for (const secret of [...this.#secrets].sort((a, b) => b.length - a.length)) result = result.split(secret).join(REDACTED);
    for (const [pattern, replacement] of PATTERNS) result = result.replace(pattern, replacement);
    return result;
  }
}

export function redactPayload(value: unknown, redactor: Redactor): unknown {
  if (typeof value === "string") return redactor.text(value);
  if (Array.isArray(value)) return value.map((item) => redactPayload(item, redactor));
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      redactor.text(key),
      SECRET_KEY.test(key) && item !== null ? REDACTED : redactPayload(item, redactor),
    ]),
  );
}
