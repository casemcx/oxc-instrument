#!/usr/bin/env node
// 命令行入口：参数解析与执行全部由 Rust 侧 runCli 完成
import { runCli } from '../binding.js'

process.exitCode = runCli(['oxc-instrument-compiler', ...process.argv.slice(2)])
