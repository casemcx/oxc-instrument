//! 基于 Oxc 的 istanbul 兼容插桩。
//!
//! 用 visitor 遍历 AST，收集 span 后通过 string_wizard 做文本插入，
//! 保留原始代码格式并生成精确 sourcemap；同时输出结构化 `FileMeta` 供回调和外部工具消费。

use std::{borrow::Cow, sync::Arc};

use oxc_allocator::Allocator;
use oxc_ast::ast::*;
use oxc_ast_visit::{Visit, walk};
use oxc_parser::Parser;
use oxc_sourcemap::SourceMap;
use oxc_span::{GetSpan, SourceType, Span};
use oxc_syntax::scope::ScopeFlags;
use serde_json::{Map, Value, json};
use string_wizard::{Hires, MagicString, SourceMapOptions};

#[derive(Clone, Debug)]
pub struct InstrumentOptions {
    /// 计数器运行时模块说明符。生成 `import { <register_import> as __oxc_cov_register } from "<runtime>"`
    pub runtime: Option<String>,
    /// 运行时模块导出的注册函数名，默认 `"register"`
    pub register_import: Option<String>,
    /// 全局注册函数名（挂在 `globalThis[name]` 上），不生成 import，适合纯回调或 VM 场景
    pub global_register: Option<String>,
    pub statements: bool,
    pub functions: bool,
    pub branches: bool,
}

impl Default for InstrumentOptions {
    fn default() -> Self {
        Self {
            runtime: None,
            register_import: None,
            global_register: None,
            statements: true,
            functions: true,
            branches: true,
        }
    }
}

impl InstrumentOptions {
    fn uses_callback_counter(&self) -> bool {
        self.runtime.is_some() || self.global_register.is_some()
    }
}

pub struct Output {
    pub code: String,
    pub map: SourceMap<'static>,
    pub coverage_var: String,
    pub meta: String,
}

pub fn instrument(source: &str, filename: &str, options: &InstrumentOptions) -> Result<Output, String> {
    if options.runtime.is_some() && options.global_register.is_some() {
        return Err("cannot specify both `runtime` and `globalRegister`".to_string());
    }

    let allocator = Allocator::default();
    let source_type = SourceType::from_path(clean_path(filename))
        .unwrap_or_default()
        .with_module(true);
    let ret = Parser::new(&allocator, source, source_type).parse();
    if ret.diagnostics.has_errors() {
        let msg = ret.diagnostics.errors().map(|e| e.to_string()).collect::<Vec<_>>().join("\n");
        return Err(format!("failed to parse {filename}: {msg}"));
    }

    let program = ret.program;
    let coverage_var = format!("cov_{:x}", fnv1a(filename.as_bytes()) & 0xffff_ffff);
    let mut ins = Instrumenter::new(source, coverage_var.clone(), options);
    ins.visit_program(&program);
    if let Some(err) = ins.error.take() {
        return Err(err);
    }

    let hash = format!("{:x}", fnv1a(source.as_bytes()));
    let meta = ins.meta(filename, &hash);
    let meta_json = meta.to_string();

    // header 放在指令 / hashbang 之后：指令可能没有分号，hashbang 必须独占一行
    let (header_pos, sep) = match (program.directives.last(), &program.hashbang) {
        (Some(d), _) => (d.span.end, ";"),
        (None, Some(h)) => (h.span.end, "\n"),
        (None, None) => (0, ""),
    };
    let header = format!("{sep}{}", ins.header(filename, &hash, &meta_json));
    let Instrumenter { mut ms, .. } = ins;
    ms.prepend_left(header_pos, header).map_err(|e| e.to_string())?;

    let map = ms.source_map(SourceMapOptions {
        include_content: true,
        source: Arc::from(filename),
        hires: Hires::Boundary,
    });
    Ok(Output { code: ms.to_string(), map, coverage_var, meta: meta_json })
}

/// 去掉 query/hash 后缀，用于推断 SourceType
fn clean_path(id: &str) -> &str {
    id.split(['?', '#']).next().unwrap_or(id)
}

fn fnv1a(bytes: &[u8]) -> u64 {
    bytes.iter().fold(0xcbf2_9ce4_8422_2325, |h, b| (h ^ u64::from(*b)).wrapping_mul(0x0100_0000_01b3))
}

struct Instrumenter<'s, 'o> {
    source: &'s str,
    options: &'o InstrumentOptions,
    ms: MagicString<'s>,
    line_starts: Vec<u32>,
    var: String,
    statements: Vec<Value>,
    functions: Vec<Value>,
    branches: Vec<Value>,
    branch_sizes: Vec<usize>,
    /// 从 `const x = () => {}`、方法名、属性名推断出的下一个函数名
    pending_name: Option<String>,
    error: Option<String>,
}

impl<'s, 'o> Instrumenter<'s, 'o> {
    fn new(source: &'s str, var: String, options: &'o InstrumentOptions) -> Self {
        let line_starts = std::iter::once(0)
            .chain(source.match_indices('\n').map(|(i, _)| i as u32 + 1))
            .collect();
        Self {
            source,
            options,
            ms: MagicString::new(source),
            line_starts,
            var,
            statements: vec![],
            functions: vec![],
            branches: vec![],
            branch_sizes: vec![],
            pending_name: None,
            error: None,
        }
    }

    /// 字节偏移 -> istanbul 位置（line 从 1 开始，column 为 UTF-16 偏移、从 0 开始）
    fn pos(&self, offset: u32) -> Value {
        let line = self.line_starts.partition_point(|&s| s <= offset) - 1;
        let start = self.line_starts[line] as usize;
        let column: usize = self.source[start..offset as usize].chars().map(char::len_utf16).sum();
        json!({ "line": line + 1, "column": column })
    }

    fn loc(&self, span: Span) -> Value {
        json!({ "start": self.pos(span.start), "end": self.pos(span.end) })
    }

    fn line(&self, span: Span) -> usize {
        self.line_starts.partition_point(|&s| s <= span.start)
    }

    /// 插在 index 右侧：同一位置多次调用时，先调用的在外层（更靠左）
    fn open(&mut self, index: u32, text: String) {
        if let Err(e) = self.ms.append_right(index, text) {
            self.error.get_or_insert(e);
        }
    }

    /// 插在 index 左侧：同一位置多次调用时，先调用的在外层（更靠右）
    fn close(&mut self, index: u32, text: impl Into<Cow<'s, str>>) {
        if let Err(e) = self.ms.prepend_left(index, text) {
            self.error.get_or_insert(e);
        }
    }

    /// 生成计数表达式：istanbul 模式为 `cov.s[0]++`，回调/运行时模式为 `cov.s(0)`
    fn counter(&self, kind: char, id: usize, branch: Option<usize>) -> String {
        let var = &self.var;
        match (self.options.uses_callback_counter(), branch) {
            (false, None) => format!("{var}.{kind}[{id}]++"),
            (false, Some(b)) => format!("{var}.{kind}[{id}][{b}]++"),
            (true, None) => format!("{var}.{kind}({id})"),
            (true, Some(b)) => format!("{var}.{kind}({id}, {b})"),
        }
    }

    fn add_statement(&mut self, span: Span) -> String {
        self.statements.push(self.loc(span));
        format!("{};", self.counter('s', self.statements.len() - 1, None))
    }

    fn add_branch(&mut self, kind: &str, span: Span, locations: &[Span]) -> usize {
        let locations: Vec<Value> = locations.iter().map(|s| self.loc(*s)).collect();
        self.branch_sizes.push(locations.len());
        self.branches.push(json!({
            "loc": self.loc(span),
            "type": kind,
            "locations": locations,
            "line": self.line(span),
        }));
        self.branches.len() - 1
    }

    fn branch_counter(&self, id: usize, idx: usize) -> String {
        self.counter('b', id, Some(idx))
    }

    fn add_function(&mut self, name: Option<&str>, decl: Span, span: Span) -> String {
        let id = self.functions.len();
        let pending = self.pending_name.take();
        let name = name.map(str::to_string).or(pending).unwrap_or_else(|| format!("(anonymous_{id})"));
        self.functions.push(json!({
            "name": name,
            "decl": self.loc(decl),
            "loc": self.loc(span),
            "line": self.line(span),
        }));
        self.counter('f', id, None)
    }

    /// 函数体计数器插在 `{` 之后、所有指令（如 "use strict"）之后
    fn function_body_pos(body: &FunctionBody) -> u32 {
        body.directives.last().map_or(body.span.start + 1, |d| d.span.end)
    }

    /// 给 `if (a) b;` / `for (...) b;` 这类单语句体加上块和计数器
    fn instrument_body(&mut self, body: &Statement, prefix: String) {
        if let Statement::BlockStatement(block) = body {
            if !prefix.is_empty() {
                self.open(block.span.start + 1, prefix);
            }
            return;
        }
        if prefix.is_empty() && !self.options.statements {
            return;
        }
        let span = body.span();
        let counter = if self.options.statements { self.add_statement(span) } else { String::new() };
        self.open(span.start, format!("{{{prefix}{counter}"));
        self.close(span.end, "}");
    }

    /// 把表达式包成 `(counter, expr)`
    fn wrap_expression(&mut self, span: Span, counter: String) {
        self.open(span.start, format!("({counter}, "));
        self.close(span.end, ")");
    }

    fn indexed(&self, v: &[Value]) -> Map<String, Value> {
        v.iter().enumerate().map(|(i, x)| (i.to_string(), x.clone())).collect()
    }

    /// 若表达式是函数，记录它的推断名称，供紧接着访问到的函数使用
    fn name_next_function(&mut self, name: Option<String>, value: Option<&Expression>) {
        let is_function = value.is_some_and(|v| {
            matches!(
                v.without_parentheses(),
                Expression::ArrowFunctionExpression(_) | Expression::FunctionExpression(_)
            )
        });
        if self.options.functions && is_function {
            self.pending_name = name;
        }
    }

    fn meta(&self, path: &str, hash: &str) -> Value {
        json!({
            "path": path,
            "hash": hash,
            "statementMap": self.indexed(&self.statements),
            "fnMap": self.indexed(&self.functions),
            "branchMap": self.indexed(&self.branches),
        })
    }

    fn header(&self, path: &str, hash: &str, meta_json: &str) -> String {
        if let Some(runtime) = &self.options.runtime {
            let import_name = self.options.register_import.as_deref().unwrap_or("register");
            return format!(
                "import {{ {import_name} as __oxc_cov_register }} from {runtime};const {var} = __oxc_cov_register(JSON.parse({meta}));",
                import_name = import_name,
                runtime = json!(runtime),
                meta = json!(meta_json),
                var = self.var,
            );
        }
        if let Some(global_register) = &self.options.global_register {
            return format!(
                "const {var} = (typeof globalThis !== \"undefined\" ? globalThis : this)[{name}](JSON.parse({meta}));",
                var = self.var,
                name = json!(global_register),
                meta = json!(meta_json),
            );
        }
        let zeros = |n: usize| (0..n).map(|i| (i.to_string(), json!(0))).collect::<Map<_, _>>();
        let b: Map<_, _> = self
            .branch_sizes
            .iter()
            .enumerate()
            .map(|(i, n)| (i.to_string(), json!(vec![0; *n])))
            .collect();
        let data = json!({
            "path": path,
            "statementMap": self.indexed(&self.statements),
            "fnMap": self.indexed(&self.functions),
            "branchMap": self.indexed(&self.branches),
            "s": zeros(self.statements.len()),
            "f": zeros(self.functions.len()),
            "b": b,
            "hash": hash,
        });
        let path = json!(path);
        let data = json!(data.to_string());
        format!(
            "var {var} = (function () {{ var path = {path}; var hash = \"{hash}\"; \
             var g = typeof globalThis !== \"undefined\" ? globalThis : this; \
             var c = g.__coverage__ || (g.__coverage__ = {{}}); \
             if (!c[path] || c[path].hash !== hash) c[path] = JSON.parse({data}); \
             return c[path]; }})();",
            var = self.var,
        )
    }
}

/// 不计入语句覆盖率的节点（与 istanbul 行为保持一致）
fn skip_statement(stmt: &Statement) -> bool {
    match stmt {
        Statement::ImportDeclaration(_)
        | Statement::ExportAllDeclaration(_)
        | Statement::ExportNamedDeclaration(_)
        | Statement::ExportFromDeclaration(_)
        | Statement::EmptyStatement(_)
        | Statement::FunctionDeclaration(_) => true,
        Statement::ExportDeclaration(d) => matches!(d.declaration, Declaration::FunctionDeclaration(_)),
        Statement::ExportDefaultDeclaration(d) => {
            matches!(d.declaration, ExportDefaultDeclarationKind::FunctionDeclaration(_))
        }
        _ => stmt.is_typescript_syntax(),
    }
}

impl<'a> Visit<'a> for Instrumenter<'_, '_> {
    /// Program / Block / FunctionBody / SwitchCase / StaticBlock 中的语句列表
    fn visit_statements(&mut self, it: &oxc_allocator::Vec<'a, Statement<'a>>) {
        for stmt in it {
            if self.options.statements && !skip_statement(stmt) {
                let counter = self.add_statement(stmt.span());
                self.open(stmt.span().start, counter);
            }
            self.visit_statement(stmt);
        }
    }

    fn visit_function(&mut self, it: &Function<'a>, flags: ScopeFlags) {
        if let Some(body) = it.body.as_ref().filter(|_| self.options.functions) {
            let decl = it.id.as_ref().map_or(it.span, |id| id.span);
            let counter = self.add_function(it.id.as_ref().map(|id| id.name.as_str()), decl, it.span);
            self.open(Self::function_body_pos(body), format!("{counter};"));
        }
        walk::walk_function(self, it, flags);
    }

    fn visit_arrow_function_expression(&mut self, it: &ArrowFunctionExpression<'a>) {
        if !self.options.functions {
            return walk::walk_arrow_function_expression(self, it);
        }
        let decl = Span::new(it.span.start, it.params.span.end);
        let counter = self.add_function(None, decl, it.span);
        match it.body.as_expression() {
            // `() => expr`  ->  `() => (cov.f[0]++, expr)`
            Some(expr) => self.wrap_expression(expr.span(), counter),
            None => {
                if let ArrowFunctionBody::FunctionBody(body) = &it.body {
                    self.open(Self::function_body_pos(body), format!("{counter};"));
                }
            }
        }
        walk::walk_arrow_function_expression(self, it);
    }

    fn visit_variable_declarator(&mut self, it: &VariableDeclarator<'a>) {
        let name = it.id.get_identifier_name().map(|n| n.to_string());
        self.name_next_function(name, it.init.as_ref());
        walk::walk_variable_declarator(self, it);
    }

    fn visit_object_property(&mut self, it: &ObjectProperty<'a>) {
        let name = it.key.static_name().map(|n| n.display().to_string());
        self.name_next_function(name, Some(&it.value));
        walk::walk_object_property(self, it);
    }

    fn visit_property_definition(&mut self, it: &PropertyDefinition<'a>) {
        let name = it.key.static_name().map(|n| n.display().to_string());
        self.name_next_function(name, it.value.as_ref());
        walk::walk_property_definition(self, it);
    }

    fn visit_method_definition(&mut self, it: &MethodDefinition<'a>) {
        if self.options.functions {
            self.pending_name = it.key.static_name().map(|n| n.display().to_string());
        }
        walk::walk_method_definition(self, it);
    }

    fn visit_if_statement(&mut self, it: &IfStatement<'a>) {
        if !self.options.branches {
            return walk::walk_if_statement(self, it);
        }
        let alt_span = it.alternate.as_ref().map_or(it.span, GetSpan::span);
        let id = self.add_branch("if", it.span, &[it.consequent.span(), alt_span]);
        let (c0, c1) = (self.branch_counter(id, 0), self.branch_counter(id, 1));
        match &it.alternate {
            Some(alt) => self.instrument_body(alt, format!("{c1};")),
            // 没有 else 时补一个，用于统计"未进入 if"的次数；需先于 consequent 的 `}` 插入
            None => {
                self.close(it.span.end, format!("else{{{c1};}}"));
            }
        }
        self.instrument_body(&it.consequent, format!("{c0};"));
        walk::walk_if_statement(self, it);
    }

    fn visit_conditional_expression(&mut self, it: &ConditionalExpression<'a>) {
        if !self.options.branches {
            return walk::walk_conditional_expression(self, it);
        }
        let id = self.add_branch("cond-expr", it.span, &[it.consequent.span(), it.alternate.span()]);
        let (c0, c1) = (self.branch_counter(id, 0), self.branch_counter(id, 1));
        self.wrap_expression(it.consequent.span(), c0);
        self.wrap_expression(it.alternate.span(), c1);
        walk::walk_conditional_expression(self, it);
    }

    fn visit_logical_expression(&mut self, it: &LogicalExpression<'a>) {
        if !self.options.branches {
            return walk::walk_logical_expression(self, it);
        }
        let id = self.add_branch("binary-expr", it.span, &[it.left.span(), it.right.span()]);
        let (c0, c1) = (self.branch_counter(id, 0), self.branch_counter(id, 1));
        self.wrap_expression(it.left.span(), c0);
        self.wrap_expression(it.right.span(), c1);
        walk::walk_logical_expression(self, it);
    }

    fn visit_switch_statement(&mut self, it: &SwitchStatement<'a>) {
        if !self.options.branches {
            return walk::walk_switch_statement(self, it);
        }
        let spans: Vec<Span> = it.cases.iter().map(|c| c.span).collect();
        let id = self.add_branch("switch", it.span, &spans);
        for (idx, case) in it.cases.iter().enumerate() {
            let pos = case.consequent.first().map_or(case.span.end, |s| s.span().start);
            let counter = self.branch_counter(id, idx);
            self.open(pos, format!("{counter};"));
        }
        walk::walk_switch_statement(self, it);
    }

    fn visit_for_statement(&mut self, it: &ForStatement<'a>) {
        self.instrument_body(&it.body, String::new());
        walk::walk_for_statement(self, it);
    }

    fn visit_for_in_statement(&mut self, it: &ForInStatement<'a>) {
        self.instrument_body(&it.body, String::new());
        walk::walk_for_in_statement(self, it);
    }

    fn visit_for_of_statement(&mut self, it: &ForOfStatement<'a>) {
        self.instrument_body(&it.body, String::new());
        walk::walk_for_of_statement(self, it);
    }

    fn visit_while_statement(&mut self, it: &WhileStatement<'a>) {
        self.instrument_body(&it.body, String::new());
        walk::walk_while_statement(self, it);
    }

    fn visit_do_while_statement(&mut self, it: &DoWhileStatement<'a>) {
        self.instrument_body(&it.body, String::new());
        walk::walk_do_while_statement(self, it);
    }
}
