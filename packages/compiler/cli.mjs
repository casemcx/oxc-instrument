#!/usr/bin/env node

import { runCli } from './index.js'

process.exitCode = runCli(['oxc-instrument-compiler', ...process.argv.slice(2)])
