//! 单文件源码级插桩引擎（面向 Node.js JIT / 单文件运行期插桩场景）。
//!
//! 用 `oxc_ast_visit::Visit` 只读遍历 AST，收集 span 后通过 `string_wizard::MagicString` 做文本插入，
//! 保留原始代码格式、注释、指令与 hashbang，并生成高精度 boundary sourcemap。

use std::{borrow::Cow, sync::Arc};

use oxc_allocator::Allocator;
use oxc_ast::ast::*;
use oxc_ast_visit::{Visit, walk};
use oxc_parser::Parser;
use oxc_span::{GetSpan, SourceType, Span};
use oxc_syntax::scope::ScopeFlags;
use string_wizard::{Hires, MagicString, SourceMapOptions};

use crate::{
    analysis::{
        collect_control_flow_header_carves, collect_nested_bodies, collect_nested_bodies_expr,
        control_flow_header_end, extract_class_declaration, is_control_flow_statement,
        is_exported_function_decl, is_function_expression, is_terminator_statement, skip_statement,
        statement_header_span,
    },
    meta::{CounterRef, MetaCollector, clean_path, content_hash, coverage_var_name},
    options::{InstrumentOptions, InstrumentOutput},
};

/// 对一段 JS/TS 源码执行单文件 AST 解析与源码级插桩（保留原格式与精确 sourcemap）
pub fn instrument(
    source: &str,
    filename: &str,
    options: &InstrumentOptions,
) -> Result<InstrumentOutput, String> {
    options.validate()?;

    let allocator = Allocator::default();
    let source_type = SourceType::from_path(clean_path(filename))
        .unwrap_or_default()
        .with_module(true);
    let ret = Parser::new(&allocator, source, source_type).parse();
    if ret.diagnostics.has_errors() {
        let msg = ret
            .diagnostics
            .errors()
            .map(|e| e.to_string())
            .collect::<Vec<_>>()
            .join("\n");
        return Err(format!("failed to parse {filename}: {msg}"));
    }

    instrument_program(&ret.program, source, filename, options)
}

/// 基于已解析的 Oxc `Program` 执行源码级插桩（避免调用方重复解析）
pub fn instrument_program<'a>(
    program: &Program<'a>,
    source: &str,
    filename: &str,
    options: &InstrumentOptions,
) -> Result<InstrumentOutput, String> {
    options.validate()?;

    let coverage_var = coverage_var_name(filename);
    let mut ins = SourceInstrumenter::new(source, coverage_var.clone(), options);
    ins.visit_program(program);
    if let Some(err) = ins.error.take() {
        return Err(err);
    }

    let hash = content_hash(source);
    let mut meta = ins.meta.build_meta(filename, &hash);
    if let Some(map_json) = &options.input_source_map {
        meta = crate::remap::remap_meta(&meta, source, map_json, filename)?;
    }
    if let Some(coverage_path) = &options.coverage_path {
        meta.path = coverage_path.clone();
    }
    let meta_json = meta.to_json_string();

    // 在文件头部注入初始化语句：位于指令（如 `"use strict"`）或 hashbang（`#!/usr/bin/env node`）之后
    let (header_pos, sep) = match (program.directives.last(), &program.hashbang) {
        (Some(d), _) => (d.span.end, ";"),
        (None, Some(h)) => (h.span.end, "\n"),
        (None, None) => (0, ""),
    };
    let header_path = options.coverage_path.as_deref().unwrap_or(filename);
    let header_code = ins.meta.build_header(
        &coverage_var,
        header_path,
        &hash,
        &meta,
        &meta_json,
        options,
    );
    let header = format!("{sep}{header_code}");
    let SourceInstrumenter { mut ms, .. } = ins;
    ms.prepend_left(header_pos, header)
        .map_err(|e| e.to_string())?;

    let map = ms.source_map(SourceMapOptions {
        include_content: true,
        source: Arc::from(filename),
        hires: Hires::Boundary,
    });
    Ok(InstrumentOutput {
        code: ms.to_string(),
        map,
        coverage_var,
        meta,
        meta_json,
    })
}

struct SourceInstrumenter<'s, 'o> {
    source: &'s str,
    options: &'o InstrumentOptions,
    ms: MagicString<'s>,
    var: String,
    meta: MetaCollector<'s>,
    pending_name: Option<String>,
    pending_decl: Option<Span>,
    pending_fn_start: Option<u32>,
    error: Option<String>,
}

impl<'s, 'o> SourceInstrumenter<'s, 'o> {
    fn new(source: &'s str, var: String, options: &'o InstrumentOptions) -> Self {
        Self {
            source,
            options,
            ms: MagicString::new(source),
            var,
            meta: MetaCollector::new(source),
            pending_name: None,
            pending_decl: None,
            pending_fn_start: None,
            error: None,
        }
    }

    fn open(&mut self, index: u32, text: String) {
        if let Err(e) = self.ms.append_right(index, text) {
            self.error.get_or_insert(e);
        }
    }

    fn close(&mut self, index: u32, text: impl Into<Cow<'s, str>>) {
        if let Err(e) = self.ms.prepend_left(index, text) {
            self.error.get_or_insert(e);
        }
    }

    fn counter(&self, kind: char, id: usize, branch: Option<usize>) -> String {
        let var = &self.var;
        match (self.options.uses_callback_counter(), branch) {
            (false, None) => format!("{var}.{kind}[{id}]++"),
            (false, Some(b)) => format!("{var}.{kind}[{id}][{b}]++"),
            (true, None) => format!("{var}.{kind}({id})"),
            (true, Some(b)) => format!("{var}.{kind}({id}, {b})"),
        }
    }

    fn add_statement_expr(&mut self, span: Span) -> (usize, String) {
        let id = self.meta.add_statement(span);
        (id, self.counter('s', id, None))
    }

    fn add_statement_with_id(&mut self, span: Span) -> (usize, String) {
        let (id, expr) = self.add_statement_expr(span);
        (id, format!("{expr};"))
    }

    fn add_function(
        &mut self,
        name: Option<&str>,
        pending_name: Option<String>,
        decl: Span,
        span: Span,
    ) -> (usize, String) {
        let id = self.meta.add_function(name, pending_name, decl, span);
        (id, self.counter('f', id, None))
    }

    fn branch_counter(&self, id: usize, idx: usize) -> String {
        self.counter('b', id, Some(idx))
    }

    fn function_body_pos(body: &FunctionBody) -> u32 {
        body.directives
            .last()
            .map_or(body.span.start + 1, |d| d.span.end)
    }

    fn instrument_body(&mut self, body: &Statement, prefix: String) -> Option<usize> {
        if let Statement::BlockStatement(block) = body {
            if !prefix.is_empty() {
                self.open(block.span.start + 1, prefix);
            }
            return None;
        }
        if prefix.is_empty() && !self.options.statements {
            return None;
        }
        let span = body.span();
        let (sid, counter) = if self.options.statements {
            let hdr_span = statement_header_span(&self.meta.lines, body);
            let (id, text) = self.add_statement_with_id(hdr_span);
            (Some(id), text)
        } else {
            (None, String::new())
        };
        self.open(span.start, format!("{{{prefix}{counter}"));
        self.close(span.end, "}");
        sid
    }

    fn wrap_expression(&mut self, span: Span, counter: String) {
        self.open(span.start, format!("({counter}, "));
        self.close(span.end, ")");
    }

    fn name_next_function(&mut self, name: Option<String>, value: Option<&Expression>) {
        if self.options.functions && value.is_some_and(is_function_expression) {
            self.pending_name = name;
        }
    }

    fn visit_block_statements<'a>(
        &mut self,
        stmts: &oxc_allocator::Vec<'a, Statement<'a>>,
        container_start: Option<u32>,
        container_end: Option<u32>,
        entry_counter: Option<CounterRef>,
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
        let len = stmts.len();

        for (idx, stmt) in stmts.iter().enumerate() {
            if skip_statement(stmt) {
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
                if is_exported_function_decl(stmt) {
                    self.pending_fn_start = Some(stmt.span().start);
                }
                self.visit_statement(stmt);
                continue;
            }

            let stmt_counter = if self.options.statements {
                let hdr_span = statement_header_span(&self.meta.lines, stmt);
                let (id, text) = self.add_statement_with_id(hdr_span);
                self.open(stmt.span().start, text);
                Some(id)
            } else {
                None
            };

            if let Some(class) = extract_class_declaration(stmt) {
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
                    let hdr_start = pending_container_start.take().unwrap_or(stmt.span().start);
                    let hdr_end = class.body.span.start + 1;
                    self.meta.emit_block(
                        Span::new(hdr_start, hdr_end),
                        1,
                        CounterRef::Statement { id: sid },
                    );
                    let close_pos = class.body.span.end.saturating_sub(1);
                    if self.meta.lines.line_at(close_pos) > self.meta.lines.line_at(hdr_end) {
                        self.meta.emit_block(
                            Span::new(close_pos, class.body.span.end),
                            0,
                            CounterRef::Statement { id: sid },
                        );
                    }
                }
                terminated = false;
            } else if is_control_flow_statement(stmt) {
                let hdr_end = control_flow_header_end(&self.meta.lines, stmt);
                let hdr_start = pending_container_start.take().unwrap_or(stmt.span().start);
                let mut hdr_carves = vec![];
                collect_control_flow_header_carves(stmt, &mut hdr_carves);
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
                collect_nested_bodies(stmt, &mut carves);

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

                if is_terminator_statement(stmt) {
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

            self.visit_statement(stmt);
        }

        if let Some(mut blk) = active.take() {
            if let Some(end) = container_end {
                blk.end = blk.end.max(end);
            }
            self.meta
                .emit_carved_block(blk.start, blk.end, blk.stmts, blk.counter, &blk.carves);
        } else if !terminated && let (Some(end), Some(counter)) = (container_end, entry_counter) {
            let close_pos = end.saturating_sub(1);
            let last_end_line = stmts.last().map_or(0, |s| {
                self.meta.lines.line_at(s.span().end.saturating_sub(1))
            });
            if last_end_line > 0 && self.meta.lines.line_at(close_pos) > last_end_line {
                self.meta.emit_block(Span::new(close_pos, end), 0, counter);
            }
        }
    }

    fn visit_plain_block<'a>(&mut self, block: &BlockStatement<'a>, start_override: Option<u32>) {
        let start = start_override.unwrap_or(block.span.start);
        if block.body.is_empty() {
            if self.options.statements {
                let (sid, text) = self.add_statement_with_id(Span::new(start, block.span.end));
                self.open(block.span.start + 1, text);
                self.meta.emit_block(
                    Span::new(start, block.span.end),
                    0,
                    CounterRef::Statement { id: sid },
                );
            }
            return;
        }
        self.visit_block_statements(&block.body, Some(start), Some(block.span.end), None);
    }

    fn visit_branch_or_loop_body<'a>(
        &mut self,
        body: &Statement<'a>,
        prefix: String,
        branch_counter: Option<CounterRef>,
    ) {
        if let Statement::BlockStatement(block) = body {
            if !prefix.is_empty() {
                self.open(block.span.start + 1, prefix);
            }
            if let Some(counter) = branch_counter {
                self.visit_block_statements(
                    &block.body,
                    Some(block.span.start),
                    Some(block.span.end),
                    Some(counter),
                );
            } else {
                self.visit_plain_block(block, None);
            }
            return;
        }

        let sid = self.instrument_body(body, prefix);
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
    }
}

impl<'a> Visit<'a> for SourceInstrumenter<'_, '_> {
    fn visit_program(&mut self, it: &Program<'a>) {
        self.visit_block_statements(&it.body, None, None, None);
    }

    fn visit_block_statement(&mut self, it: &BlockStatement<'a>) {
        self.visit_plain_block(it, None);
    }

    fn visit_static_block(&mut self, it: &StaticBlock<'a>) {
        if it.body.is_empty() {
            if self.options.statements {
                let (sid, text) = self.add_statement_with_id(it.span);
                let brace_pos = self.source[it.span.start as usize..it.span.end as usize]
                    .find('{')
                    .map_or(it.span.start, |i| it.span.start + i as u32);
                self.open(brace_pos + 1, text);
                self.meta
                    .emit_block(it.span, 0, CounterRef::Statement { id: sid });
            }
            return;
        }
        self.visit_block_statements(&it.body, Some(it.span.start), Some(it.span.end), None);
    }

    fn visit_function(&mut self, it: &Function<'a>, _flags: ScopeFlags) {
        let pending_name = self.pending_name.take();
        let pending_decl = self.pending_decl.take();
        let pending_fn_start = self.pending_fn_start.take();
        self.visit_formal_parameters(&it.params);
        if let Some(body) = &it.body {
            let fn_counter = if self.options.functions {
                let decl =
                    pending_decl.unwrap_or_else(|| it.id.as_ref().map_or(it.span, |id| id.span));
                let loc_span = pending_fn_start
                    .map(|s| Span::new(s, it.span.end))
                    .unwrap_or(it.span);
                let (fn_id, counter) = self.add_function(
                    it.id.as_ref().map(|id| id.name.as_str()),
                    pending_name,
                    decl,
                    loc_span,
                );
                self.open(Self::function_body_pos(body), format!("{counter};"));
                Some(CounterRef::Function { id: fn_id })
            } else {
                None
            };
            let block_start = pending_fn_start.unwrap_or_else(|| {
                if it.is_function_declaration() {
                    it.span.start
                } else {
                    body.span.start
                }
            });
            self.visit_block_statements(
                &body.statements,
                Some(block_start),
                Some(body.span.end),
                fn_counter,
            );
        }
    }

    fn visit_arrow_function_expression(&mut self, it: &ArrowFunctionExpression<'a>) {
        let pending_name = self.pending_name.take();
        self.pending_decl = None;
        self.pending_fn_start = None;
        self.visit_formal_parameters(&it.params);
        let fn_counter = if self.options.functions {
            let decl = Span::new(it.span.start, it.params.span.end);
            let (fn_id, counter) = self.add_function(None, pending_name, decl, it.span);
            match it.body.as_expression() {
                Some(expr) => {
                    self.wrap_expression(expr.span(), counter);
                    let body_span = it.body.span();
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
                    return;
                }
                None => {
                    if let ArrowFunctionBody::FunctionBody(body) = &it.body {
                        self.open(Self::function_body_pos(body), format!("{counter};"));
                    }
                    Some(CounterRef::Function { id: fn_id })
                }
            }
        } else {
            None
        };
        match &it.body {
            ArrowFunctionBody::FunctionBody(body) => {
                self.visit_block_statements(
                    &body.statements,
                    Some(body.span.start),
                    Some(body.span.end),
                    fn_counter,
                );
            }
            _ => walk::walk_arrow_function_body(self, &it.body),
        }
    }

    fn visit_variable_declarator(&mut self, it: &VariableDeclarator<'a>) {
        let name = it.id.get_identifier_name().map(|n| n.to_string());
        self.name_next_function(name, it.init.as_ref());
        walk::walk_variable_declarator(self, it);
    }

    fn visit_object_property(&mut self, it: &ObjectProperty<'a>) {
        self.visit_property_key(&it.key);
        let name = it.key.static_name().map(|n| n.display().to_string());
        if (it.method || it.kind != PropertyKind::Init) && self.options.functions {
            self.pending_name = name;
            self.pending_decl = Some(it.key.span());
            self.pending_fn_start = Some(it.span.start);
        } else {
            self.name_next_function(name, Some(&it.value));
        }
        self.visit_expression(&it.value);
    }

    fn visit_property_definition(&mut self, it: &PropertyDefinition<'a>) {
        for dec in &it.decorators {
            self.visit_decorator(dec);
        }
        self.visit_property_key(&it.key);
        let name = it.key.static_name().map(|n| n.display().to_string());
        self.name_next_function(name, it.value.as_ref());
        if !it.declare
            && let Some(init) = &it.value
            && self.options.statements
        {
            let (sid, counter_expr) = self.add_statement_expr(it.span);
            self.wrap_expression(init.span(), counter_expr);
            let mut carves = vec![];
            collect_nested_bodies_expr(init, &mut carves);
            self.meta.emit_carved_block(
                it.span.start,
                it.span.end,
                1,
                CounterRef::Statement { id: sid },
                &carves,
            );
        }
        if let Some(init) = &it.value {
            self.visit_expression(init);
        }
    }

    fn visit_method_definition(&mut self, it: &MethodDefinition<'a>) {
        for dec in &it.decorators {
            self.visit_decorator(dec);
        }
        self.visit_property_key(&it.key);
        if self.options.functions {
            self.pending_name = it.key.static_name().map(|n| n.display().to_string());
            self.pending_decl = Some(it.key.span());
            self.pending_fn_start = Some(it.span.start);
        }
        self.visit_function(&it.value, ScopeFlags::Function);
    }

    fn visit_if_statement(&mut self, it: &IfStatement<'a>) {
        self.visit_expression(&it.test);
        if !self.options.branches {
            self.visit_branch_or_loop_body(&it.consequent, String::new(), None);
            if let Some(alt) = &it.alternate {
                self.visit_branch_or_loop_body(alt, String::new(), None);
            }
            return;
        }
        let alt_span = it.alternate.as_ref().map_or(it.span, GetSpan::span);
        let id = self
            .meta
            .add_branch("if", it.span, &[it.consequent.span(), alt_span]);
        let (c0, c1) = (self.branch_counter(id, 0), self.branch_counter(id, 1));

        // 无 else 时先于 consequent 的 `}` 在 `it.span.end` 左侧插入 `else{...}`
        if it.alternate.is_none() {
            self.close(it.span.end, format!("else{{{c1};}}"));
        }
        self.visit_branch_or_loop_body(
            &it.consequent,
            format!("{c0};"),
            Some(CounterRef::Branch { id, branch: 0 }),
        );
        if let Some(alt) = &it.alternate {
            self.visit_branch_or_loop_body(
                alt,
                format!("{c1};"),
                Some(CounterRef::Branch { id, branch: 1 }),
            );
        }
    }

    fn visit_conditional_expression(&mut self, it: &ConditionalExpression<'a>) {
        if !self.options.branches {
            return walk::walk_conditional_expression(self, it);
        }
        let id = self.meta.add_branch(
            "cond-expr",
            it.span,
            &[it.consequent.span(), it.alternate.span()],
        );
        let (c0, c1) = (self.branch_counter(id, 0), self.branch_counter(id, 1));
        self.wrap_expression(it.consequent.span(), c0);
        self.wrap_expression(it.alternate.span(), c1);
        walk::walk_conditional_expression(self, it);
    }

    fn visit_logical_expression(&mut self, it: &LogicalExpression<'a>) {
        if !self.options.branches {
            return walk::walk_logical_expression(self, it);
        }
        let id = self
            .meta
            .add_branch("binary-expr", it.span, &[it.left.span(), it.right.span()]);
        let (c0, c1) = (self.branch_counter(id, 0), self.branch_counter(id, 1));
        self.wrap_expression(it.left.span(), c0);
        self.wrap_expression(it.right.span(), c1);
        walk::walk_logical_expression(self, it);
    }

    fn visit_switch_statement(&mut self, it: &SwitchStatement<'a>) {
        self.visit_expression(&it.discriminant);
        if !self.options.branches {
            for case in &it.cases {
                if let Some(test) = &case.test {
                    self.visit_expression(test);
                }
                self.visit_block_statements(
                    &case.consequent,
                    Some(case.span.start),
                    Some(case.span.end),
                    None,
                );
            }
            return;
        }
        let spans: Vec<Span> = it.cases.iter().map(|c| c.span).collect();
        let id = self.meta.add_branch("switch", it.span, &spans);
        for (idx, case) in it.cases.iter().enumerate() {
            if let Some(test) = &case.test {
                self.visit_expression(test);
            }
            let pos = case
                .consequent
                .first()
                .map_or(case.span.end, |s| s.span().start);
            let counter = self.branch_counter(id, idx);
            self.open(pos, format!("{counter};"));
            self.visit_block_statements(
                &case.consequent,
                Some(case.span.start),
                Some(case.span.end),
                Some(CounterRef::Branch { id, branch: idx }),
            );
        }
    }

    fn visit_try_statement(&mut self, it: &TryStatement<'a>) {
        self.visit_plain_block(&it.block, None);
        if let Some(handler) = &it.handler {
            self.visit_plain_block(&handler.body, Some(handler.span.start));
        }
        if let Some(finalizer) = &it.finalizer {
            self.visit_plain_block(finalizer, None);
        }
    }

    fn visit_for_statement(&mut self, it: &ForStatement<'a>) {
        if let Some(init) = &it.init {
            self.visit_for_statement_init(init);
        }
        if let Some(test) = &it.test {
            self.visit_expression(test);
        }
        if let Some(update) = &it.update {
            self.visit_expression(update);
        }
        self.visit_branch_or_loop_body(&it.body, String::new(), None);
    }

    fn visit_for_in_statement(&mut self, it: &ForInStatement<'a>) {
        self.visit_for_statement_left(&it.left);
        self.visit_expression(&it.right);
        self.visit_branch_or_loop_body(&it.body, String::new(), None);
    }

    fn visit_for_of_statement(&mut self, it: &ForOfStatement<'a>) {
        self.visit_for_statement_left(&it.left);
        self.visit_expression(&it.right);
        self.visit_branch_or_loop_body(&it.body, String::new(), None);
    }

    fn visit_while_statement(&mut self, it: &WhileStatement<'a>) {
        self.visit_expression(&it.test);
        self.visit_branch_or_loop_body(&it.body, String::new(), None);
    }

    fn visit_do_while_statement(&mut self, it: &DoWhileStatement<'a>) {
        self.visit_branch_or_loop_body(&it.body, String::new(), None);
        self.visit_expression(&it.test);
    }
}
