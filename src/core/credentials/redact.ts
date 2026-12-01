import { unescape as decodePercentEscapes } from "node:querystring";

const REDACTED = "[REDACTED]";
const MAX_URL_NESTING = 8;
const ENCODED_SEPARATOR = /%((?:25){0,7})(?:3f|26(?:(?:amp|%(?:\1)23(?:0*38|x0*26))%(?:\1)3b)?)/gi;
const ENCODED_NAME_END = /%(?:25){0,7}(?:3f|26|3d|23)|[&#?=\s"'<>\\]/gi;
const ENCODED_VALUE_END = /%(?:25){0,7}(?:26|23)|[&#\s"'<>\\]/gi;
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
    for (let depth = 0; depth <= MAX_URL_NESTING && name.includes("%"); depth++) name = decodePercentEscapes(name);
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
  const field = /(?<!\\)(?:"((?:[^"\\\r\n]|\\[^\r\n])*)"|\\"((?:[^\\\r\n]|\\\\(?:\\[^\r\n]|[^\\\r\n])|\\[^"\\\r\n])*)\\")[ \t\r\n]*:[ \t\r\n]*/g;
  const plainValue = /(?:[^"\\\r\n]|\\[^\r\n])*("?)/y;
  const escapedValue = /(?:[^\\\r\n]|\\\\(?:\\[^\r\n]|[^\\\r\n])|\\[^"\\\r\n])*(\\")?/y;
  const scalarValue = /(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)(?=$|[ \t\r\n,}\]])/y;
  let result = "";
  let end = 0;
  for (let match = field.exec(text); match !== null; match = field.exec(text)) {
    const [, plain, escaped] = match;
    const quote = plain === undefined ? '\\"' : '"';
    const spelling = plain ?? escaped ?? "";
    const key = spelling.replace(/\\{1,2}u([\da-f]{4})/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
    if (!SECRET_KEY.test(key)) {
      field.lastIndex = match.index + quote.length + spelling.length;
      continue;
    }
    if (!text.startsWith(quote, field.lastIndex)) {
      scalarValue.lastIndex = field.lastIndex;
      if (!scalarValue.test(text)) continue;
      result += text.slice(end, field.lastIndex) + quote + REDACTED + quote;
      end = scalarValue.lastIndex;
      field.lastIndex = end;
      continue;
    }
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

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function normalizeJsonText(text: string): string {
  return text.replace(/"(?:[^"\\]|\\[\s\S])*"|[ \t\r\n]+/g, (token) =>
    token.startsWith('"') ? (JSON.stringify(parseJson(token)) ?? token) : "",
  );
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
    const text = this.#replace(redactTextFields(value));
    if (!/^[ \t\r\n]*[[{]/.test(value)) return text;
    const json = parseJson(value);
    if (json === undefined) return text;
    const structured = JSON.stringify(redactPayload(json, this, true));
    if (text === structured || normalizeJsonText(text) === structured) return text;
    return this.#replace(structured);
  }

  output(value: string): string {
    return value.replace(/[^\r\n\u2028\u2029]+/g, (line) => this.#replace(line));
  }

  #replace(value: string): string {
    let result = value;
    for (const secret of [...this.#secrets].sort((a, b) => b.length - a.length)) result = result.split(secret).join(REDACTED);
    for (const [pattern, replacement] of PATTERNS) result = result.replace(pattern, replacement);
    return redactEncodedQueryValues(redactQueryValues(result));
  }
}

export function redactPayload(value: unknown, redactor: Redactor, maskNull = false): unknown {
  if (typeof value === "string") return redactor.text(value);
  if (Array.isArray(value)) return value.map((item) => redactPayload(item, redactor, maskNull));
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      redactor.text(key),
      SECRET_KEY.test(key) && (maskNull || item !== null) ? REDACTED : redactPayload(item, redactor, maskNull),
    ]),
  );
}
