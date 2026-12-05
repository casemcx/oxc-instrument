//! 单文件源码级插桩：将 `crates/oxc-instrument` 暴露给 Node.js（面向 JIT 单文件插桩）。

use napi::{Error, Result};
use napi_derive::napi;

use crate::InstrumentOptions;

/// 单文件插桩输出结果
#[napi(object)]
pub struct InstrumentOutput {
    /// 插桩后的源码字符串
    pub code: String,
    /// 高精度 boundary sourcemap JSON 字符串
    pub map: String,
    /// 该文件使用的覆盖率变量名（如 `cov_1a2b3c4d`）
    pub coverage_var: String,
    /// `FileMeta` JSON 字符串（包含 `statementMap` / `fnMap` / `branchMap` / `blockMap`）
    pub meta: String,
}

/// 对一段 JS/TS 代码执行单文件源码级插桩（不做语法转换，保留原格式与精确 sourcemap）
#[napi]
pub fn instrument(
    code: String,
    filename: String,
    options: Option<InstrumentOptions>,
) -> Result<InstrumentOutput> {
    let options = options.unwrap_or_default().into();
    oxc_instrument::instrument(&code, &filename, &options)
        .map(|o| InstrumentOutput {
            code: o.code,
            map: o.map.to_json_string(),
            coverage_var: o.coverage_var,
            meta: o.meta_json,
        })
        .map_err(Error::from_reason)
}
