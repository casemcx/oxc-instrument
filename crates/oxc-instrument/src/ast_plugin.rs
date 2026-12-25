//! Oxc AST 级原位插桩插件（直接改写 `Program<'a>`，免二次解析）。
//!
//! 专为基于 Oxc 的编译管线设计：
//! `Parser -> InstrumentPlugin::instrument_ast(&allocator, &mut program) -> SemanticBuilder -> Transformer -> Codegen`
//!
//! 原始用户节点保持原有 `Span`，所有注入的计数与注册节点使用空 `SPAN`，
//! 使下游 `oxc_codegen` 可直接生成指向原始 TS/JS 源码的单段精准 Sourcemap。

use oxc_allocator::{Allocator, ArenaVec, TakeIn};
use oxc_ast::{ast::*, builder::AstBuilder};
use oxc_ast_visit::{VisitMut, walk_mut};
use oxc_parser::Parser;
use oxc_span::{GetSpan, SPAN, SourceType, Span};
use oxc_str::Ident;
use oxc_syntax::{number::NumberBase, operator::UpdateOperator, scope::ScopeFlags};

use crate::{
    analysis::{
        collect_control_flow_header_carves, collect_nested_bodies, collect_nested_bodies_expr,
        control_flow_header_end, extract_class_declaration, is_control_flow_statement,
        is_exported_function_decl, is_function_expression, is_terminator_statement, skip_statement,
        statement_header_span,
    },
    meta::{CounterRef, MetaCollector, content_hash, coverage_var_name},
    options::{AstInstrumentOutput, InstrumentOptions},
};

/// Oxc AST 级插桩插件，可嵌入任意 Oxc `Program` 处理流程
#[derive(Clone, Debug, Default)]
pub struct InstrumentPlugin {
    options: InstrumentOptions,
}

impl InstrumentPlugin {
    pub fn new(options: InstrumentOptions) -> Self {
        Self { options }
    }

    pub fn options(&self) -> &InstrumentOptions {
        &self.options
    }

    /// 对 Oxc `Program<'a>` 执行原位 AST 插桩，并返回结构化覆盖率元信息
    pub fn instrument_ast<'a>(
        &self,
        allocator: &'a Allocator,
        program: &mut Program<'a>,
        filename: &str,
    ) -> Result<AstInstrumentOutput, String> {
        instrument_ast(allocator, program, filename, &self.options)
    }
}

/// 便捷函数：直接对已解析的 `Program<'a>` 执行原位 AST 插桩
pub fn instrument_ast<'a>(
    allocator: &'a Allocator,
    program: &mut Program<'a>,
    filename: &str,
    options: &InstrumentOptions,
) -> Result<AstInstrumentOutput, String> {
    options.validate()?;

    let source = program.source_text;
    let coverage_var = coverage_var_name(filename);
    let mut visitor = AstInstrumenter::new(allocator, source, coverage_var.clone(), options);
    visitor.visit_program(program);

    let hash = content_hash(source);
    let meta = visitor.meta.build_meta(filename, &hash);
    let meta_json = meta.to_json_string();

    // 生成文件头初始化语句并解析进同一 arena，将 span 清零后插入 `program.body` 最前方
    // （`program.hashbang` 与 `program.directives` 独立存储，Codegen 会自动输出在 body 之前）
    let header_code =
        visitor
            .meta
            .build_header(&coverage_var, filename, &hash, &meta, &meta_json, options);
    let header_src: &'a str = allocator.alloc_str(&header_code);
    let parsed_header = Parser::new(allocator, header_src, SourceType::mjs()).parse();
    if parsed_header.diagnostics.has_errors() {
        let msg = parsed_header
            .diagnostics
            .errors()
            .map(|e| e.to_string())
            .collect::<Vec<_>>()
            .join("\n");
        return Err(format!(
            "failed to build instrumentation header for {filename}: {msg}"
        ));
    }
    let mut header_program = parsed_header.program;
    SpanResetter.visit_program(&mut header_program);

    let mut new_body =
        ArenaVec::with_capacity_in(header_program.body.len() + program.body.len(), &allocator);
    new_body.extend(header_program.body);
    new_body.extend(program.body.take_in(&allocator));
    program.body = new_body;

    Ok(AstInstrumentOutput {
        coverage_var,
        meta,
        meta_json,
    })
}

/// 将合成头部的全部 `Span` 归零，避免 `Codegen` 用头部字节偏移去索引原始 `program.source_text`
struct SpanResetter;

impl<'a> VisitMut<'a> for SpanResetter {
    fn visit_span(&mut self, it: &mut Span) {
        *it = SPAN;
    }
}

struct AstInstrumenter<'a, 'o> {
    ast: AstBuilder<'a>,
    options: &'o InstrumentOptions,
    var: &'a str,
    meta: MetaCollector<'a>,
    pending_name: Option<String>,
    pending_decl: Option<Span>,
    pending_fn_start: Option<u32>,
}

impl<'a, 'o> AstInstrumenter<'a, 'o> {
    fn new(
        allocator: &'a Allocator,
        source: &'a str,
        var: String,
        options: &'o InstrumentOptions,
    ) -> Self {
        let var_in_arena: &'a str = allocator.alloc_str(&var);
        Self {
            ast: AstBuilder::new(allocator),
            options,
            var: var_in_arena,
            meta: MetaCollector::new(source),
            pending_name: None,
            pending_decl: None,
            pending_fn_start: None,
        }
    }

    fn num_expr(&self, n: usize) -> Expression<'a> {
        Expression::NumericLiteral(NumericLiteral::boxed(
            SPAN,
            n as f64,
            None,
            NumberBase::Decimal,
            &self.ast,
        ))
    }

    fn ident_ref(&self, name: &'a str) -> Expression<'a> {
        Expression::Identifier(IdentifierReference::boxed(
            SPAN,
            Ident::from(name),
            &self.ast,
        ))
    }

    fn member_static(&self, object: Expression<'a>, prop: &'static str) -> Expression<'a> {
        Expression::StaticMemberExpression(StaticMemberExpression::boxed(
            SPAN,
            object,
            IdentifierName::new(SPAN, Ident::from(prop), &self.ast),
            false,
            &self.ast,
        ))
    }

    /// 构造计数表达式 AST：
    /// - 回调/运行时模式：`cov.s(id)` / `cov.f(id)` / `cov.b(id, branch)`
    /// - Istanbul 内联模式：`cov.s[id]++` / `cov.f[id]++` / `cov.b[id][branch]++`
    fn counter_expr(&self, kind: &'static str, id: usize, branch: Option<usize>) -> Expression<'a> {
        let base = self.member_static(self.ident_ref(self.var), kind);
        if self.options.uses_callback_counter() {
            let mut args =
                ArenaVec::with_capacity_in(if branch.is_some() { 2 } else { 1 }, &self.ast);
            args.push(Argument::from(self.num_expr(id)));
            if let Some(b) = branch {
                args.push(Argument::from(self.num_expr(b)));
            }
            Expression::CallExpression(CallExpression::boxed(
                SPAN, base, None, args, false, &self.ast,
            ))
        } else {
            let target = match branch {
                None => {
                    ComputedMemberExpression::boxed(SPAN, base, self.num_expr(id), false, &self.ast)
                }
                Some(b) => {
                    let first =
                        Expression::ComputedMemberExpression(ComputedMemberExpression::boxed(
                            SPAN,
                            base,
                            self.num_expr(id),
                            false,
                            &self.ast,
                        ));
                    ComputedMemberExpression::boxed(SPAN, first, self.num_expr(b), false, &self.ast)
                }
            };
            Expression::UpdateExpression(UpdateExpression::boxed(
                SPAN,
                UpdateOperator::Increment,
                false,
                SimpleAssignmentTarget::ComputedMemberExpression(target),
                &self.ast,
            ))
        }
    }

    fn counter_stmt(&self, kind: &'static str, id: usize, branch: Option<usize>) -> Statement<'a> {
        Statement::ExpressionStatement(ExpressionStatement::boxed(
            SPAN,
            self.counter_expr(kind, id, branch),
            &self.ast,
        ))
    }

    fn wrap_expression_in_place(&self, expr: &mut Expression<'a>, counter: Expression<'a>) {
        let orig = expr.take_in(&self.ast);
        let seq = SequenceExpression::boxed(
            SPAN,
            ArenaVec::from_array_in([counter, orig], &self.ast),
            &self.ast,
        );
        *expr = Expression::SequenceExpression(seq);
    }

    fn name_next_function(&mut self, name: Option<String>, value: Option<&Expression<'a>>) {
        if self.options.functions && value.is_some_and(is_function_expression) {
            self.pending_name = name;
        }
    }

    fn visit_block_statements(
        &mut self,
        stmts: &mut ArenaVec<'a, Statement<'a>>,
        container_start: Option<u32>,
        container_end: Option<u32>,
        entry_counter: Option<CounterRef>,
        prefix_stmt: Option<Statement<'a>>,
    ) {
        struct ActiveBlock {
            start: u32,
            end: u32,
            stmts: usize,
            counter: CounterRef,
            carves: Vec<Span>,
        }

        let mut active: Option<ActiveBlock> = match (container_start, entry_counter) {
            (Some(start), Some(counter)) => Some(ActiveBlock {
                start,
                end: start,
                stmts: 0,
                counter,
                carves: vec![],
            }),
            _ => None,
        };
        let mut pending_container_start = if active.is_none() {
            container_start
        } else {
            None
        };
        let mut terminated = false;

        let orig_stmts = stmts.take_in(&self.ast);
        let len = orig_stmts.len();
        let last_end_line = orig_stmts.last().map_or(0, |s| {
            self.meta.lines.line_at(s.span().end.saturating_sub(1))
        });

        let mut new_stmts =
            ArenaVec::with_capacity_in(len * 2 + usize::from(prefix_stmt.is_some()), &self.ast);
        if let Some(prefix) = prefix_stmt {
            new_stmts.push(prefix);
        }

        for (idx, mut stmt) in orig_stmts.into_iter().enumerate() {
            if skip_statement(&stmt) {
                if !matches!(stmt, Statement::EmptyStatement(_))
                    && let Some(blk) = active.take()
                    && blk.end > blk.start
                {
                    self.meta.emit_carved_block(
                        blk.start,
                        blk.end,
                        blk.stmts,
                        blk.counter,
                        &blk.carves,
                    );
                }
                if is_exported_function_decl(&stmt) {
                    self.pending_fn_start = Some(stmt.span().start);
                }
                self.visit_statement(&mut stmt);
                new_stmts.push(stmt);
                continue;
            }

            let stmt_counter = if self.options.statements {
                let hdr_span = statement_header_span(&self.meta.lines, &stmt);
                let id = self.meta.add_statement(hdr_span);
                new_stmts.push(self.counter_stmt("s", id, None));
                Some(id)
            } else {
                None
            };

            if let Some(class) = extract_class_declaration(&stmt) {
                let class_body_span = class.body.span;
                let stmt_span = stmt.span();
                if let Some(blk) = active.take()
                    && blk.end > blk.start
                {
                    self.meta.emit_carved_block(
                        blk.start,
                        blk.end,
                        blk.stmts,
                        blk.counter,
                        &blk.carves,
                    );
                }
                if let Some(sid) = stmt_counter {
                    let hdr_start = pending_container_start.take().unwrap_or(stmt_span.start);
                    let hdr_end = class_body_span.start + 1;
                    self.meta.emit_block(
                        Span::new(hdr_start, hdr_end),
                        1,
                        CounterRef::Statement { id: sid },
                    );
                    let close_pos = class_body_span.end.saturating_sub(1);
                    if self.meta.lines.line_at(close_pos) > self.meta.lines.line_at(hdr_end) {
                        self.meta.emit_block(
                            Span::new(close_pos, class_body_span.end),
                            0,
                            CounterRef::Statement { id: sid },
                        );
                    }
                }
                terminated = false;
            } else if is_control_flow_statement(&stmt) {
                let hdr_end = control_flow_header_end(&self.meta.lines, &stmt);
                let hdr_start = pending_container_start.take().unwrap_or(stmt.span().start);
                let mut hdr_carves = vec![];
                collect_control_flow_header_carves(&stmt, &mut hdr_carves);
                if let Some(mut blk) = active.take() {
                    blk.end = hdr_end;
                    blk.stmts += 1;
                    blk.carves.extend(hdr_carves);
                    self.meta.emit_carved_block(
                        blk.start,
                        blk.end,
                        blk.stmts,
                        blk.counter,
                        &blk.carves,
                    );
                } else if let Some(sid) = stmt_counter {
                    self.meta.emit_carved_block(
                        hdr_start,
                        hdr_end,
                        1,
                        CounterRef::Statement { id: sid },
                        &hdr_carves,
                    );
                }
                terminated = false;
            } else {
                let s_start = pending_container_start.take().unwrap_or(stmt.span().start);
                let s_end = stmt.span().end;
                let mut carves = vec![];
                collect_nested_bodies(&stmt, &mut carves);

                let has_carves = !carves.is_empty();
                if let Some(blk) = &mut active {
                    blk.end = s_end;
                    blk.stmts += 1;
                    blk.carves.extend(carves);
                } else if let Some(sid) = stmt_counter {
                    active = Some(ActiveBlock {
                        start: s_start,
                        end: s_end,
                        stmts: 1,
                        counter: CounterRef::Statement { id: sid },
                        carves,
                    });
                }

                if is_terminator_statement(&stmt) {
                    terminated = true;
                    if idx + 1 < len
                        && let Some(blk) = active.take()
                    {
                        self.meta.emit_carved_block(
                            blk.start,
                            blk.end,
                            blk.stmts,
                            blk.counter,
                            &blk.carves,
                        );
                    }
                } else {
                    terminated = false;
                    if has_carves
                        && idx + 1 < len
                        && let Some(blk) = active.take()
                    {
                        self.meta.emit_carved_block(
                            blk.start,
                            blk.end,
                            blk.stmts,
                            blk.counter,
                            &blk.carves,
                        );
                    }
                }
            }

            self.visit_statement(&mut stmt);
            new_stmts.push(stmt);
        }

        if let Some(mut blk) = active.take() {
            if let Some(end) = container_end {
                blk.end = blk.end.max(end);
            }
            self.meta
                .emit_carved_block(blk.start, blk.end, blk.stmts, blk.counter, &blk.carves);
        } else if !terminated && let (Some(end), Some(counter)) = (container_end, entry_counter) {
            let close_pos = end.saturating_sub(1);
            if last_end_line > 0 && self.meta.lines.line_at(close_pos) > last_end_line {
                self.meta.emit_block(Span::new(close_pos, end), 0, counter);
            }
        }

        *stmts = new_stmts;
    }

    fn visit_plain_block(&mut self, block: &mut BlockStatement<'a>, start_override: Option<u32>) {
        let start = start_override.unwrap_or(block.span.start);
        if block.body.is_empty() {
            if self.options.statements {
                let sid = self.meta.add_statement(Span::new(start, block.span.end));
                block.body.push(self.counter_stmt("s", sid, None));
                self.meta.emit_block(
                    Span::new(start, block.span.end),
                    0,
                    CounterRef::Statement { id: sid },
                );
            }
            return;
        }
        self.visit_block_statements(
            &mut block.body,
            Some(start),
            Some(block.span.end),
            None,
            None,
        );
    }

    fn visit_branch_or_loop_body(
        &mut self,
        body: &mut Statement<'a>,
        prefix_stmt: Option<Statement<'a>>,
        branch_counter: Option<CounterRef>,
    ) {
        if let Statement::BlockStatement(block) = body {
            let block_span = block.span;
            if let Some(counter) = branch_counter {
                self.visit_block_statements(
                    &mut block.body,
                    Some(block_span.start),
                    Some(block_span.end),
                    Some(counter),
                    prefix_stmt,
                );
            } else if let Some(prefix) = prefix_stmt {
                self.visit_block_statements(
                    &mut block.body,
                    Some(block_span.start),
                    Some(block_span.end),
                    None,
                    Some(prefix),
                );
            } else {
                self.visit_plain_block(block, None);
            }
            return;
        }

        let need_wrap = prefix_stmt.is_some() || self.options.statements;
        let stmt_counter_entry = if need_wrap && self.options.statements {
            let hdr_span = statement_header_span(&self.meta.lines, body);
            let id = self.meta.add_statement(hdr_span);
            Some((id, self.counter_stmt("s", id, None)))
        } else {
            None
        };

        let sid = stmt_counter_entry.as_ref().map(|(id, _)| *id);
        let counter = branch_counter.or_else(|| sid.map(|id| CounterRef::Statement { id }));
        if let Some(counter) = counter {
            if let Some(class) = extract_class_declaration(body) {
                let hdr_end = class.body.span.start + 1;
                self.meta
                    .emit_block(Span::new(body.span().start, hdr_end), 1, counter);
            } else if is_control_flow_statement(body) {
                let hdr_end = control_flow_header_end(&self.meta.lines, body);
                let mut carves = vec![];
                collect_control_flow_header_carves(body, &mut carves);
                self.meta
                    .emit_carved_block(body.span().start, hdr_end, 1, counter, &carves);
            } else {
                let mut carves = vec![];
                collect_nested_bodies(body, &mut carves);
                self.meta.emit_carved_block(
                    body.span().start,
                    body.span().end,
                    1,
                    counter,
                    &carves,
                );
            }
        }

        self.visit_statement(body);

        if need_wrap {
            let mut stmts = ArenaVec::with_capacity_in(3, &self.ast);
            if let Some(prefix) = prefix_stmt {
                stmts.push(prefix);
            }
            if let Some((_, s_stmt)) = stmt_counter_entry {
                stmts.push(s_stmt);
            }
            stmts.push(body.take_in(&self.ast));
            *body = Statement::BlockStatement(BlockStatement::boxed(SPAN, stmts, &self.ast));
        }
    }
}

impl<'a> VisitMut<'a> for AstInstrumenter<'a, '_> {
    fn visit_program(&mut self, it: &mut Program<'a>) {
        self.visit_block_statements(&mut it.body, None, None, None, None);
    }

    fn visit_block_statement(&mut self, it: &mut BlockStatement<'a>) {
        self.visit_plain_block(it, None);
    }

    fn visit_static_block(&mut self, it: &mut StaticBlock<'a>) {
        if it.body.is_empty() {
            if self.options.statements {
                let sid = self.meta.add_statement(it.span);
                it.body.push(self.counter_stmt("s", sid, None));
                self.meta
                    .emit_block(it.span, 0, CounterRef::Statement { id: sid });
            }
            return;
        }
        self.visit_block_statements(
            &mut it.body,
            Some(it.span.start),
            Some(it.span.end),
            None,
            None,
        );
    }

    fn visit_function(&mut self, it: &mut Function<'a>, _flags: ScopeFlags) {
        let pending_name = self.pending_name.take();
        let pending_decl = self.pending_decl.take();
        let pending_fn_start = self.pending_fn_start.take();
        let is_fn_decl = it.is_function_declaration();
        let fn_span = it.span;
        let fn_name = it.id.as_ref().map(|id| id.name.as_str().to_string());
        let id_span = it.id.as_ref().map(|id| id.span);

        self.visit_formal_parameters(&mut it.params);

        if let Some(body) = &mut it.body {
            let (fn_counter, prefix_stmt) = if self.options.functions {
                let decl = pending_decl.unwrap_or_else(|| id_span.unwrap_or(fn_span));
                let loc_span = pending_fn_start
                    .map(|s| Span::new(s, fn_span.end))
                    .unwrap_or(fn_span);
                let fn_id =
                    self.meta
                        .add_function(fn_name.as_deref(), pending_name, decl, loc_span);
                (
                    Some(CounterRef::Function { id: fn_id }),
                    Some(self.counter_stmt("f", fn_id, None)),
                )
            } else {
                (None, None)
            };
            let body_span = body.span;
            let block_start = pending_fn_start.unwrap_or_else(|| {
                if is_fn_decl {
                    fn_span.start
                } else {
                    body_span.start
                }
            });
            self.visit_block_statements(
                &mut body.statements,
                Some(block_start),
                Some(body_span.end),
                fn_counter,
                prefix_stmt,
            );
        }
    }

    fn visit_arrow_function_expression(&mut self, it: &mut ArrowFunctionExpression<'a>) {
        let pending_name = self.pending_name.take();
        self.pending_decl = None;
        self.pending_fn_start = None;
        self.visit_formal_parameters(&mut it.params);

        let (fn_counter, prefix_stmt) = if self.options.functions {
            let decl = Span::new(it.span.start, it.params.span.end);
            let fn_id = self.meta.add_function(None, pending_name, decl, it.span);
            if let Some(expr) = it.body.as_expression_mut() {
                let body_span = expr.span();
                let mut carves = vec![];
                collect_nested_bodies_expr(expr, &mut carves);
                self.meta.emit_carved_block(
                    body_span.start,
                    body_span.end,
                    1,
                    CounterRef::Function { id: fn_id },
                    &carves,
                );
                self.visit_expression(expr);
                let counter = self.counter_expr("f", fn_id, None);
                self.wrap_expression_in_place(expr, counter);
                return;
            }
            (
                Some(CounterRef::Function { id: fn_id }),
                Some(self.counter_stmt("f", fn_id, None)),
            )
        } else {
            (None, None)
        };

        match &mut it.body {
            ArrowFunctionBody::FunctionBody(body) => {
                let body_span = body.span;
                self.visit_block_statements(
                    &mut body.statements,
                    Some(body_span.start),
                    Some(body_span.end),
                    fn_counter,
                    prefix_stmt,
                );
            }
            _ => walk_mut::walk_arrow_function_body(self, &mut it.body),
        }
    }

    fn visit_variable_declarator(&mut self, it: &mut VariableDeclarator<'a>) {
        let name = it.id.get_identifier_name().map(|n| n.to_string());
        self.name_next_function(name, it.init.as_ref());
        walk_mut::walk_variable_declarator(self, it);
    }

    fn visit_object_property(&mut self, it: &mut ObjectProperty<'a>) {
        self.visit_property_key(&mut it.key);
        let name = it.key.static_name().map(|n| n.display().to_string());
        if (it.method || it.kind != PropertyKind::Init) && self.options.functions {
            self.pending_name = name;
            self.pending_decl = Some(it.key.span());
            self.pending_fn_start = Some(it.span.start);
        } else {
            self.name_next_function(name, Some(&it.value));
        }
        self.visit_expression(&mut it.value);
    }

    fn visit_property_definition(&mut self, it: &mut PropertyDefinition<'a>) {
        for dec in &mut it.decorators {
            self.visit_decorator(dec);
        }
        self.visit_property_key(&mut it.key);
        let name = it.key.static_name().map(|n| n.display().to_string());
        self.name_next_function(name, it.value.as_ref());

        let prop_span = it.span;
        let is_declare = it.declare;
        if let Some(init) = &mut it.value {
            let sid = if !is_declare && self.options.statements {
                let id = self.meta.add_statement(prop_span);
                let mut carves = vec![];
                collect_nested_bodies_expr(init, &mut carves);
                self.meta.emit_carved_block(
                    prop_span.start,
                    prop_span.end,
                    1,
                    CounterRef::Statement { id },
                    &carves,
                );
                Some(id)
            } else {
                None
            };
            self.visit_expression(init);
            if let Some(id) = sid {
                let counter = self.counter_expr("s", id, None);
                self.wrap_expression_in_place(init, counter);
            }
        }
    }

    fn visit_method_definition(&mut self, it: &mut MethodDefinition<'a>) {
        for dec in &mut it.decorators {
            self.visit_decorator(dec);
        }
        self.visit_property_key(&mut it.key);
        if self.options.functions {
            self.pending_name = it.key.static_name().map(|n| n.display().to_string());
            self.pending_decl = Some(it.key.span());
            self.pending_fn_start = Some(it.span.start);
        }
        self.visit_function(&mut it.value, ScopeFlags::Function);
    }

    fn visit_if_statement(&mut self, it: &mut IfStatement<'a>) {
        self.visit_expression(&mut it.test);
        if !self.options.branches {
            self.visit_branch_or_loop_body(&mut it.consequent, None, None);
            if let Some(alt) = &mut it.alternate {
                self.visit_branch_or_loop_body(alt, None, None);
            }
            return;
        }
        let alt_span = it.alternate.as_ref().map_or(it.span, GetSpan::span);
        let id = self
            .meta
            .add_branch("if", it.span, &[it.consequent.span(), alt_span]);
        let c0 = self.counter_stmt("b", id, Some(0));
        let c1 = self.counter_stmt("b", id, Some(1));

        self.visit_branch_or_loop_body(
            &mut it.consequent,
            Some(c0),
            Some(CounterRef::Branch { id, branch: 0 }),
        );
        if let Some(alt) = &mut it.alternate {
            self.visit_branch_or_loop_body(
                alt,
                Some(c1),
                Some(CounterRef::Branch { id, branch: 1 }),
            );
        } else {
            it.alternate = Some(Statement::BlockStatement(BlockStatement::boxed(
                SPAN,
                ArenaVec::from_array_in([c1], &self.ast),
                &self.ast,
            )));
        }
    }

    fn visit_conditional_expression(&mut self, it: &mut ConditionalExpression<'a>) {
        if !self.options.branches {
            return walk_mut::walk_conditional_expression(self, it);
        }
        let id = self.meta.add_branch(
            "cond-expr",
            it.span,
            &[it.consequent.span(), it.alternate.span()],
        );
        self.visit_expression(&mut it.test);
        self.visit_expression(&mut it.consequent);
        self.visit_expression(&mut it.alternate);
        let c0 = self.counter_expr("b", id, Some(0));
        let c1 = self.counter_expr("b", id, Some(1));
        self.wrap_expression_in_place(&mut it.consequent, c0);
        self.wrap_expression_in_place(&mut it.alternate, c1);
    }

    fn visit_logical_expression(&mut self, it: &mut LogicalExpression<'a>) {
        if !self.options.branches {
            return walk_mut::walk_logical_expression(self, it);
        }
        let id = self
            .meta
            .add_branch("binary-expr", it.span, &[it.left.span(), it.right.span()]);
        self.visit_expression(&mut it.left);
        self.visit_expression(&mut it.right);
        let c0 = self.counter_expr("b", id, Some(0));
        let c1 = self.counter_expr("b", id, Some(1));
        self.wrap_expression_in_place(&mut it.left, c0);
        self.wrap_expression_in_place(&mut it.right, c1);
    }

    fn visit_switch_statement(&mut self, it: &mut SwitchStatement<'a>) {
        self.visit_expression(&mut it.discriminant);
        if !self.options.branches {
            for case in &mut it.cases {
                if let Some(test) = &mut case.test {
                    self.visit_expression(test);
                }
                self.visit_block_statements(
                    &mut case.consequent,
                    Some(case.span.start),
                    Some(case.span.end),
                    None,
                    None,
                );
            }
            return;
        }
        let spans: Vec<Span> = it.cases.iter().map(|c| c.span).collect();
        let id = self.meta.add_branch("switch", it.span, &spans);
        for (idx, case) in it.cases.iter_mut().enumerate() {
            if let Some(test) = &mut case.test {
                self.visit_expression(test);
            }
            let counter = self.counter_stmt("b", id, Some(idx));
            self.visit_block_statements(
                &mut case.consequent,
                Some(case.span.start),
                Some(case.span.end),
                Some(CounterRef::Branch { id, branch: idx }),
                Some(counter),
            );
        }
    }

    fn visit_try_statement(&mut self, it: &mut TryStatement<'a>) {
        self.visit_plain_block(&mut it.block, None);
        if let Some(handler) = &mut it.handler {
            let start = handler.span.start;
            self.visit_plain_block(&mut handler.body, Some(start));
        }
        if let Some(finalizer) = &mut it.finalizer {
            self.visit_plain_block(finalizer, None);
        }
    }

    fn visit_for_statement(&mut self, it: &mut ForStatement<'a>) {
        if let Some(init) = &mut it.init {
            self.visit_for_statement_init(init);
        }
        if let Some(test) = &mut it.test {
            self.visit_expression(test);
        }
        if let Some(update) = &mut it.update {
            self.visit_expression(update);
        }
        self.visit_branch_or_loop_body(&mut it.body, None, None);
    }

    fn visit_for_in_statement(&mut self, it: &mut ForInStatement<'a>) {
        self.visit_for_statement_left(&mut it.left);
        self.visit_expression(&mut it.right);
        self.visit_branch_or_loop_body(&mut it.body, None, None);
    }

    fn visit_for_of_statement(&mut self, it: &mut ForOfStatement<'a>) {
        self.visit_for_statement_left(&mut it.left);
        self.visit_expression(&mut it.right);
        self.visit_branch_or_loop_body(&mut it.body, None, None);
    }

    fn visit_while_statement(&mut self, it: &mut WhileStatement<'a>) {
        self.visit_expression(&mut it.test);
        self.visit_branch_or_loop_body(&mut it.body, None, None);
    }

    fn visit_do_while_statement(&mut self, it: &mut DoWhileStatement<'a>) {
        self.visit_branch_or_loop_body(&mut it.body, None, None);
        self.visit_expression(&mut it.test);
    }
}
