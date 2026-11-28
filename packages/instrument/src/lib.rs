mod compile;
mod instrument;

use napi::{Error, Result};
use napi_derive::napi;

#[napi(object)]
#[derive(Default)]
pub struct InstrumentOptions {
    /// 计数器运行时模块说明符；不传时使用 istanbul 内联计数（`globalThis.__coverage__`）
    pub runtime: Option<String>,
    /// 运行时模块导出的注册函数名，默认 `"register"`
    pub register_import: Option<String>,
    /// 全局注册函数名（挂在 `globalThis[name]` 上），不生成 import
    pub global_register: Option<String>,
    /// 统计语句，默认 true
    pub statements: Option<bool>,
    /// 统计函数，默认 true
    pub functions: Option<bool>,
    /// 统计分支，默认 true
    pub branches: Option<bool>,
}

impl From<InstrumentOptions> for instrument::InstrumentOptions {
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

#[napi(object)]
pub struct InstrumentOutput {
    pub code: String,
    /// sourcemap JSON 字符串
    pub map: String,
    /// 该文件使用的覆盖率变量名
    pub coverage_var: String,
    /// `FileMeta` JSON 字符串
    pub meta: String,
}

/// 对一段 JS/TS 代码插桩（不做语法转换）
#[napi]
pub fn instrument(
    code: String,
    filename: String,
    options: Option<InstrumentOptions>,
) -> Result<InstrumentOutput> {
    let options = options.unwrap_or_default().into();
    instrument::instrument(&code, &filename, &options)
        .map(|o| InstrumentOutput {
            code: o.code,
            map: o.map.to_json_string(),
            coverage_var: o.coverage_var,
            meta: o.meta,
        })
        .map_err(Error::from_reason)
}

#[napi(object)]
#[derive(Default)]
pub struct CompileOptions {
    /// 插桩选项；不传表示只编译不插桩
    pub instrument: Option<InstrumentOptions>,
    /// 如 `es2020` / `es2022` / `esnext`
    pub target: Option<String>,
    /// `preserve` | `classic` | `automatic`，默认 `automatic`
    pub jsx: Option<String>,
    pub jsx_development: Option<bool>,
    pub jsx_import_source: Option<String>,
    pub jsx_factory: Option<String>,
    pub jsx_fragment_factory: Option<String>,
    pub experimental_decorators: Option<bool>,
    pub emit_decorator_metadata: Option<bool>,
    /// 默认 true
    pub use_define_for_class_fields: Option<bool>,
    pub verbatim_module_syntax: Option<bool>,
    pub rewrite_relative_import_extensions: Option<bool>,
    pub source_map: Option<bool>,
    /// 导入说明符改写表（原说明符 -> 新说明符）
    pub import_map: Option<std::collections::HashMap<String, String>>,
}

#[napi(object)]
pub struct CompileOutput {
    pub code: String,
    /// sourcemap JSON 字符串（`sourceMap: true` 时返回）
    pub map: Option<String>,
    /// `FileMeta` JSON 字符串（开启插桩时返回）
    pub meta: Option<String>,
    /// 覆盖率变量名（开启插桩时返回）
    pub coverage_var: Option<String>,
}

/// 将 JS/TS 编译为 ESM JS，可选同时插桩
#[napi]
pub fn compile(
    code: String,
    filename: String,
    options: Option<CompileOptions>,
) -> Result<CompileOutput> {
    let o = options.unwrap_or_default();
    let jsx = match o.jsx.as_deref() {
        None | Some("automatic") => compile::Jsx::Automatic,
        Some("classic") => compile::Jsx::Classic,
        Some("preserve") => compile::Jsx::Preserve,
        Some(other) => return Err(Error::from_reason(format!("unknown jsx mode: {other}"))),
    };
    let options = compile::CompileOptions {
        instrument: o.instrument.map(Into::into),
        target: o.target,
        jsx,
        jsx_development: o.jsx_development.unwrap_or(false),
        jsx_import_source: o.jsx_import_source,
        jsx_factory: o.jsx_factory,
        jsx_fragment_factory: o.jsx_fragment_factory,
        experimental_decorators: o.experimental_decorators.unwrap_or(false),
        emit_decorator_metadata: o.emit_decorator_metadata.unwrap_or(false),
        use_define_for_class_fields: o.use_define_for_class_fields.unwrap_or(true),
        verbatim_module_syntax: o.verbatim_module_syntax.unwrap_or(false),
        rewrite_relative_import_extensions: o.rewrite_relative_import_extensions.unwrap_or(false),
        source_map: o.source_map.unwrap_or(false),
        import_map: o.import_map.unwrap_or_default(),
    };
    compile::compile(&code, &filename, &options)
        .map(|o| CompileOutput {
            code: o.code,
            map: o.map,
            meta: o.meta,
            coverage_var: o.coverage_var,
        })
        .map_err(Error::from_reason)
}
