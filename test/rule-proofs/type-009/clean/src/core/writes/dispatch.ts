import { mutate } from "../transport/mutate.ts";

export const dispatch = (path: string): string => mutate(path);
