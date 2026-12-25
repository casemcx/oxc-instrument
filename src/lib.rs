//! napi-rs 原生绑定层（单一 `.node` 产物）：
//!
//! - [`instrument`]：`crates/oxc-instrument` 单文件源码级插桩（面向 Node.js JIT 插桩）
//! - [`compiler`]：`crates/oxc-instrument-compiler` 单次解析编译 + `rayon` 多核并行项目构建 + 内置 CLI

use napi_derive::napi;

mod compiler;
mod instrument;

/// 插桩配置（字段均为可选），单文件插桩、单文件编译与项目构建共用
#[napi(object)]
#[derive(Clone, Default)]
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
    /// 当前代码到原始源码的 sourcemap JSON；传入后 FileMeta 坐标映射回 filename
    pub input_source_map: Option<String>,
    /// 写入 FileMeta.path 与覆盖率键的路径；默认使用 filename
    pub coverage_path: Option<String>,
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
            input_source_map: o.input_source_map,
            coverage_path: o.coverage_path,
        }
    }
}
