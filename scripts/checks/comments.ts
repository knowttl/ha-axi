import { report, rootArg, scan, sourceFiles } from "./source.ts";

const ALLOWED = /^\/\/ SPDX-License-Identifier: \S+$/;

const root = rootArg(process.argv);
report(
  sourceFiles(root).flatMap((file) =>
    scan(root, file)
      .comments.filter((comment) => !ALLOWED.test(comment.text))
      .map((comment) => `NO_COMMENTS_VIOLATION ${file}:${String(comment.line)} ordinary comments are not allowed`),
  ),
);
