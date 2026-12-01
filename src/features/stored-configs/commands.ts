import type { Handler } from "../../core/output/command.ts";
import { resource } from "./resource.ts";

export const handlers: Readonly<Record<string, Handler>> = {
  ...resource({
    group: "scripts",
    noun: "script",
    pattern: /^[a-z0-9_]+$/,
    idRule: "a script object ID of lowercase letters, digits or _, such as morning_routine",
    storesId: false,
    lastTriggered: true,
    listHelp: "a YAML script returns NOT_EDITABLE",
    configId: (state) => state.entity_id.slice("script.".length),
  }),
  ...resource({
    group: "scenes",
    noun: "scene",
    pattern: /^[A-Za-z0-9_-]+$/,
    idRule: "a scene config ID of letters, digits, _ or -, such as 1700000000002",
    storesId: true,
    lastTriggered: false,
    listHelp: "a scene with a null id is defined in YAML",
    configId: (state) => (typeof state.attributes["id"] === "string" ? state.attributes["id"] : null),
  }),
};
