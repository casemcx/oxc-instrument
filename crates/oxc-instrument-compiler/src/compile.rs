//! 基于 Oxc 二开的单次解析编译管线：
//! `Parser -> [可选] InstrumentPlugin::instrument_ast -> SemanticBuilder -> Transformer -> ImportRewriter -> Codegen`
//!
//! 插桩直接作为 Oxc AST 级 pass 在 `SemanticBuilder` / `Transformer` 之前原位改写 `Program`，
//! 无需二次解析与 `MagicString`，`Codegen` 直接基于原始节点 `Span` 生成指向原始 TS/JS 源码的精准 Sourcemap。

use std::{collections::HashMap, path::Path};

use oxc_allocator::Allocator;
use oxc_ast::ast::{
    ExportAllDeclaration, ExportFromDeclaration, Expression, ImportDeclaration, ImportExpression,
    Program, StringLiteral,
};
use oxc_ast_visit::{Visit, VisitMut, walk, walk_mut};
use oxc_codegen::{Codegen, CodegenOptions};
use oxc_instrument::{FileMeta, InstrumentOptions, InstrumentPlugin};
use oxc_parser::Parser;
use oxc_semantic::SemanticBuilder;
use oxc_span::SourceType;
use oxc_str::JSStr;
use oxc_transformer::{JsxRuntime, RewriteExtensionsMode, TransformOptions, Transformer};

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

/// 单文件编译配置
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
    /// Sourcemap JSON 字符串（开启 `source_map` 时返回）
    pub map: Option<String>,
    /// 插桩产生的结构化 `FileMeta`
    pub meta: Option<FileMeta>,
    /// 插桩产生的 `FileMeta` JSON 字符串
    pub meta_json: Option<String>,
    /// 插桩使用的覆盖率变量名
    pub coverage_var: Option<String>,
}

/// 基于 Oxc 的编译器封装，便于 Rust 调用方复用配置并批量编译
#[derive(Clone, Debug, Default)]
pub struct OxcCompiler {
    options: CompileOptions,
}

impl OxcCompiler {
    pub fn new(options: CompileOptions) -> Self {
        Self { options }
    }

    pub fn options(&self) -> &CompileOptions {
        &self.options
    }

    pub fn compile(&self, source: &str, filename: &str) -> Result<CompileOutput, String> {
        compile(source, filename, &self.options)
    }
}

/// 执行单次解析编译流水线：
/// `Parse -> [可选] Oxc AST 插桩插件 -> Semantic -> Transform -> ImportRewriter -> Codegen`
pub fn compile(
    source: &str,
    filename: &str,
    options: &CompileOptions,
) -> Result<CompileOutput, String> {
    compile_with_import_resolver(source, filename, options, None::<fn(&[String]) -> HashMap<String, String>>)
}

/// 单次解析编译流水线（支持在同一次 AST 解析中动态计算 `import_map`，避免项目构建时二次解析）
pub fn compile_with_import_resolver<F>(
    source: &str,
    filename: &str,
    options: &CompileOptions,
    resolve_imports: Option<F>,
) -> Result<CompileOutput, String>
where
    F: FnOnce(&[String]) -> HashMap<String, String>,
{
    let path = Path::new(filename);
    let allocator = Allocator::default();
    let source_type = SourceType::from_path(path).map_err(|e| e.to_string())?.with_module(true);

    // 1. 单次解析源码为 Oxc AST
    let ret = Parser::new(&allocator, source, source_type).parse();
    if ret.diagnostics.has_errors() {
        return Err(format_errors(filename, "parse", ret.diagnostics.errors()));
    }
    let mut program = ret.program;

    // 1.5 若调用方提供动态导入解析器，直接复用刚解析出的 AST 收集说明符（无需二次解析）
    let resolved_import_map = resolve_imports.map(|resolver| {
        let specifiers = collect_import_specifiers_from_program(&program);
        resolver(&specifiers)
    });

    // 2. 若启用插桩，在 Semantic / Transformer 之前运行 Oxc AST 级原位插桩插件
    //    覆盖率行列号直接取自原始 TS/JS AST Span，无需二次 parse 与二次 sourcemap 复合
    let instrumented = options
        .instrument
        .as_ref()
        .map(|opts| {
            InstrumentPlugin::new(opts.clone()).instrument_ast(&allocator, &mut program, filename)
        })
        .transpose()?;

    // 3. 构建作用域与符号表，并执行 TypeScript / JSX / 目标版本降级转换
    let scoping = SemanticBuilder::new()
        .with_excess_capacity(2.0)
        .with_enum_eval(true)
        .build(&program)
        .semantic
        .into_scoping();
    let transform_options = build_transform_options(options)?;
    let ret = Transformer::new(&allocator, path, &transform_options)
        .build_with_scoping(scoping, &mut program);
    if ret.diagnostics.has_errors() {
        return Err(format_errors(filename, "transform", ret.diagnostics.errors()));
    }

    // 4. 按需改写静态/动态导入路径（将 tsconfig paths 别名、无扩展名导入转为可直接运行的相对路径）
    let import_map = resolved_import_map.as_ref().unwrap_or(&options.import_map);
    if !import_map.is_empty() {
        ImportRewriter { allocator: &allocator, map: import_map }.visit_program(&mut program);
    }

    // 5. 从转换后的 AST 生成 ESM JS 与单段精准 Sourcemap（保留原节点 Span -> 原始源码）
    let codegen = Codegen::new()
        .with_options(CodegenOptions {
            source_map_path: options.source_map.then(|| path.to_path_buf()),
            ..CodegenOptions::default()
        })
        .build(&program);

    let map = codegen.map.map(|m| m.to_json_string());
    let (meta, meta_json, coverage_var) = match instrumented {
        Some(ins) => (Some(ins.meta), Some(ins.meta_json), Some(ins.coverage_var)),
        None => (None, None, None),
    };

    Ok(CompileOutput { code: codegen.code, map, meta, meta_json, coverage_var })
}

/// 收集 AST 中所有静态/动态导入与重导出说明符（供纯 Rust 项目路径解析使用）
pub fn collect_import_specifiers(source: &str, filename: &str) -> Result<Vec<String>, String> {
    let allocator = Allocator::default();
    let source_type =
        SourceType::from_path(Path::new(filename)).map_err(|e| e.to_string())?.with_module(true);
    let ret = Parser::new(&allocator, source, source_type).parse();
    if ret.diagnostics.has_errors() {
        return Err(format_errors(filename, "parse", ret.diagnostics.errors()));
    }
    Ok(collect_import_specifiers_from_program(&ret.program))
}

/// 从已解析的 `Program` 收集所有导入/导出模块说明符
pub fn collect_import_specifiers_from_program(program: &Program<'_>) -> Vec<String> {
    let mut collector = ImportSpecifierCollector { specifiers: Vec::new() };
    collector.visit_program(program);
    collector.specifiers
}

/// 将外部 `CompileOptions` 映射为 `oxc_transformer::TransformOptions`
pub fn build_transform_options(options: &CompileOptions) -> Result<TransformOptions, String> {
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

fn format_errors(
    filename: &str,
    stage: &str,
    errors: impl Iterator<Item = impl ToString>,
) -> String {
    let msg = errors.map(|e| e.to_string()).collect::<Vec<_>>().join("\n");
    format!("failed to {stage} {filename}: {msg}")
}

/// AST 可变访问器：根据 `import_map` 原地替换各类导入/导出语句中的模块说明符字面量
pub struct ImportRewriter<'a, 'm> {
    pub allocator: &'a Allocator,
    pub map: &'m HashMap<String, String>,
}

impl<'a> ImportRewriter<'a, '_> {
    fn rewrite(&self, lit: &mut StringLiteral<'a>) {
        if let Some(target) = lit.value.as_str().and_then(|v| self.map.get(v)) {
            lit.value = JSStr::from_str_in(target, &self.allocator);
            lit.raw = None;
        }
    }
}

impl<'a> VisitMut<'a> for ImportRewriter<'a, '_> {
    fn visit_import_declaration(&mut self, it: &mut ImportDeclaration<'a>) {
        self.rewrite(&mut it.source);
    }

    fn visit_export_all_declaration(&mut self, it: &mut ExportAllDeclaration<'a>) {
        self.rewrite(&mut it.source);
    }

    fn visit_export_from_declaration(&mut self, it: &mut ExportFromDeclaration<'a>) {
        self.rewrite(&mut it.source);
    }

    fn visit_import_expression(&mut self, it: &mut ImportExpression<'a>) {
        if let Expression::StringLiteral(lit) = &mut it.source {
            self.rewrite(lit);
        }
        walk_mut::walk_import_expression(self, it);
    }
}

struct ImportSpecifierCollector {
    specifiers: Vec<String>,
}

impl<'a> Visit<'a> for ImportSpecifierCollector {
    fn visit_import_declaration(&mut self, it: &ImportDeclaration<'a>) {
        if let Some(s) = it.source.value.as_str() {
            self.specifiers.push(s.to_string());
        }
    }

    fn visit_export_all_declaration(&mut self, it: &ExportAllDeclaration<'a>) {
        if let Some(s) = it.source.value.as_str() {
            self.specifiers.push(s.to_string());
        }
    }

    fn visit_export_from_declaration(&mut self, it: &ExportFromDeclaration<'a>) {
        if let Some(s) = it.source.value.as_str() {
            self.specifiers.push(s.to_string());
        }
    }

    fn visit_import_expression(&mut self, it: &ImportExpression<'a>) {
        if let Expression::StringLiteral(lit) = &it.source
            && let Some(s) = lit.value.as_str()
        {
            self.specifiers.push(s.to_string());
        }
        walk::walk_import_expression(self, it);
    }
}
