//! napi-rs 导出层：将 Rust 侧的插桩与单文件编译能力暴露给 JS / WASM 宿主调用。

mod compile;
mod instrument;

use napi::{Error, Result};
use napi_derive::napi;

/// 暴露给 JS 侧的插桩配置（字段均为可选，由 `From` 转换为内部默认值）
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

/// 暴露给 JS 侧的插桩输出结果
#[napi(object)]
pub struct InstrumentOutput {
    /// 插桩后的源码字符串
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

/// 暴露给 JS 侧的单文件编译配置
#[napi(object)]
#[derive(Default)]
pub struct CompileOptions {
    /// 插桩选项；不传表示只编译不插桩
    pub instrument: Option<InstrumentOptions>,
    /// 目标 ECMAScript 版本，如 `es2020` / `es2022` / `esnext`
    pub target: Option<String>,
    /// JSX 转换模式：`preserve` | `classic` | `automatic`，默认 `automatic`
    pub jsx: Option<String>,
    /// 是否启用 JSX development 运行时（对应 `react-jsxdev`）
    pub jsx_development: Option<bool>,
    /// automatic 模式下的 JSX 运行时导入源（如 `react`、`preact`）
    pub jsx_import_source: Option<String>,
    /// classic 模式下的元素创建函数（如 `React.createElement`）
    pub jsx_factory: Option<String>,
    /// classic 模式下的 Fragment 构造函数（如 `React.Fragment`）
    pub jsx_fragment_factory: Option<String>,
    /// 是否启用旧版实验性装饰器（TypeScript `experimentalDecorators`）
    pub experimental_decorators: Option<bool>,
    /// 是否生成装饰器反射元数据（TypeScript `emitDecoratorMetadata`）
    pub emit_decorator_metadata: Option<bool>,
    /// 类字段是否采用 `Object.defineProperty` 语义，默认 true
    pub use_define_for_class_fields: Option<bool>,
    /// 是否保留所有非 `import type` 的导入（TypeScript `verbatimModuleSyntax`）
    pub verbatim_module_syntax: Option<bool>,
    /// 是否将相对导入的 `.ts` 扩展名改写为 `.js`
    pub rewrite_relative_import_extensions: Option<bool>,
    /// 是否生成 sourcemap，默认 false
    pub source_map: Option<bool>,
    /// 导入说明符改写表（原说明符 -> 新说明符）
    pub import_map: Option<std::collections::HashMap<String, String>>,
}

/// 暴露给 JS 侧的单文件编译输出结果
#[napi(object)]
pub struct CompileOutput {
    /// 编译后的 ESM JS 代码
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
    // 校验并映射字符串形式的 JSX 模式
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
