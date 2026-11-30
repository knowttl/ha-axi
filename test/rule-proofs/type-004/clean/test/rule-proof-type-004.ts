export function label(value: unknown): string {
  return typeof value === "string" ? value : "unknown";
}
