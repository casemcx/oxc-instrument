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

/// 插桩配置项
#[derive(Clone, Debug)]
pub struct InstrumentOptions {
    /// 计数器运行时模块说明符。生成 `import { <register_import> as __oxc_cov_register } from "<runtime>"`
    pub runtime: Option<String>,
    /// 运行时模块导出的注册函数名，默认 `"register"`
    pub register_import: Option<String>,
    /// 全局注册函数名（挂在 `globalThis[name]` 上），不生成 import，适合纯回调或 VM 场景
    pub global_register: Option<String>,
    /// 是否统计语句覆盖率
    pub statements: bool,
    /// 是否统计函数覆盖率
    pub functions: bool,
    /// 是否统计分支覆盖率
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
    /// 是否采用函数调用形式的计数器（`cov.s(id)`），而非 Istanbul 内联自增（`cov.s[id]++`）
    fn uses_callback_counter(&self) -> bool {
        self.runtime.is_some() || self.global_register.is_some()
    }
}

/// 单文件插桩输出结果
pub struct Output {
    /// 插桩后的代码
    pub code: String,
    /// 插桩前后的精确 sourcemap（插桩代码 -> 原始源码）
    pub map: SourceMap<'static>,
    /// 生成的文件级覆盖率变量名（如 `cov_1a2b3c4d`）
    pub coverage_var: String,
    /// 序列化后的 `FileMeta` JSON 字符串
    pub meta: String,
}

/// 对一段 JS/TS 源码执行 AST 遍历与源码级插桩
pub fn instrument(source: &str, filename: &str, options: &InstrumentOptions) -> Result<Output, String> {
    if options.runtime.is_some() && options.global_register.is_some() {
        return Err("cannot specify both `runtime` and `globalRegister`".to_string());
    }

    // 1. 解析源码为 AST（始终按 ESM 模块解析）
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
    // 用文件名 FNV-1a 低 32 位生成确定性变量名，避免与用户代码变量冲突
    let coverage_var = format!("cov_{:x}", fnv1a(filename.as_bytes()) & 0xffff_ffff);
    let mut ins = Instrumenter::new(source, coverage_var.clone(), options);
    ins.visit_program(&program);
    if let Some(err) = ins.error.take() {
        return Err(err);
    }

    // 2. 用源码内容哈希标识文件版本（用于覆盖率数据去重/失效判断）
    let hash = format!("{:x}", fnv1a(source.as_bytes()));
    let meta = ins.meta(filename, &hash);
    let meta_json = meta.to_string();

    // 3. 在文件头部注入初始化语句：位于指令（如 `"use strict"`）或 hashbang（`#!/usr/bin/env node`）之后
    //    指令可能没有尾部分号，hashbang 必须独占首行
    let (header_pos, sep) = match (program.directives.last(), &program.hashbang) {
        (Some(d), _) => (d.span.end, ";"),
        (None, Some(h)) => (h.span.end, "\n"),
        (None, None) => (0, ""),
    };
    let header = format!("{sep}{}", ins.header(filename, &hash, &meta_json));
    let Instrumenter { mut ms, .. } = ins;
    ms.prepend_left(header_pos, header).map_err(|e| e.to_string())?;

    // 4. 基于 string_wizard 生成高精度边界 sourcemap（包含原始 sourcesContent）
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

/// 64 位 FNV-1a 哈希，用于生成确定性的覆盖率变量名和源码内容校验和
fn fnv1a(bytes: &[u8]) -> u64 {
    bytes.iter().fold(0xcbf2_9ce4_8422_2325, |h, b| (h ^ u64::from(*b)).wrapping_mul(0x0100_0000_01b3))
}

/// 块覆盖率绑定的底层计数器引用（复用已有 `s` / `f` / `b` 计数器，兼容自定义运行时协议）
#[derive(Clone, Copy, Debug)]
enum CounterRef {
    Statement(usize),
    Function(usize),
    Branch(usize, usize),
}

impl CounterRef {
    fn to_json(self) -> Value {
        match self {
            Self::Statement(id) => json!({ "kind": "s", "id": id }),
            Self::Function(id) => json!({ "kind": "f", "id": id }),
            Self::Branch(id, branch) => json!({ "kind": "b", "id": id, "branch": branch }),
        }
    }
}

/// AST 插桩访问器：在遍历 AST 时收集覆盖率元信息并通过 `MagicString` 记录文本插入操作
struct Instrumenter<'s, 'o> {
    source: &'s str,
    options: &'o InstrumentOptions,
    ms: MagicString<'s>,
    /// 每一行起始字节偏移表，供二分查找快速换算行列号
    line_starts: Vec<u32>,
    /// 当前文件使用的覆盖率计数器变量名
    var: String,
    /// 已记录的语句位置映射列表
    statements: Vec<Value>,
    /// 已记录的函数位置与名称映射列表
    functions: Vec<Value>,
    /// 已记录的分支位置映射列表
    branches: Vec<Value>,
    /// goc 风格基本块位置映射列表（精确区间 + 语句数 + 绑定计数器）
    blocks: Vec<Value>,
    /// 每个分支节点包含的分支项数量（用于生成 Istanbul 内联模式的初始 0 数组）
    branch_sizes: Vec<usize>,
    /// 从 `const x = () => {}`、方法名、属性名推断出的下一个函数名
    pending_name: Option<String>,
    /// 类/对象方法的声明位置（方法名 span），避免 `fnMap.decl` 退化为整个方法体
    pending_decl: Option<Span>,
    /// 函数/方法基本块起始字节偏移（如 `export function` 或方法名起始处）
    pending_fn_start: Option<u32>,
    /// 记录遍历过程中发生的首次文本插入错误
    error: Option<String>,
}

impl<'s, 'o> Instrumenter<'s, 'o> {
    fn new(source: &'s str, var: String, options: &'o InstrumentOptions) -> Self {
        // 预先扫描所有换行符，构建行首字节偏移索引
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
            blocks: vec![],
            branch_sizes: vec![],
            pending_name: None,
            pending_decl: None,
            pending_fn_start: None,
            error: None,
        }
    }

    /// 字节偏移 -> istanbul 位置（line 从 1 开始，column 为 UTF-16 偏移、从 0 开始）
    fn pos(&self, offset: u32) -> Value {
        let clamped = (offset as usize).min(self.source.len()) as u32;
        let line = self.line_starts.partition_point(|&s| s <= clamped).saturating_sub(1);
        let start = self.line_starts[line] as usize;
        let column: usize = self.source[start..clamped as usize].chars().map(char::len_utf16).sum();
        json!({ "line": line + 1, "column": column })
    }

    /// 将字节区间 Span 转换为 istanbul `{ start, end }` 范围
    fn loc(&self, span: Span) -> Value {
        json!({ "start": self.pos(span.start), "end": self.pos(span.end) })
    }

    /// 获取 Span 起始位置所在的 1-based 行号
    fn line(&self, span: Span) -> usize {
        self.line_at(span.start)
    }

    /// 获取字节偏移所在的 1-based 行号
    fn line_at(&self, offset: u32) -> usize {
        let clamped = (offset as usize).min(self.source.len()) as u32;
        self.line_starts.partition_point(|&s| s <= clamped)
    }

    /// 去掉区间尾部的空白字符（用于控制流/类声明头部 span 精确截断）
    fn trim_end(&self, start: u32, mut end: u32) -> u32 {
        let bytes = self.source.as_bytes();
        let s = (start as usize).min(bytes.len());
        let mut e = (end as usize).min(bytes.len());
        while e > s && bytes[e - 1].is_ascii_whitespace() {
            e -= 1;
        }
        end = e as u32;
        end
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

    /// 登记一条语句并返回 `(id, 计数表达式)`（不含尾部分号，可用于表达式包装）
    fn add_statement_expr(&mut self, span: Span) -> (usize, String) {
        let id = self.statements.len();
        self.statements.push(self.loc(span));
        (id, self.counter('s', id, None))
    }

    /// 登记一条语句并返回 `(id, 计数语句)`（含尾部分号）
    fn add_statement_with_id(&mut self, span: Span) -> (usize, String) {
        let (id, expr) = self.add_statement_expr(span);
        (id, format!("{expr};"))
    }

    /// 登记一个 goc 风格基本块
    fn emit_block(&mut self, span: Span, stmts: usize, counter: CounterRef) {
        let end = self.trim_end(span.start, span.end);
        if end <= span.start {
            return;
        }
        self.blocks.push(json!({
            "loc": self.loc(Span::new(span.start, end)),
            "stmts": stmts,
            "counter": counter.to_json(),
        }));
    }

    /// 登记一个基本块，并将内部嵌套的函数体/类体区间镂空拆分为互不重叠的若干子块
    fn emit_carved_block(
        &mut self,
        start: u32,
        end: u32,
        stmts: usize,
        counter: CounterRef,
        carves: &[Span],
    ) {
        let end = self.trim_end(start, end);
        if end <= start {
            return;
        }

        // 过滤出严格落在 [start, end] 内的镂空区间并按起点排序、合并重叠区间
        let mut sorted: Vec<Span> = carves
            .iter()
            .copied()
            .filter(|c| c.start >= start && c.end <= end && c.start < c.end)
            .collect();
        if sorted.is_empty() {
            self.emit_block(Span::new(start, end), stmts, counter);
            return;
        }
        sorted.sort_by_key(|c| (c.start, std::cmp::Reverse(c.end)));
        let mut merged: Vec<Span> = Vec::with_capacity(sorted.len());
        for c in sorted {
            if let Some(last) = merged.last_mut() {
                if c.start <= last.end {
                    last.end = last.end.max(c.end);
                    continue;
                }
            }
            merged.push(c);
        }

        let bytes = self.source.as_bytes();
        let mut cursor = start;
        let mut stmts_assigned = false;

        // 跳过前导空白和紧跟内层块结束符后的标点（`;`, `,`, `)`, `]`）；
        // 若该行剩余全是标点与空白，则推进到下一行首个非空白字符，避免误把内层块尾行算作外层覆盖。
        let advance_tail = |mut pos: u32, limit: u32| -> u32 {
            let lim = (limit as usize).min(bytes.len());
            let mut i = (pos as usize).min(lim);
            while i < lim && matches!(bytes[i], b';' | b',' | b')' | b']' | b' ' | b'\t' | b'\r') {
                i += 1;
            }
            if i < lim && bytes[i] == b'\n' {
                i += 1;
                while i < lim && bytes[i].is_ascii_whitespace() {
                    i += 1;
                }
            }
            pos = i as u32;
            pos
        };

        for c in merged {
            let seg_start = if cursor == start { cursor } else { advance_tail(cursor, c.start) };
            let seg_end = self.trim_end(seg_start, c.start);
            if seg_end > seg_start {
                let s = if !stmts_assigned {
                    stmts_assigned = true;
                    stmts
                } else {
                    0
                };
                self.emit_block(Span::new(seg_start, seg_end), s, counter);
            }
            cursor = c.end;
        }

        if end > cursor {
            let tail_start = advance_tail(cursor, end);
            let tail_end = self.trim_end(tail_start, end);
            if tail_end > tail_start {
                let s = if !stmts_assigned { stmts } else { 0 };
                self.emit_block(Span::new(tail_start, tail_end), s, counter);
            }
        }
    }

    /// 登记一个分支节点及其各子分支位置，返回分配的分支 ID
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

    /// 生成指定分支 ID 与子分支索引的计数表达式
    fn branch_counter(&self, id: usize, idx: usize) -> String {
        self.counter('b', id, Some(idx))
    }

    /// 登记一个函数并返回 `(fn_id, 函数计数表达式)`；匿名函数会消费 `pending_name` 或回退为 `(anonymous_N)`
    fn add_function(&mut self, name: Option<&str>, decl: Span, span: Span) -> (usize, String) {
        let id = self.functions.len();
        let pending = self.pending_name.take();
        let name = name.map(str::to_string).or(pending).unwrap_or_else(|| format!("(anonymous_{id})"));
        self.functions.push(json!({
            "name": name,
            "decl": self.loc(decl),
            "loc": self.loc(span),
            "line": self.line(decl),
        }));
        (id, self.counter('f', id, None))
    }

    /// 函数体计数器插在 `{` 之后、所有指令（如 "use strict"）之后
    fn function_body_pos(body: &FunctionBody) -> u32 {
        body.directives.last().map_or(body.span.start + 1, |d| d.span.end)
    }

    /// 给 `if (a) b;` / `for (...) b;` 这类单语句体加上块和计数器，返回新增的语句 ID（如有）
    fn instrument_body(&mut self, body: &Statement, prefix: String) -> Option<usize> {
        if let Statement::BlockStatement(block) = body {
            // 已是代码块时只需在 `{` 后追加前缀计数器（块内语句由 visit_block_statements 处理）
            if !prefix.is_empty() {
                self.open(block.span.start + 1, prefix);
            }
            return None;
        }
        if prefix.is_empty() && !self.options.statements {
            return None;
        }
        // 单语句体不走 visit_block_statements，因此这里需要包裹 `{ ... }` 并补上语句计数器
        let span = body.span();
        let (sid, counter) = if self.options.statements {
            let hdr_span = self.statement_header_span(body);
            let (id, text) = self.add_statement_with_id(hdr_span);
            (Some(id), text)
        } else {
            (None, String::new())
        };
        self.open(span.start, format!("{{{prefix}{counter}"));
        self.close(span.end, "}");
        sid
    }

    /// 计算语句的头部 span：复合语句（class / if / loop / switch / try 等）不吞并子块范围
    fn statement_header_span(&self, stmt: &Statement) -> Span {
        if let Some(class) = extract_class_declaration(stmt) {
            return Span::new(stmt.span().start, class.body.span.start + 1);
        }
        if is_control_flow_statement(stmt) {
            return Span::new(stmt.span().start, self.control_flow_header_end(stmt));
        }
        stmt.span()
    }

    /// 计算控制流语句头部的结束字节偏移（紧止于子块 `{` 或单语句体之前）
    fn control_flow_header_end(&self, stmt: &Statement) -> u32 {
        let start = stmt.span().start;
        let raw_end = match stmt {
            Statement::IfStatement(s) => s.consequent.span().start,
            Statement::ForStatement(s) => s.body.span().start,
            Statement::ForInStatement(s) => s.body.span().start,
            Statement::ForOfStatement(s) => s.body.span().start,
            Statement::WhileStatement(s) => s.body.span().start,
            Statement::DoWhileStatement(s) => s.body.span().start,
            Statement::SwitchStatement(s) => {
                // switch (discriminant) { -> 止于 `{` 之前（包含 `)`）
                let bytes = self.source.as_bytes();
                let mut pos = (s.discriminant.span().end as usize).min(bytes.len());
                while pos < bytes.len() && bytes[pos] != b'{' {
                    pos += 1;
                }
                pos as u32
            }
            Statement::TryStatement(s) => s.block.span.start + 1,
            Statement::LabeledStatement(s) => s.body.span().start,
            Statement::BlockStatement(s) => s.span.start + 1,
            _ => stmt.span().end,
        };
        self.trim_end(start, raw_end).max(start + 1)
    }

    /// 把表达式包成 `(counter, expr)`，在不改变求值结果的前提下触发计数
    fn wrap_expression(&mut self, span: Span, counter: String) {
        self.open(span.start, format!("({counter}, "));
        self.close(span.end, ")");
    }

    /// 将数组转换为 istanbul 协议要求的字符串数字键对象 `{ "0": ..., "1": ... }`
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

    /// 组装标准 `FileMeta` JSON 对象（附加 goc 风格 `blockMap`）
    fn meta(&self, path: &str, hash: &str) -> Value {
        json!({
            "path": path,
            "hash": hash,
            "statementMap": self.indexed(&self.statements),
            "fnMap": self.indexed(&self.functions),
            "branchMap": self.indexed(&self.branches),
            "blockMap": self.indexed(&self.blocks),
        })
    }

    /// 根据模式生成文件头初始化代码：
    /// 1. `runtime` 模式：注入 ESM `import` 并调用运行时注册函数
    /// 2. `global_register` 模式：直接调用 `globalThis[name](meta)`
    /// 3. 默认 Istanbul 内联模式：初始化并复用 `globalThis.__coverage__[path]`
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
        // 使用 JSON.parse 解析字面量字符串，减小大型对象字面量的 JS 引擎解析开销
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
            "blockMap": self.indexed(&self.blocks),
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

    /// 遍历一个语句列表并构建对应的 goc 风格基本块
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
        let mut pending_container_start = if active.is_none() { container_start } else { None };
        let mut terminated = false;
        let len = stmts.len();

        for (idx, stmt) in stmts.iter().enumerate() {
            if skip_statement(stmt) {
                // 遇到非空跳过节点（如 FunctionDeclaration / export type）时截断当前块，避免跨过函数或类型体
                if !matches!(stmt, Statement::EmptyStatement(_)) {
                    if let Some(blk) = active.take() {
                        if blk.end > blk.start {
                            self.emit_carved_block(blk.start, blk.end, blk.stmts, blk.counter, &blk.carves);
                        }
                    }
                }
                if is_exported_function_decl(stmt) {
                    self.pending_fn_start = Some(stmt.span().start);
                }
                self.visit_statement(stmt);
                continue;
            }

            let stmt_counter = if self.options.statements {
                let hdr_span = self.statement_header_span(stmt);
                let (id, text) = self.add_statement_with_id(hdr_span);
                self.open(stmt.span().start, text);
                Some(id)
            } else {
                None
            };

            if let Some(class) = extract_class_declaration(stmt) {
                if let Some(blk) = active.take() {
                    if blk.end > blk.start {
                        self.emit_carved_block(blk.start, blk.end, blk.stmts, blk.counter, &blk.carves);
                    }
                }
                if let Some(sid) = stmt_counter {
                    let hdr_start = pending_container_start.take().unwrap_or(stmt.span().start);
                    let hdr_end = class.body.span.start + 1;
                    self.emit_block(Span::new(hdr_start, hdr_end), 1, CounterRef::Statement(sid));
                    let close_pos = class.body.span.end.saturating_sub(1);
                    if self.line_at(close_pos) > self.line_at(hdr_end) {
                        self.emit_block(Span::new(close_pos, class.body.span.end), 0, CounterRef::Statement(sid));
                    }
                }
                terminated = false;
            } else if is_control_flow_statement(stmt) {
                let hdr_end = self.control_flow_header_end(stmt);
                let hdr_start = pending_container_start.take().unwrap_or(stmt.span().start);
                let mut hdr_carves = vec![];
                collect_control_flow_header_carves(stmt, &mut hdr_carves);
                if let Some(mut blk) = active.take() {
                    blk.end = hdr_end;
                    blk.stmts += 1;
                    blk.carves.extend(hdr_carves);
                    self.emit_carved_block(blk.start, blk.end, blk.stmts, blk.counter, &blk.carves);
                } else if let Some(sid) = stmt_counter {
                    self.emit_carved_block(hdr_start, hdr_end, 1, CounterRef::Statement(sid), &hdr_carves);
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
                        counter: CounterRef::Statement(sid),
                        carves,
                    });
                }

                if is_terminator_statement(stmt) {
                    terminated = true;
                    // 若后方还有语句，提前截断当前块；若是最后一条语句，留到循环后延伸到容器 `}`
                    if idx + 1 < len {
                        if let Some(blk) = active.take() {
                            self.emit_carved_block(blk.start, blk.end, blk.stmts, blk.counter, &blk.carves);
                        }
                    }
                } else {
                    terminated = false;
                    // 语句内部含嵌套函数/类体且后面还有语句时（如连续的 `export const a = () => {}; export const b = () => {}`），
                    // 截断当前块，使后续语句独立归属各自的语句计数与 stmts
                    if has_carves && idx + 1 < len {
                        if let Some(blk) = active.take() {
                            self.emit_carved_block(blk.start, blk.end, blk.stmts, blk.counter, &blk.carves);
                        }
                    }
                }
            }

            self.visit_statement(stmt);
        }

        if let Some(mut blk) = active.take() {
            if let Some(end) = container_end {
                blk.end = blk.end.max(end);
            }
            self.emit_carved_block(blk.start, blk.end, blk.stmts, blk.counter, &blk.carves);
        } else if !terminated {
            if let (Some(end), Some(counter)) = (container_end, entry_counter) {
                let close_pos = end.saturating_sub(1);
                let last_end_line = stmts
                    .last()
                    .map_or(0, |s| self.line_at(s.span().end.saturating_sub(1)));
                if last_end_line > 0 && self.line_at(close_pos) > last_end_line {
                    self.emit_block(Span::new(close_pos, end), 0, counter);
                }
            }
        }
    }

    /// 处理无入口计数器的代码块（循环体、try/catch/finally、static 块等）；空块时补一个语句计数器
    fn visit_plain_block<'a>(&mut self, block: &BlockStatement<'a>, start_override: Option<u32>) {
        let start = start_override.unwrap_or(block.span.start);
        if block.body.is_empty() {
            if self.options.statements {
                let (sid, text) = self.add_statement_with_id(Span::new(start, block.span.end));
                self.open(block.span.start + 1, text);
                self.emit_block(Span::new(start, block.span.end), 0, CounterRef::Statement(sid));
            }
            return;
        }
        self.visit_block_statements(&block.body, Some(start), Some(block.span.end), None);
    }

    /// 处理 `if` / `else` 或循环的单个子体语句（既可能是 BlockStatement，也可能是单语句）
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
                self.visit_block_statements(&block.body, Some(block.span.start), Some(block.span.end), Some(counter));
            } else {
                self.visit_plain_block(block, None);
            }
            return;
        }

        let sid = self.instrument_body(body, prefix);
        let counter = branch_counter.or_else(|| sid.map(CounterRef::Statement));
        if let Some(counter) = counter {
            if let Some(class) = extract_class_declaration(body) {
                let hdr_end = class.body.span.start + 1;
                self.emit_block(Span::new(body.span().start, hdr_end), 1, counter);
            } else if is_control_flow_statement(body) {
                let hdr_end = self.control_flow_header_end(body);
                let mut carves = vec![];
                collect_control_flow_header_carves(body, &mut carves);
                self.emit_carved_block(body.span().start, hdr_end, 1, counter, &carves);
            } else {
                let mut carves = vec![];
                collect_nested_bodies(body, &mut carves);
                self.emit_carved_block(body.span().start, body.span().end, 1, counter, &carves);
            }
        }
        self.visit_statement(body);
    }
}

/// 收集表达式或语句中的直接内层函数体/类体区间（不再向内递归）
struct CarveCollector {
    spans: Vec<Span>,
}

impl<'a> Visit<'a> for CarveCollector {
    fn visit_object_property(&mut self, it: &ObjectProperty<'a>) {
        if it.method || it.kind != PropertyKind::Init {
            self.spans.push(it.span);
            return;
        }
        walk::walk_object_property(self, it);
    }

    fn visit_function(&mut self, it: &Function<'a>, _flags: ScopeFlags) {
        if let Some(body) = &it.body {
            self.spans.push(body.span);
        }
    }

    fn visit_arrow_function_expression(&mut self, it: &ArrowFunctionExpression<'a>) {
        self.spans.push(it.body.span());
    }

    fn visit_class(&mut self, it: &Class<'a>) {
        self.spans.push(it.body.span);
    }
}

fn collect_nested_bodies<'a>(stmt: &Statement<'a>, out: &mut Vec<Span>) {
    let mut c = CarveCollector { spans: vec![] };
    c.visit_statement(stmt);
    out.extend(c.spans);
}

fn collect_nested_bodies_expr<'a>(expr: &Expression<'a>, out: &mut Vec<Span>) {
    let mut c = CarveCollector { spans: vec![] };
    c.visit_expression(expr);
    out.extend(c.spans);
}

/// 仅收集控制流语句头部条件表达式中的内层函数体（不进入循环/分支体）
fn collect_control_flow_header_carves<'a>(stmt: &Statement<'a>, out: &mut Vec<Span>) {
    let mut c = CarveCollector { spans: vec![] };
    match stmt {
        Statement::IfStatement(s) => c.visit_expression(&s.test),
        Statement::WhileStatement(s) => c.visit_expression(&s.test),
        Statement::SwitchStatement(s) => c.visit_expression(&s.discriminant),
        Statement::ForStatement(s) => {
            if let Some(init) = &s.init {
                c.visit_for_statement_init(init);
            }
            if let Some(test) = &s.test {
                c.visit_expression(test);
            }
            if let Some(update) = &s.update {
                c.visit_expression(update);
            }
        }
        Statement::ForInStatement(s) => c.visit_expression(&s.right),
        Statement::ForOfStatement(s) => c.visit_expression(&s.right),
        _ => {}
    }
    out.extend(c.spans);
}

fn extract_class_declaration<'a>(stmt: &'a Statement<'a>) -> Option<&'a Class<'a>> {
    match stmt {
        Statement::ClassDeclaration(c) => Some(c),
        Statement::ExportDeclaration(d) => match &d.declaration {
            Declaration::ClassDeclaration(c) => Some(c),
            _ => None,
        },
        Statement::ExportDefaultDeclaration(d) => match &d.declaration {
            ExportDefaultDeclarationKind::ClassDeclaration(c) => Some(c),
            _ => None,
        },
        _ => None,
    }
}

fn is_exported_function_decl(stmt: &Statement) -> bool {
    match stmt {
        Statement::ExportDeclaration(d) => matches!(d.declaration, Declaration::FunctionDeclaration(_)),
        Statement::ExportDefaultDeclaration(d) => {
            matches!(d.declaration, ExportDefaultDeclarationKind::FunctionDeclaration(_))
        }
        _ => false,
    }
}

fn is_control_flow_statement(stmt: &Statement) -> bool {
    matches!(
        stmt,
        Statement::IfStatement(_)
            | Statement::ForStatement(_)
            | Statement::ForInStatement(_)
            | Statement::ForOfStatement(_)
            | Statement::WhileStatement(_)
            | Statement::DoWhileStatement(_)
            | Statement::SwitchStatement(_)
            | Statement::TryStatement(_)
            | Statement::LabeledStatement(_)
            | Statement::BlockStatement(_)
    )
}

fn is_terminator_statement(stmt: &Statement) -> bool {
    matches!(
        stmt,
        Statement::ReturnStatement(_)
            | Statement::ThrowStatement(_)
            | Statement::BreakStatement(_)
            | Statement::ContinueStatement(_)
    )
}

/// 判断声明是否为纯 TypeScript 语法（无运行期产物）
fn is_ts_only_declaration(decl: &Declaration) -> bool {
    match decl {
        Declaration::TSEnumDeclaration(e) => e.r#const || e.declare,
        Declaration::ClassDeclaration(c) => c.declare,
        Declaration::VariableDeclaration(v) => v.declare,
        Declaration::FunctionDeclaration(f) => f.declare || f.body.is_none(),
        _ => decl.is_typescript_syntax(),
    }
}

/// 不计入语句覆盖率的节点（与 istanbul 行为保持一致，同时正确跳过所有纯 TS 类型声明）
fn skip_statement(stmt: &Statement) -> bool {
    match stmt {
        Statement::ImportDeclaration(_)
        | Statement::ExportAllDeclaration(_)
        | Statement::ExportNamedDeclaration(_)
        | Statement::ExportFromDeclaration(_)
        | Statement::EmptyStatement(_)
        | Statement::FunctionDeclaration(_) => true,
        Statement::ExportDeclaration(d) => {
            matches!(d.declaration, Declaration::FunctionDeclaration(_))
                || is_ts_only_declaration(&d.declaration)
        }
        Statement::ExportDefaultDeclaration(d) => {
            matches!(d.declaration, ExportDefaultDeclarationKind::FunctionDeclaration(_))
                || matches!(&d.declaration, ExportDefaultDeclarationKind::ClassDeclaration(c) if c.declare)
                || matches!(&d.declaration, ExportDefaultDeclarationKind::TSInterfaceDeclaration(_))
        }
        Statement::TSEnumDeclaration(e) => e.r#const || e.declare,
        Statement::ClassDeclaration(c) => c.declare,
        Statement::VariableDeclaration(v) => v.declare,
        _ => stmt.is_typescript_syntax(),
    }
}

impl<'a> Visit<'a> for Instrumenter<'_, '_> {
    /// 模块顶层语句列表
    fn visit_program(&mut self, it: &Program<'a>) {
        self.visit_block_statements(&it.body, None, None, None);
    }

    /// 独立语句块 `{ ... }`
    fn visit_block_statement(&mut self, it: &BlockStatement<'a>) {
        self.visit_plain_block(it, None);
    }

    /// 类静态初始化块 `static { ... }`
    fn visit_static_block(&mut self, it: &StaticBlock<'a>) {
        if it.body.is_empty() {
            if self.options.statements {
                let (sid, text) = self.add_statement_with_id(it.span);
                let brace_pos = self.source[it.span.start as usize..it.span.end as usize]
                    .find('{')
                    .map_or(it.span.start, |i| it.span.start + i as u32);
                self.open(brace_pos + 1, text);
                self.emit_block(it.span, 0, CounterRef::Statement(sid));
            }
            return;
        }
        self.visit_block_statements(&it.body, Some(it.span.start), Some(it.span.end), None);
    }

    /// 普通函数声明、函数表达式与类/对象方法
    fn visit_function(&mut self, it: &Function<'a>, _flags: ScopeFlags) {
        let pending_decl = self.pending_decl.take();
        let pending_fn_start = self.pending_fn_start.take();
        self.visit_formal_parameters(&it.params);
        if let Some(body) = &it.body {
            let fn_counter = if self.options.functions {
                let decl = pending_decl.unwrap_or_else(|| it.id.as_ref().map_or(it.span, |id| id.span));
                let loc_span = pending_fn_start
                    .map(|s| Span::new(s, it.span.end))
                    .unwrap_or(it.span);
                let (fn_id, counter) =
                    self.add_function(it.id.as_ref().map(|id| id.name.as_str()), decl, loc_span);
                self.open(Self::function_body_pos(body), format!("{counter};"));
                Some(CounterRef::Function(fn_id))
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
            self.visit_block_statements(&body.statements, Some(block_start), Some(body.span.end), fn_counter);
        }
    }

    /// 箭头函数：简写表达式体改写为逗号表达式，块体则在函数体入口插入计数语句
    fn visit_arrow_function_expression(&mut self, it: &ArrowFunctionExpression<'a>) {
        self.pending_decl = None;
        self.pending_fn_start = None;
        self.visit_formal_parameters(&it.params);
        let fn_counter = if self.options.functions {
            let decl = Span::new(it.span.start, it.params.span.end);
            let (fn_id, counter) = self.add_function(None, decl, it.span);
            match it.body.as_expression() {
                Some(expr) => {
                    self.wrap_expression(expr.span(), counter);
                    let body_span = it.body.span();
                    let mut carves = vec![];
                    collect_nested_bodies_expr(expr, &mut carves);
                    self.emit_carved_block(body_span.start, body_span.end, 1, CounterRef::Function(fn_id), &carves);
                    self.visit_expression(expr);
                    return;
                }
                None => {
                    if let ArrowFunctionBody::FunctionBody(body) = &it.body {
                        self.open(Self::function_body_pos(body), format!("{counter};"));
                    }
                    Some(CounterRef::Function(fn_id))
                }
            }
        } else {
            None
        };
        match &it.body {
            ArrowFunctionBody::FunctionBody(body) => {
                self.visit_block_statements(&body.statements, Some(body.span.start), Some(body.span.end), fn_counter);
            }
            _ => walk::walk_arrow_function_body(self, &it.body),
        }
    }

    /// 从变量声明推断匿名函数名称（如 `const foo = () => {}`）
    fn visit_variable_declarator(&mut self, it: &VariableDeclarator<'a>) {
        let name = it.id.get_identifier_name().map(|n| n.to_string());
        self.name_next_function(name, it.init.as_ref());
        walk::walk_variable_declarator(self, it);
    }

    /// 从对象字面量属性推断函数名称与方法声明位置（如 `{ foo() {}, get x() {}, bar: () => {} }`）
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

    /// 从类字段定义推断函数名称，并对带初始化器的类字段进行语句与块插桩（如 `class A { x = 1; foo = () => {} }`）
    fn visit_property_definition(&mut self, it: &PropertyDefinition<'a>) {
        for dec in &it.decorators {
            self.visit_decorator(dec);
        }
        self.visit_property_key(&it.key);
        let name = it.key.static_name().map(|n| n.display().to_string());
        self.name_next_function(name, it.value.as_ref());
        if !it.declare {
            if let Some(init) = &it.value {
                if self.options.statements {
                    let (sid, counter_expr) = self.add_statement_expr(it.span);
                    self.wrap_expression(init.span(), counter_expr);
                    let mut carves = vec![];
                    collect_nested_bodies_expr(init, &mut carves);
                    self.emit_carved_block(it.span.start, it.span.end, 1, CounterRef::Statement(sid), &carves);
                }
            }
        }
        if let Some(init) = &it.value {
            self.visit_expression(init);
        }
    }

    /// 从类方法定义推断函数名称与方法声明位置（如 `class A { constructor() {} foo() {} }`）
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

    /// `if / else` 分支插桩：分别记录命中分支（0）与未命中/else 分支（1）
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
        let id = self.add_branch("if", it.span, &[it.consequent.span(), alt_span]);
        let (c0, c1) = (self.branch_counter(id, 0), self.branch_counter(id, 1));

        // 注意：无 else 时需先于 consequent 的 `}` 在 `it.span.end` 左侧插入 `else{...}`
        if it.alternate.is_none() {
            self.close(it.span.end, format!("else{{{c1};}}"));
        }
        self.visit_branch_or_loop_body(&it.consequent, format!("{c0};"), Some(CounterRef::Branch(id, 0)));
        if let Some(alt) = &it.alternate {
            self.visit_branch_or_loop_body(alt, format!("{c1};"), Some(CounterRef::Branch(id, 1)));
        }
    }

    /// 三元条件表达式 `test ? consequent : alternate` 分支插桩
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

    /// 逻辑短路表达式 `&&` / `||` / `??` 分支插桩：左右操作数各为一个分支项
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

    /// `switch` 分支插桩：在每个 `case` / `default` 子句首条语句前（或空 case 末尾）插入计数
    fn visit_switch_statement(&mut self, it: &SwitchStatement<'a>) {
        self.visit_expression(&it.discriminant);
        if !self.options.branches {
            for case in &it.cases {
                if let Some(test) = &case.test {
                    self.visit_expression(test);
                }
                self.visit_block_statements(&case.consequent, Some(case.span.start), Some(case.span.end), None);
            }
            return;
        }
        let spans: Vec<Span> = it.cases.iter().map(|c| c.span).collect();
        let id = self.add_branch("switch", it.span, &spans);
        for (idx, case) in it.cases.iter().enumerate() {
            if let Some(test) = &case.test {
                self.visit_expression(test);
            }
            let pos = case.consequent.first().map_or(case.span.end, |s| s.span().start);
            let counter = self.branch_counter(id, idx);
            self.open(pos, format!("{counter};"));
            self.visit_block_statements(
                &case.consequent,
                Some(case.span.start),
                Some(case.span.end),
                Some(CounterRef::Branch(id, idx)),
            );
        }
    }

    /// `try / catch / finally` 分别作为独立基本块处理
    fn visit_try_statement(&mut self, it: &TryStatement<'a>) {
        self.visit_plain_block(&it.block, None);
        if let Some(handler) = &it.handler {
            self.visit_plain_block(&handler.body, Some(handler.span.start));
        }
        if let Some(finalizer) = &it.finalizer {
            self.visit_plain_block(finalizer, None);
        }
    }

    // 以下各类循环体：先遍历循环头表达式，再为循环体构建独立基本块（单语句体补全 `{}`）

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
