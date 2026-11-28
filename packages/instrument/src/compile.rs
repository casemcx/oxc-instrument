//! 单文件编译：（可选）插桩 → oxc_transformer 转换为 ESM JS → codegen，并合并两段 sourcemap。
//!
//! 先在原始源码上插桩，覆盖率位置直接对应 TS 源码；再把插桩后的代码交给 transformer。

use std::{collections::HashMap, path::Path};

use oxc_allocator::Allocator;
use oxc_ast::ast::{
    ExportAllDeclaration, ExportFromDeclaration, Expression, ImportDeclaration, ImportExpression, StringLiteral,
};
use oxc_ast_visit::{VisitMut, walk_mut};
use oxc_codegen::{Codegen, CodegenOptions};
use oxc_parser::Parser;
use oxc_semantic::SemanticBuilder;
use oxc_span::SourceType;
use oxc_str::JSStr;
use oxc_transformer::{JsxRuntime, RewriteExtensionsMode, TransformOptions, Transformer};

use crate::instrument::{InstrumentOptions, instrument};

/// JSX 编译模式
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Jsx {
    /// 保留 JSX 语法
    Preserve,
    /// `React.createElement`
    Classic,
    /// `react/jsx-runtime`
    #[default]
    Automatic,
}

/// 单文件编译内部配置
#[derive(Clone, Debug, Default)]
pub struct CompileOptions {
    /// `None` 表示只编译、不插桩
    pub instrument: Option<InstrumentOptions>,
    /// 如 `es2020` / `es2022` / `esnext`，对应 tsconfig 的 `target`
    pub target: Option<String>,
    /// JSX 转换模式
    pub jsx: Jsx,
    /// 是否使用 JSX 开发运行时
    pub jsx_development: bool,
    /// automatic 模式下的 JSX 运行时包名
    pub jsx_import_source: Option<String>,
    /// classic 模式下的元素工厂函数
    pub jsx_factory: Option<String>,
    /// classic 模式下的 Fragment 工厂函数
    pub jsx_fragment_factory: Option<String>,
    /// 是否启用旧版装饰器转换
    pub experimental_decorators: bool,
    /// 是否生成装饰器元数据
    pub emit_decorator_metadata: bool,
    /// `false` 时类字段使用赋值语义（对应 tsconfig `useDefineForClassFields: false`）
    pub use_define_for_class_fields: bool,
    /// 是否仅移除 `import type` 导入
    pub verbatim_module_syntax: bool,
    /// 是否改写相对导入的 TS 扩展名
    pub rewrite_relative_import_extensions: bool,
    /// 是否生成 sourcemap
    pub source_map: bool,
    /// 导入说明符改写表（原说明符 -> 新说明符），用于处理 paths 别名、无扩展名和目录导入
    pub import_map: HashMap<String, String>,
}

/// 单文件编译结果
pub struct CompileOutput {
    /// 生成的 ESM JS 代码
    pub code: String,
    /// 最终 sourcemap JSON 字符串（已合并插桩与转换两段映射）
    pub map: Option<String>,
    /// 插桩产生的 `FileMeta` JSON 字符串
    pub meta: Option<String>,
    /// 插桩使用的覆盖率变量名
    pub coverage_var: Option<String>,
}

/// 执行单文件编译流水线：可选插桩 → AST 解析 → 语义分析 → 语法转换 → 导入改写 → 代码生成 → Sourcemap 合并
pub fn compile(source: &str, filename: &str, options: &CompileOptions) -> Result<CompileOutput, String> {
    // 1. 若启用插桩，先对原始 TS/JS 源码插入计数代码，确保覆盖率行列号直接映射到原始源码
    let instrumented = options
        .instrument
        .as_ref()
        .map(|opts| instrument(source, filename, opts))
        .transpose()?;
    let code = instrumented.as_ref().map_or(source, |o| o.code.as_str());

    // 2. 以 ESM 模块模式解析（可能已插桩的）源码
    let path = Path::new(filename);
    let allocator = Allocator::default();
    let source_type = SourceType::from_path(path).map_err(|e| e.to_string())?.with_module(true);
    let ret = Parser::new(&allocator, code, source_type).parse();
    if ret.diagnostics.has_errors() {
        return Err(format_errors(filename, "parse", ret.diagnostics.errors()));
    }
    let mut program = ret.program;

    // 3. 构建作用域与符号表，并执行 TypeScript / JSX / 目标版本降级转换
    // excess_capacity 预留空间以减少 transformer 新增符号时的重分配
    let scoping = SemanticBuilder::new()
        .with_excess_capacity(2.0)
        .build(&program)
        .semantic
        .into_scoping();
    let transform_options = transform_options(options)?;
    let ret = Transformer::new(&allocator, path, &transform_options).build_with_scoping(scoping, &mut program);
    if ret.diagnostics.has_errors() {
        return Err(format_errors(filename, "transform", ret.diagnostics.errors()));
    }

    // 4. 按需改写静态/动态导入路径（将 tsconfig paths 别名、无扩展名导入转为可直接运行的相对路径）
    if !options.import_map.is_empty() {
        ImportRewriter { allocator: &allocator, map: &options.import_map }.visit_program(&mut program);
    }

    // 5. 从转换后的 AST 生成 JS 代码及 sourcemap
    let codegen = Codegen::new()
        .with_options(CodegenOptions {
            source_map_path: options.source_map.then(|| path.to_path_buf()),
            ..CodegenOptions::default()
        })
        .build(&program);

    let (out, map) = (codegen.code, codegen.map.map(|m| m.into_owned()));
    let (meta, coverage_var, ins_map) = match instrumented {
        Some(ins) => (Some(ins.meta), Some(ins.coverage_var), Some(ins.map)),
        None => (None, None, None),
    };
    let map = map.map(|map| match ins_map {
        // 转换 map（产物 -> 插桩代码）∘ 插桩 map（插桩代码 -> 源码）= 产物 -> 源码
        Some(ins) => map.compose(ins).to_json_string(),
        None => map.to_json_string(),
    });
    Ok(CompileOutput { code: out, map, meta, coverage_var })
}

/// 将外部 `CompileOptions` 映射为 `oxc_transformer::TransformOptions`
fn transform_options(options: &CompileOptions) -> Result<TransformOptions, String> {
    let mut opts = match &options.target {
        Some(target) => TransformOptions::from_target(&target.to_ascii_lowercase())?,
        None => TransformOptions::from_target("esnext")?,
    };

    let ts = &mut opts.typescript;
    ts.only_remove_type_imports = options.verbatim_module_syntax;
    if options.rewrite_relative_import_extensions {
        ts.rewrite_import_extensions = Some(RewriteExtensionsMode::Rewrite);
    }
    if !options.use_define_for_class_fields {
        // 关闭 defineProperty 语义时，移除无初始化器的类字段并采用直接赋值假设
        ts.remove_class_fields_without_initializer = true;
        opts.assumptions.set_public_class_fields = true;
    }
    if let Some(factory) = &options.jsx_factory {
        ts.jsx_pragma = factory.clone().into();
    }
    if let Some(fragment) = &options.jsx_fragment_factory {
        ts.jsx_pragma_frag = fragment.clone().into();
    }

    opts.decorator.legacy = options.experimental_decorators;
    opts.decorator.emit_decorator_metadata = options.emit_decorator_metadata;

    let jsx = &mut opts.jsx;
    match options.jsx {
        Jsx::Preserve => jsx.jsx_plugin = false,
        Jsx::Classic => jsx.runtime = JsxRuntime::Classic,
        Jsx::Automatic => jsx.runtime = JsxRuntime::Automatic,
    }
    jsx.development = options.jsx_development;
    jsx.import_source.clone_from(&options.jsx_import_source);
    jsx.pragma.clone_from(&options.jsx_factory);
    jsx.pragma_frag.clone_from(&options.jsx_fragment_factory);
    Ok(opts)
}

/// 统一格式化 parse / transform 阶段的诊断错误信息
fn format_errors(filename: &str, stage: &str, errors: impl Iterator<Item = impl ToString>) -> String {
    let msg = errors.map(|e| e.to_string()).collect::<Vec<_>>().join("\n");
    format!("failed to {stage} {filename}: {msg}")
}

/// AST 可变访问器：根据 `import_map` 原地替换各类导入/导出语句中的模块说明符字面量
struct ImportRewriter<'a, 'm> {
    allocator: &'a Allocator,
    map: &'m HashMap<String, String>,
}

impl<'a> ImportRewriter<'a, '_> {
    /// 若字面量值命中改写表，则替换为目标说明符并清空 `raw` 以强制 codegen 重新输出引号字符串
    fn rewrite(&self, lit: &mut StringLiteral<'a>) {
        if let Some(target) = lit.value.as_str().and_then(|v| self.map.get(v)) {
            lit.value = JSStr::from_str_in(target, &self.allocator);
            lit.raw = None;
        }
    }
}

impl<'a> VisitMut<'a> for ImportRewriter<'a, '_> {
    /// 处理 `import ... from "specifier"`
    fn visit_import_declaration(&mut self, it: &mut ImportDeclaration<'a>) {
        self.rewrite(&mut it.source);
    }

    /// 处理 `export * from "specifier"`
    fn visit_export_all_declaration(&mut self, it: &mut ExportAllDeclaration<'a>) {
        self.rewrite(&mut it.source);
    }

    /// 处理 `export { ... } from "specifier"`
    fn visit_export_from_declaration(&mut self, it: &mut ExportFromDeclaration<'a>) {
        self.rewrite(&mut it.source);
    }

    /// 处理静态字面量形式的动态导入 `import("specifier")`，并继续递归子表达式
    fn visit_import_expression(&mut self, it: &mut ImportExpression<'a>) {
        if let Expression::StringLiteral(lit) = &mut it.source {
            self.rewrite(lit);
        }
        walk_mut::walk_import_expression(self, it);
    }
}
