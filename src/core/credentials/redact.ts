import { unescape as decodePercentEscapes } from "node:querystring";

const REDACTED = "[REDACTED]";
const MAX_URL_NESTING = 8;
const ENCODED_SEPARATOR = /%((?:25){0,7})(?:3f|26(?:(?:amp|%(?:\1)23(?:0*38|x0*26))%(?:\1)3b)?)/gi;
const ENCODED_NAME_END = /%(?:25){0,7}(?:3f|26|3d|23)|[&#?=\s"'<>\\]/gi;
const ENCODED_VALUE_END = /%(?:25){0,7}(?:26|23)|[&#\s"'<>\\]/gi;
const SECRET_KEY = /token|secret|passw|credential|api_?key|private_?key|authorization|cookie|webhook_?id|auth_?header|encryption_?key|session_?(?:id|key)$|(?:^|_)psk$/i;
const SESSION_KEY = /^session$/i;
const TOKEN_LIKE = /^[\w.~+/=-]{16,}$/;
const SECRET_QUERY_KEY = /^(?:sig|key)$|signature|token|secret|passw|credential|api_?key|access_?key/i;

const PATTERNS: readonly (readonly [RegExp, string])[] = [
  [/\b(Bearer\s+)[\w.~+/=-]+/gi, `$1${REDACTED}`],
  [/(:(?:\\?\/){2}[^\s/@:"'\\]*):[^\s/"'\\]+@/g, `$1:${REDACTED}@`],
  [/\b(AccountKey|SharedAccessSignature)=(?:(\\"|["'])(?:(?!\2)[^\r\n])*\2|[^;\s"'&]+)/gi, `$1=$2${REDACTED}$2`],
];

const holdsSecret = (key: string, value: unknown): boolean =>
  SECRET_KEY.test(key) || (SESSION_KEY.test(key) && typeof value === "string" && TOKEN_LIKE.test(value));

function redactPemBlocks(text: string): string {
  const begin = /-----BEGIN [A-Z0-9 ]+-----/g;
  const close = /-----END [A-Z0-9 ]+-----/g;
  let result = "";
  let end = 0;
  for (let match = begin.exec(text); match !== null; match = begin.exec(text)) {
    close.lastIndex = begin.lastIndex;
    if (!close.test(text)) break;
    result += text.slice(end, match.index) + REDACTED;
    end = begin.lastIndex = close.lastIndex;
  }
  return result + text.slice(end);
}

function redactJwts(text: string): string {
  return text.replace(/\beyJ[\w-]+(\.[\w-]+\.[\w-]+)?/g, (run, rest?: string) => (rest === undefined ? run : REDACTED));
}

function redactQueryValues(text: string): string {
  const parameter = /(?:\?|\\u003f|(?:&|\\u0026)(?:amp;|#0*38;|#x0*26;)?)((?:[^&#?=\s"'<>\\]|\\(?:[\\/]|u(?!(?:000[9a-d]|002[02367]|003[c-f]|00a0|1680|200[\da]|202[89f]|205f|3000|feff))[\da-f]{4}))+)(=|\\u003d)?/gi;
  const valuePart = /[^&#\s"'<>\\]+|&#(?!0*38;)\d+;|&#x(?!0*26;)[\da-f]+;|\\+(?:\/|u(?!(?:000[9a-d]|002[02367]|003[ce]|00a0|1680|200[\da]|202[89f]|205f|3000|feff))[\da-f]{4})/iy;
  let result = "";
  let end = 0;
  for (let match = parameter.exec(text); match !== null; match = parameter.exec(text)) {
    if (match[2] === undefined) {
      // Another escaped separator can only follow at the end of this name.
      parameter.lastIndex = Math.max(match.index + 1, parameter.lastIndex - "\\u0026".length);
      continue;
    }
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

function nextMatch(pattern: RegExp, text: string, from: number): { readonly index: number; readonly match: string } {
  pattern.lastIndex = from;
  const found = pattern.exec(text);
  return found === null ? { index: text.length, match: "" } : { index: found.index, match: found[0] };
}

function redactEncodedQueryValues(text: string): string {
  const separator = new RegExp(ENCODED_SEPARATOR);
  let result = "";
  let end = 0;
  for (let match = separator.exec(text); match !== null; match = separator.exec(text)) {
    const nameStart = separator.lastIndex;
    const nameEnd = nextMatch(ENCODED_NAME_END, text, nameStart);
    if (nameEnd.index === nameStart || nameEnd.match.toLowerCase() !== `%${match[1] ?? ""}3d`) continue;
    let name = text.slice(nameStart, nameEnd.index);
    for (let depth = 0; depth <= MAX_URL_NESTING && name.includes("%"); depth++) {
      const decoded = decodePercentEscapes(name);
      if (decoded === name) break;
      name = decoded;
    }
    if (!SECRET_QUERY_KEY.test(name)) continue;
    const start = nameEnd.index + nameEnd.match.length;
    const valueEnd = nextMatch(ENCODED_VALUE_END, text, start).index;
    if (valueEnd === start) continue;
    separator.lastIndex = valueEnd;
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
    if (!SECRET_KEY.test(key) && !SESSION_KEY.test(key)) continue;
    const start = field.lastIndex + quote.length;
    const value = quote === '"' ? plainValue : escapedValue;
    value.lastIndex = start;
    const closing = value.exec(text)?.[1] ?? "";
    if (!holdsSecret(key, text.slice(start, value.lastIndex - closing.length).replace(/(?<!\\)\\+(?:\/|u002f)/gi, "/"))) continue;
    result += text.slice(end, start) + REDACTED + closing;
    end = value.lastIndex;
    field.lastIndex = end;
  }
  return result + text.slice(end);
}

function addSecretVariants(target: Set<string>, secret: string): void {
  if (secret === "") return;
  target.add(secret);
  target.add(JSON.stringify(secret).slice(1, -1));
  if (secret.isWellFormed()) target.add(encodeURIComponent(secret));
}

export class Redactor {
  readonly #secrets = new Set<string>();
  readonly #shortSecrets = new Set<string>();

  register(secret: string): void {
    addSecretVariants(this.#secrets, secret);
  }

  registerShort(secret: string): void {
    addSecretVariants(this.#shortSecrets, secret);
  }

  text(value: string): string {
    return this.#replace(redactTextFields(value), false);
  }

  untrustedText(value: string): string {
    return this.#replace(redactTextFields(value), true);
  }

  output(value: string): string {
    return value.replace(/[^\r\n\u2028\u2029]+/g, (line) => this.#replace(line, false));
  }

  #replace(value: string, includeShort: boolean): string {
    let result = value;
    const secrets = includeShort ? [...this.#secrets, ...this.#shortSecrets] : [...this.#secrets];
    for (const secret of secrets.sort((a, b) => b.length - a.length)) result = result.split(secret).join(REDACTED);
    result = redactJwts(redactPemBlocks(result));
    for (const [pattern, replacement] of PATTERNS) result = result.replace(pattern, replacement);
    return redactEncodedQueryValues(redactQueryValues(result));
  }
}

export const isSecretKey = (key: string): boolean => SECRET_KEY.test(key);
const isSecretPlaceholder = (value: unknown): value is string =>
  typeof value === "string" && value.startsWith("[SECRET ") && value.endsWith("]");

export function redactPayload(value: unknown, redactor: Redactor, includeShort = false): unknown {
  if (typeof value === "string") return includeShort ? redactor.untrustedText(value) : redactor.text(value);
  if (Array.isArray(value)) return value.map((item) => redactPayload(item, redactor, includeShort));
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      includeShort ? redactor.untrustedText(key) : redactor.text(key),
      holdsSecret(key, item) && item !== null && typeof item !== "boolean" && !isSecretPlaceholder(item)
        ? REDACTED
        : redactPayload(item, redactor, includeShort),
    ]),
  );
}
