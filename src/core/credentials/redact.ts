import { unescape as decodePercentEscapes } from "node:querystring";

const REDACTED = "[REDACTED]";
const SECRET_KEY = /token|secret|passw|credential|api_?key|private_?key|authorization|cookie/i;
const SECRET_QUERY_KEY = /^(?:sig|key)$|signature|token|secret|passw|credential|api_?key|access_?key/i;

const PATTERNS: readonly (readonly [RegExp, string])[] = [
  [/-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/g, REDACTED],
  [/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, REDACTED],
  [/\b(Bearer\s+)[\w.~+/=-]+/gi, `$1${REDACTED}`],
  [/\b(AccountKey|SharedAccessSignature)=(?:(\\"|["'])(?:(?!\2)[^\r\n])*\2|[^;\s"'&]+)/gi, `$1=$2${REDACTED}$2`],
];

function redactQueryValues(text: string): string {
  const parameter = /(?:\?|\\u003f|(?:&|\\u0026)(?:amp;|#0*38;|#x0*26;)?)((?:[^&#?=\s"'<>\\]|\\(?:[\\/]|u(?!(?:000[9a-d]|002[02367]|003[c-f]|00a0|1680|200[\da]|202[89f]|205f|3000|feff))[\da-f]{4}))+)(?:=|\\u003d)/gi;
  const valuePart = /[^&#\s"'<>\\]+|&#(?!0*38;)\d+;|&#x(?!0*26;)[\da-f]+;|\\+(?:\/|u(?!(?:000[9a-d]|002[02367]|003[ce]|00a0|1680|200[\da]|202[89f]|205f|3000|feff))[\da-f]{4})/iy;
  let result = "";
  let end = 0;
  for (let match = parameter.exec(text); match !== null; match = parameter.exec(text)) {
    const name = (match[1] ?? "").replace(/\\u([\da-f]{4})/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
    if (!SECRET_QUERY_KEY.test(decodePercentEscapes(name))) continue;
    const start = parameter.lastIndex;
    let valueEnd = start;
    valuePart.lastIndex = start;
    while (valuePart.test(text)) valueEnd = valuePart.lastIndex;
    if (valueEnd === start) continue;
    parameter.lastIndex = valueEnd;
    if (REDACTED.startsWith(text.slice(start, valueEnd))) continue;
    result += text.slice(end, start) + REDACTED;
    end = valueEnd;
  }
  return result + text.slice(end);
}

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
    return redactQueryValues(result);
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
