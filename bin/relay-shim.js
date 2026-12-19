#!/usr/bin/env node
import { createShim } from '../src/shim.js';

try {
  const shim = createShim({ argv: process.argv.slice(2) });
  await shim.done;
} catch (error) {
  process.stderr.write(`relay-shim: ${error.message}\n`);
  process.exitCode = 1;
}
