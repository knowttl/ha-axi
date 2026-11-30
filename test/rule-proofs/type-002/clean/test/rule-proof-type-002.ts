import type { Effect } from "../src/core/registry/types.ts";

export function describe(effect: Effect): string {
  switch (effect) {
    case "read":
      return "read";
    case "write":
      return "write";
    case "passthrough":
      return "passthrough";
    default: {
      const unreachable: never = effect;
      return unreachable;
    }
  }
}
