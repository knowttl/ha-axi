export function label(value: any): string {
  return typeof value === "string" ? value : "unknown";
}
