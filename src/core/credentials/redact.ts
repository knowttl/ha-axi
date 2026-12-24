import { randomBytes } from "node:crypto";
import { unescape as decodePercentEscapes } from "node:querystring";
import { StringDecoder } from "node:string_decoder";

const REDACTED = "[REDACTED]";
const MAX_URL_NESTING = 8;
const ENCODED_SEPARATOR = /%((?:25){0,7})(?:3f|26(?:(?:amp|%(?:\1)23(?:0*38|x0*26))%(?:\1)3b)?)/gi;
const ENCODED_NAME_END = /%(?:25){0,7}(?:3f|26|3d|23)|[&#?=\s"'<>\\]/gi;
const ENCODED_VALUE_END = /%(?:25){0,7}(?:26|23)|[&#\s"'<>\\]/gi;
const SECRET_KEY = /token|secret|passw|credential|api_?key|private_?key|authorization|cookie|webhook_?id|auth_?header|auth_?sig|encryption_?key|session_?(?:id|key)$|(?:^|_)psk(?:_?key)?$/i;
const EXPIRY_KEY = /_expir(?:y|es(?:_(?:in|at))?|ation)$/i;
const SESSION_KEY = /^session$/i;
const METRIC_KEY = /^(?:has|is|num|max|min)_|_(?:count|length|limit|size|total|max|min|expires?|at|ttl|enabled|set)$/i;
const OWN_SECRET_KEY = /(?:access|refresh)_?token|private_?key|authorization|cookie|auth_?header|session_?(?:id|key)$/i;
const MIN_ENCODED_LENGTH = 8;
export const SECRETS_HINT = "Set showSecrets: true in the profile, or HA_AXI_SHOW_SECRETS=true for the environment profile, to show secrets that Home Assistant returns";
const TOKEN_LIKE = /^[\w.~+/=-]{16,}$/;
const SECRET_QUERY_KEY = /^(?:sig|key)$|signature|auth_?sig|token|secret|passw|credential|api_?key|access_?key/i;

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
    if (alreadyHidden(text.slice(start, valueEnd))) continue;
    result += text.slice(end, start) + REDACTED;
    end = valueEnd;
  }
  return result + text.slice(end);
}

const alreadyHidden = (value: string): boolean => {
  const bare = value.length > 1 && (value[0] === '"' || value[0] === "'") && value.at(-1) === value[0] ? value.slice(1, -1) : value;
  return bare === REDACTED;
};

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
    if (alreadyHidden(text.slice(start, valueEnd))) continue;
    result += text.slice(end, start) + REDACTED;
    end = valueEnd;
  }
  return result + text.slice(end);
}

type Hide = (key: string, value: unknown) => string | undefined;

function redactTextFields(text: string, hide: Hide): string {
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
    const replacement = hide(key, text.slice(start, value.lastIndex - closing.length).replace(/(?<!\\)\\+(?:\/|u002f)/gi, "/"));
    if (replacement === undefined) continue;
    result += text.slice(end, start) + replacement + closing;
    end = value.lastIndex;
    field.lastIndex = end;
  }
  return result + text.slice(end);
}

function encodedCores(secret: string): string[] {
  const bytes = Buffer.from(secret, "utf8");
  return [0, 1, 2].flatMap((offset) => {
    const encoded = Buffer.concat([Buffer.alloc(offset), bytes]).toString("base64");
    const core = encoded.slice(Math.ceil((offset * 8) / 6), Math.floor(((offset + bytes.length) * 8) / 6));
    return core.length < MIN_ENCODED_LENGTH ? [] : [core, core.replaceAll("+", "-").replaceAll("/", "_"), encodeURIComponent(core), core.replaceAll("/", "\\/")];
  });
}

function addSecretVariants(target: Set<string>, secret: string, encoded: boolean): void {
  if (secret === "") return;
  for (const form of [secret, JSON.stringify(secret).slice(1, -1)]) target.add(form).add(form.replaceAll("/", "\\/"));
  if (secret.isWellFormed()) {
    const encoded = encodeURIComponent(secret);
    target.add(encoded);
    target.add(encoded.replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`));
  }
  if (encoded && secret.length >= MIN_ENCODED_LENGTH) for (const core of encodedCores(secret)) target.add(core);
}

type Form = { readonly text: string; readonly anyCase: ReadonlySet<number>; readonly anchor: string; readonly offset: number };

function anyCasePositions(text: string): Set<number> {
  const anyCase = new Set<number>();
  for (const { index } of text.matchAll(/%[\da-f]{2}/gi)) {
    for (const at of [index + 1, index + 2]) if (/[a-f]/i.test(text[at] ?? "")) anyCase.add(at);
  }
  return anyCase;
}

function formSource(text: string): string {
  const anyCase = anyCasePositions(text);
  let source = "";
  for (let index = 0; index < text.length; index++) {
    const character = text[index] ?? "";
    source += anyCase.has(index) ? `[${character.toLowerCase()}${character.toUpperCase()}]` : character.replace(/[.*+?^${}()|[\]\\/-]/, "\\$&");
  }
  return source;
}

function compileForm(text: string, forms: Map<string, Form>): Form {
  const known = forms.get(text);
  if (known !== undefined) return known;
  const anyCase = anyCasePositions(text);
  let offset = 0;
  let length = 0;
  for (let start = 0, at = 0; at <= text.length; at++) {
    if (at < text.length && !anyCase.has(at)) continue;
    if (at - start > length) {
      offset = start;
      length = at - start;
    }
    start = at + 1;
  }
  const form = { text, anyCase, anchor: text.slice(offset, offset + length), offset };
  forms.set(text, form);
  return form;
}

function formAt(text: string, at: number, form: Form): boolean {
  if (at < 0 || at + form.text.length > text.length) return false;
  for (let index = 0; index < form.text.length; index++) {
    const found = text[at + index] ?? "";
    const wanted = form.text[index] ?? "";
    if (found !== wanted && !(form.anyCase.has(index) && found.toLowerCase() === wanted.toLowerCase())) return false;
  }
  return true;
}

function replaceForm(text: string, secret: string, forms: Map<string, Form>): string {
  if (!secret.includes("%")) return text.split(secret).join(REDACTED);
  const form = compileForm(secret, forms);
  let result = "";
  let from = 0;
  for (let at = text.indexOf(form.anchor, form.offset); at !== -1; at = text.indexOf(form.anchor, at + 1)) {
    const start = at - form.offset;
    if (start < from || !formAt(text, start, form)) continue;
    result += text.slice(from, start) + REDACTED;
    from = start + secret.length;
  }
  return result + text.slice(from);
}

const byLength = (values: Iterable<string>): string[] => [...values].sort((a, b) => b.length - a.length);

export class Redactor {
  readonly #secrets = new Set<string>();
  readonly #shortSecrets = new Set<string>();
  readonly #marker = `[REDACTED ${randomBytes(8).toString("hex")}]`;
  readonly #placeholders = new Set(["[SECRET default]"]);
  readonly #forms = new Map<string, Form>();
  #sorted: { readonly long: string[]; readonly all: string[]; readonly any: RegExp | undefined } | undefined;
  #passes = 0;
  #shown = false;
  #notice = true;
  #hiding = false;

  placeholder(text: string): string {
    this.#placeholders.add(text);
    return text;
  }

  isPlaceholder(value: unknown): value is string {
    return typeof value === "string" && this.#placeholders.has(value);
  }

  register(secret: string): void {
    addSecretVariants(this.#secrets, secret, true);
    this.#sorted = undefined;
  }

  registerShort(secret: string): void {
    addSecretVariants(this.#shortSecrets, secret, false);
    this.#sorted = undefined;
  }

  configure({ showSecrets, hosted }: { readonly showSecrets: boolean | undefined; readonly hosted: boolean }): void {
    this.#shown = showSecrets === true;
    this.#notice = !hosted || showSecrets !== undefined;
  }

  hiding<T>(render: () => T): T {
    this.#hiding = true;
    try {
      return render();
    } finally {
      this.#hiding = false;
    }
  }

  readonly hide: Hide = (key, value) => {
    if (!holdsSecret(key, value) || (this.#notice && (EXPIRY_KEY.test(key) || (typeof value === "number" && METRIC_KEY.test(key))))) return undefined;
    if (OWN_SECRET_KEY.test(key) || SESSION_KEY.test(key) || this.#hiding) return REDACTED;
    if (typeof value === "string" && this.#holdsKnown(value)) return REDACTED;
    if (this.#shown) return undefined;
    return value === null || value === "" || (typeof value === "object" && Object.keys(value).length === 0) ? REDACTED : this.#marker;
  };

  settle(value: Readonly<Record<string, unknown>>): { readonly value: Record<string, unknown>; readonly hidden: boolean } {
    const found = { hidden: false };
    const walk = (item: unknown): unknown => {
      if (typeof item === "string") {
        if (!item.includes(this.#marker)) return item;
        found.hidden = true;
        return item.replaceAll(this.#marker, REDACTED);
      }
      if (Array.isArray(item)) return item.map(walk);
      if (typeof item !== "object" || item === null) return item;
      return Object.fromEntries(Object.entries(item).map(([key, entry]) => [walk(key), walk(entry)]));
    };
    const settled = Object.fromEntries(Object.entries(value).map(([key, entry]) => [this.settleText(key), walk(entry)]));
    return { value: settled, hidden: found.hidden && this.#notice };
  }

  settleText(value: string): string {
    return value.replaceAll(this.#marker, REDACTED);
  }

  get replacementPasses(): number {
    return this.#passes;
  }

  printedBytes(text: string): number {
    return Buffer.byteLength(text.replaceAll(this.#marker, REDACTED), "utf8");
  }

  cut(text: string, maxBytes: number): string {
    let budget = maxBytes;
    let result = "";
    for (const [index, piece] of text.split(this.#marker).entries()) {
      if (index > 0) {
        if (budget < REDACTED.length) return result;
        result += this.#marker;
        budget -= REDACTED.length;
      }
      if (Buffer.byteLength(piece, "utf8") <= budget) {
        result += piece;
        budget -= Buffer.byteLength(piece, "utf8");
        continue;
      }
      const head = new StringDecoder("utf8").write(Buffer.from(piece, "utf8").subarray(0, budget));
      for (let at = Math.max(0, head.length - REDACTED.length + 1); at < head.length; at++) {
        if (piece.startsWith(REDACTED, at)) return result + head.slice(0, at);
      }
      return result + head;
    }
    return result;
  }

  text(value: string): string {
    return this.#replace(redactTextFields(value, this.hide), false);
  }

  untrustedText(value: string): string {
    return this.#replace(redactTextFields(value, this.hide), true);
  }

  output(value: string): string {
    return value.replace(/[^\r\n\u2028\u2029]+/g, (line) => this.#replace(line, false));
  }

  #compiled(): { readonly long: string[]; readonly all: string[]; readonly any: RegExp | undefined } {
    if (this.#sorted !== undefined) return this.#sorted;
    const all = byLength([...this.#secrets, ...this.#shortSecrets]);
    this.#sorted = { long: byLength(this.#secrets), all, any: all.length === 0 ? undefined : new RegExp(all.map(formSource).join("|")) };
    return this.#sorted;
  }

  #holdsKnown(value: string): boolean {
    return this.#compiled().any?.test(value) === true || this.#patterns(value) !== value;
  }

  #replace(value: string, includeShort: boolean): string {
    const sorted = this.#compiled();
    this.#passes++;
    let result = value;
    for (const secret of includeShort ? sorted.all : sorted.long) result = replaceForm(result, secret, this.#forms);
    return this.#patterns(result);
  }

  #patterns(value: string): string {
    let result = redactJwts(redactPemBlocks(value));
    for (const [pattern, replacement] of PATTERNS) result = result.replace(pattern, replacement);
    return redactEncodedQueryValues(redactQueryValues(result));
  }
}

export const isSecretKey = (key: string): boolean => SECRET_KEY.test(key);

export function redactPayload(value: unknown, redactor: Redactor, includeShort = false): unknown {
  if (typeof value === "string") return includeShort ? redactor.untrustedText(value) : redactor.text(value);
  if (Array.isArray(value)) return value.map((item) => redactPayload(item, redactor, includeShort));
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => {
      const replacement = item !== null && typeof item !== "boolean" && !redactor.isPlaceholder(item) ? redactor.hide(key, item) : undefined;
      return [includeShort ? redactor.untrustedText(key) : redactor.text(key), replacement ?? redactPayload(item, redactor, includeShort)];
    }),
  );
}
