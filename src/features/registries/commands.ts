import type { Handler } from "../../core/output/command.ts";
import { KINDS } from "./kinds.ts";
import { resource } from "./resource.ts";

export const handlers: Readonly<Record<string, Handler>> = Object.fromEntries(KINDS.flatMap((kind) => Object.entries(resource(kind))));
