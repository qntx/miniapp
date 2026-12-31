#!/usr/bin/env node
import process from "node:process";

import { runCli } from "./validate/index.ts";

process.exitCode = await runCli(process.argv.slice(2), {
  stdout: (line) => {
    process.stdout.write(line);
  },
  stderr: (line) => {
    process.stderr.write(line);
  },
});
