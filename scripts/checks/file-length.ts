import { report, rootArg, scan, sourceFiles } from "./source.ts";

const MAX_CODE_LINES = 1000;

const root = rootArg(process.argv);
report(
  sourceFiles(root).flatMap((file) => {
    const { codeLines } = scan(root, file);
    return codeLines > MAX_CODE_LINES
      ? [`FILE_TOO_LONG ${file} has ${String(codeLines)} code lines (max ${String(MAX_CODE_LINES)})`]
      : [];
  }),
);
