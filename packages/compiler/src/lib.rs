//! napi-rs 原生绑定层：将 `crates/oxc-instrument-compiler` 的单次解析 Oxc 编译器与
//! `rayon` 多核并行项目构建器暴露给 Node.js。

use std::{collections::HashMap, path::PathBuf};

use napi::{Env, Error, Result, Task, bindgen_prelude::AsyncTask};
use napi_derive::napi;
use oxc_instrument_compiler as compiler;

/// 编译器内嵌 Oxc AST 插件的插桩选项
#[napi(object)]
#[derive(Clone, Default)]
pub struct InstrumentOptions {
    /// 计数器运行时模块说明符；不传时使用 Istanbul 内联计数（`globalThis.__coverage__`）
    pub runtime: Option<String>,
    /// 运行时模块导出的注册函数名，默认 `"register"`
    pub register_import: Option<String>,
    /// 全局注册函数名（挂在 `globalThis[name]` 上），不生成 import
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

/// 单文件编译配置
#[napi(object)]
#[derive(Default)]
pub struct CompileOptions {
    /// 插桩选项；不传表示只编译不插桩
    pub instrument: Option<InstrumentOptions>,
    /// 目标 ECMAScript 版本，如 `es2020` / `es2021` / `es2022` / `esnext`
    pub target: Option<String>,
    /// JSX 转换模式：`preserve` | `classic` | `automatic`，默认 `automatic`
    pub jsx: Option<String>,
    /// 是否启用 JSX development 运行时（`react-jsxdev`）
    pub jsx_development: Option<bool>,
    /// automatic 模式下的 JSX 运行时导入源（如 `react`、`preact`）
    pub jsx_import_source: Option<String>,
    /// classic 模式下的元素创建函数（如 `React.createElement`）
    pub jsx_factory: Option<String>,
    /// classic 模式下的 Fragment 构造函数（如 `React.Fragment`）
    pub jsx_fragment_factory: Option<String>,
    /// 是否启用旧版实验性装饰器（`experimentalDecorators`）
    pub experimental_decorators: Option<bool>,
    /// 是否生成装饰器反射元数据（`emitDecoratorMetadata`）
    pub emit_decorator_metadata: Option<bool>,
    /// 类字段是否采用 `Object.defineProperty` 语义，默认 true
    pub use_define_for_class_fields: Option<bool>,
    /// 是否保留所有非 `import type` 的导入（`verbatimModuleSyntax`）
    pub verbatim_module_syntax: Option<bool>,
    /// 是否将相对导入的 `.ts` 扩展名改写为 `.js`
    pub rewrite_relative_import_extensions: Option<bool>,
    /// 是否生成 sourcemap，默认 false
    pub source_map: Option<bool>,
    /// 导入说明符改写表（原说明符 -> 新说明符）
    pub import_map: Option<HashMap<String, String>>,
}

/// 单文件编译输出结果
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

/// 单文件 Oxc 编译（单次解析 + 可选 AST 级原位插桩）
#[napi]
pub fn compile(
    code: String,
    filename: String,
    options: Option<CompileOptions>,
) -> Result<CompileOutput> {
    let o = options.unwrap_or_default();
    let jsx = match o.jsx.as_deref() {
        None | Some("automatic") => compiler::Jsx::Automatic,
        Some("classic") => compiler::Jsx::Classic,
        Some("preserve") => compiler::Jsx::Preserve,
        Some(other) => return Err(Error::from_reason(format!("unknown jsx mode: {other}"))),
    };
    let opts = compiler::CompileOptions {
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
    compiler::compile(&code, &filename, &opts)
        .map(|o| CompileOutput {
            code: o.code,
            map: o.map,
            meta: o.meta_json,
            coverage_var: o.coverage_var,
        })
        .map_err(Error::from_reason)
}

/// 纯 Rust 多核并行项目编译配置
#[napi(object)]
#[derive(Default)]
pub struct ProjectBuildOptions {
    /// 项目工作目录（默认当前目录）
    pub cwd: Option<String>,
    /// `tsconfig.json` 路径（相对 `cwd` 或绝对路径）
    pub tsconfig: Option<String>,
    /// 参与编译的文件 glob（覆盖 tsconfig include）
    pub include: Option<Vec<String>>,
    /// 排除编译的文件 glob
    pub exclude: Option<Vec<String>>,
    /// 源码根目录
    pub root_dir: Option<String>,
    /// 输出目录（默认跟随 tsconfig outDir 或 `dist-cov`）
    pub out_dir: Option<String>,
    /// 覆盖 tsconfig 的 target（如 `es2021` / `esnext`）
    pub target: Option<String>,
    /// Sourcemap 模式：`"external"` | `"inline"` | `"none"`
    pub source_map: Option<String>,
    /// 是否自动改写项目内部导入路径（paths 别名、无扩展名、目录 index），默认 true
    pub resolve_imports: Option<bool>,
    /// 是否复制非脚本静态资源（如 `.json`），默认 true
    pub copy_assets: Option<bool>,
    /// 是否启用插桩，默认 true
    pub instrument_enabled: Option<bool>,
    /// 参与插桩的文件 glob
    pub instrument_include: Option<Vec<String>>,
    /// 排除插桩的文件 glob（仍会编译输出）
    pub instrument_exclude: Option<Vec<String>>,
    /// 插桩参数（`runtime` / `registerImport` / `globalRegister` 等）
    pub instrument: Option<InstrumentOptions>,
    /// 可选：将所有已插桩文件的 `FileMeta` 汇总写入指定 JSON 文件
    pub meta_out: Option<String>,
}

/// 项目编译单文件错误信息
#[napi(object)]
pub struct BuildError {
    pub file: String,
    pub message: String,
}

/// 项目级编译插桩输出结果
#[napi(object)]
pub struct ProjectBuildResult {
    pub out_dir: String,
    pub compiled: Vec<String>,
    pub instrumented: Vec<String>,
    pub copied: Vec<String>,
    /// 已插桩文件路径 -> `FileMeta` JSON 字符串
    pub meta_map: HashMap<String, String>,
    pub warnings: Vec<String>,
    pub errors: Vec<BuildError>,
}

fn to_project_options(o: Option<ProjectBuildOptions>) -> Result<compiler::ProjectBuildOptions> {
    let o = o.unwrap_or_default();
    let source_map = match o.source_map.as_deref() {
        None => None,
        Some("external") => Some(compiler::SourceMapMode::External),
        Some("inline") => Some(compiler::SourceMapMode::Inline),
        Some("none") => Some(compiler::SourceMapMode::None),
        Some(other) => {
            return Err(Error::from_reason(format!(
                "unknown sourceMap mode: {other} (expected 'external' | 'inline' | 'none')"
            )));
        }
    };
    Ok(compiler::ProjectBuildOptions {
        cwd: o.cwd.map(PathBuf::from).unwrap_or_else(|| PathBuf::from(".")),
        tsconfig: o.tsconfig.map(PathBuf::from),
        include: o.include,
        exclude: o.exclude,
        root_dir: o.root_dir.map(PathBuf::from),
        out_dir: o.out_dir.map(PathBuf::from),
        target: o.target,
        source_map,
        resolve_imports: o.resolve_imports.unwrap_or(true),
        copy_assets: o.copy_assets.unwrap_or(true),
        instrument_enabled: o.instrument_enabled.unwrap_or(true),
        instrument_include: o.instrument_include,
        instrument_exclude: o.instrument_exclude.unwrap_or_default(),
        instrument: o.instrument.map(Into::into).unwrap_or_default(),
        meta_out: o.meta_out.map(PathBuf::from),
    })
}

fn from_project_result(res: compiler::ProjectBuildResult) -> ProjectBuildResult {
    ProjectBuildResult {
        out_dir: res.out_dir.to_string_lossy().into_owned(),
        compiled: res.compiled.into_iter().map(|p| p.to_string_lossy().into_owned()).collect(),
        instrumented: res
            .instrumented
            .into_iter()
            .map(|p| p.to_string_lossy().into_owned())
            .collect(),
        copied: res.copied.into_iter().map(|p| p.to_string_lossy().into_owned()).collect(),
        meta_map: res.meta_map.into_iter().map(|(k, v)| (k, v.to_json_string())).collect(),
        warnings: res.warnings,
        errors: res
            .errors
            .into_iter()
            .map(|e| BuildError { file: e.file.to_string_lossy().into_owned(), message: e.message })
            .collect(),
    }
}

/// 同步执行纯 Rust 多核并行项目编译与插桩
#[napi]
pub fn build_project(options: Option<ProjectBuildOptions>) -> Result<ProjectBuildResult> {
    let opts = to_project_options(options)?;
    compiler::build_project(&opts).map(from_project_result).map_err(Error::from_reason)
}

pub struct BuildProjectTask {
    options: compiler::ProjectBuildOptions,
}

#[napi]
impl Task for BuildProjectTask {
    type Output = compiler::ProjectBuildResult;
    type JsValue = ProjectBuildResult;

    fn compute(&mut self) -> Result<Self::Output> {
        compiler::build_project(&self.options).map_err(Error::from_reason)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(from_project_result(output))
    }
}

/// 异步执行纯 Rust 多核并行项目编译与插桩（不阻塞 Node.js 事件循环）
#[napi]
pub fn build_project_async(
    options: Option<ProjectBuildOptions>,
) -> Result<AsyncTask<BuildProjectTask>> {
    let options = to_project_options(options)?;
    Ok(AsyncTask::new(BuildProjectTask { options }))
}

/// 运行内置 Rust CLI（参数格式与 `process.argv` 一致，首项为程序名）
#[napi]
pub fn run_cli(args: Vec<String>) -> i32 {
    compiler::cli::run_cli(args)
}
