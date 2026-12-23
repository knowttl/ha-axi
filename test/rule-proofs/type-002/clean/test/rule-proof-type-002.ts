import type { Effect } from "../src/core/registry/types.ts";

export function describe(effect: Effect): string {
  switch (effect) {
    case "read":
      return "read";
    case "write":
      return "write";
    case "local-write":
      return "local-write";
    default: {
      const unreachable: never = effect;
      return unreachable;
    }
  }
}
