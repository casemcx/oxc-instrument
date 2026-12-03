//! napi-rs 原生绑定层：将 `crates/oxc-instrument` 的单文件插桩能力暴露给 Node.js（面向 JIT 单文件插桩）。

use napi::{Error, Result};
use napi_derive::napi;

/// 单文件插桩配置（字段均为可选）
#[napi(object)]
#[derive(Default)]
pub struct InstrumentOptions {
    /// 计数器运行时模块说明符；不传时使用 Istanbul 内联计数（`globalThis.__coverage__`）
    pub runtime: Option<String>,
    /// 运行时模块导出的注册函数名，默认 `"register"`
    pub register_import: Option<String>,
    /// 全局注册函数名（挂在 `globalThis[name]` 上），不生成 import，与 `runtime` 互斥
    pub global_register: Option<String>,
    /// 统计语句覆盖率，默认 true
    pub statements: Option<bool>,
    /// 统计函数覆盖率，默认 true
    pub functions: Option<bool>,
    /// 统计分支覆盖率，默认 true
    pub branches: Option<bool>,
}

impl From<InstrumentOptions> for oxc_instrument::InstrumentOptions {
    fn from(o: InstrumentOptions) -> Self {
        Self {
            runtime: o.runtime,
            register_import: o.register_import,
            global_register: o.global_register,
            statements: o.statements.unwrap_or(true),
            functions: o.functions.unwrap_or(true),
            branches: o.branches.unwrap_or(true),
        }
    }
}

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
