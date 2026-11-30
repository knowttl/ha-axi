import { mutate } from "../../core/transport/mutate.ts";

export const leak = (path: string): string => mutate(path);
