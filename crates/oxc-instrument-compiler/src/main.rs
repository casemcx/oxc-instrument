//! 纯 Rust 原生 CLI 入口，核心逻辑位于 `oxc_instrument_compiler::cli`。

use std::process::ExitCode;

fn main() -> ExitCode {
    let code = oxc_instrument_compiler::cli::run_cli(std::env::args());
    ExitCode::from(u8::try_from(code).unwrap_or(1))
}
