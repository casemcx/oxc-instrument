//! 覆盖率元信息数据结构（Istanbul 兼容 + goc 风格基本块）与通用定位/头部代码生成工具。

use std::collections::BTreeMap;

use oxc_span::Span;
use serde::{Deserialize, Serialize};
use serde_json::{Map, json};

use crate::options::InstrumentOptions;

/// 源码行列位置（line 从 1 开始，column 为 0-based UTF-16 偏移，符合 Istanbul 协议）
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Position {
    pub line: usize,
    pub column: usize,
}

/// 源码位置区间
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Range {
    pub start: Position,
    pub end: Position,
}

/// 函数元信息映射项
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct FunctionMapping {
    pub name: String,
    pub decl: Range,
    pub loc: Range,
    pub line: usize,
}

/// 分支元信息映射项
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct BranchMapping {
    pub loc: Range,
    #[serde(rename = "type")]
    pub kind: String,
    pub locations: Vec<Range>,
    pub line: usize,
}

/// 基本块绑定的底层计数器引用（复用已有 `s` / `f` / `b` 计数器，兼容自定义运行时协议）
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind")]
pub enum CounterRef {
    #[serde(rename = "s")]
    Statement { id: usize },
    #[serde(rename = "f")]
    Function { id: usize },
    #[serde(rename = "b")]
    Branch { id: usize, branch: usize },
}

/// goc 风格基本块映射项
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct BlockMapping {
    pub loc: Range,
    pub stmts: usize,
    pub counter: CounterRef,
}

/// 单文件覆盖率元信息（对应运行时协议 `FileMeta`）
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileMeta {
    pub path: String,
    pub hash: String,
    pub statement_map: BTreeMap<String, Range>,
    pub fn_map: BTreeMap<String, FunctionMapping>,
    pub branch_map: BTreeMap<String, BranchMapping>,
    pub block_map: BTreeMap<String, BlockMapping>,
}

impl FileMeta {
    /// 序列化为紧凑 JSON 字符串
    pub fn to_json_string(&self) -> String {
        serde_json::to_string(self).expect("FileMeta serialization cannot fail")
    }
}

/// 去掉 query/hash 后缀，用于推断 SourceType
pub fn clean_path(id: &str) -> &str {
    id.split(['?', '#']).next().unwrap_or(id)
}

/// 64 位 FNV-1a 哈希
pub fn fnv1a(bytes: &[u8]) -> u64 {
    bytes.iter().fold(0xcbf2_9ce4_8422_2325, |h, b| {
        (h ^ u64::from(*b)).wrapping_mul(0x0100_0000_01b3)
    })
}

/// 用文件名 FNV-1a 低 32 位生成确定性覆盖率变量名（如 `cov_1a2b3c4d`）
pub fn coverage_var_name(filename: &str) -> String {
    format!("cov_{:x}", fnv1a(filename.as_bytes()) & 0xffff_ffff)
}

/// 生成源码内容的 64 位十六进制校验和
pub fn content_hash(source: &str) -> String {
    format!("{:x}", fnv1a(source.as_bytes()))
}

/// 源码行索引：用于快速将字节偏移换算为 Istanbul UTF-16 行列号
pub struct LineIndex<'s> {
    source: &'s str,
    line_starts: Vec<u32>,
}

impl<'s> LineIndex<'s> {
    pub fn new(source: &'s str) -> Self {
        let line_starts = std::iter::once(0)
            .chain(source.match_indices('\n').map(|(i, _)| i as u32 + 1))
            .collect();
        Self {
            source,
            line_starts,
        }
    }

    pub fn source(&self) -> &'s str {
        self.source
    }

    /// 字节偏移 -> istanbul 位置（line 从 1 开始，column 为 UTF-16 偏移、从 0 开始）
    pub fn pos(&self, offset: u32) -> Position {
        let clamped = (offset as usize).min(self.source.len()) as u32;
        let line = self
            .line_starts
            .partition_point(|&s| s <= clamped)
            .saturating_sub(1);
        let start = self.line_starts[line] as usize;
        let column: usize = self.source[start..clamped as usize]
            .chars()
            .map(char::len_utf16)
            .sum();
        Position {
            line: line + 1,
            column,
        }
    }

    /// 将字节区间 Span 转换为 istanbul `{ start, end }` 范围
    pub fn loc(&self, span: Span) -> Range {
        Range {
            start: self.pos(span.start),
            end: self.pos(span.end),
        }
    }

    /// 获取 Span 起始位置所在的 1-based 行号
    pub fn line(&self, span: Span) -> usize {
        self.line_at(span.start)
    }

    /// 获取字节偏移所在的 1-based 行号
    pub fn line_at(&self, offset: u32) -> usize {
        let clamped = (offset as usize).min(self.source.len()) as u32;
        self.line_starts.partition_point(|&s| s <= clamped)
    }

    /// 去掉区间尾部的空白字符（用于控制流/类声明头部 span 精确截断）
    pub fn trim_end(&self, start: u32, end: u32) -> u32 {
        let bytes = self.source.as_bytes();
        let s = (start as usize).min(bytes.len());
        let mut e = (end as usize).min(bytes.len());
        while e > s && bytes[e - 1].is_ascii_whitespace() {
            e -= 1;
        }
        e as u32
    }
}

/// 统一的覆盖率元信息收集器（源码级插桩与 Oxc AST 级插件共用，确保两者元信息 100% 一致）
pub struct MetaCollector<'s> {
    pub lines: LineIndex<'s>,
    pub statements: Vec<Range>,
    pub functions: Vec<FunctionMapping>,
    pub branches: Vec<BranchMapping>,
    pub blocks: Vec<BlockMapping>,
    pub branch_sizes: Vec<usize>,
}

impl<'s> MetaCollector<'s> {
    pub fn new(source: &'s str) -> Self {
        Self {
            lines: LineIndex::new(source),
            statements: Vec::new(),
            functions: Vec::new(),
            branches: Vec::new(),
            blocks: Vec::new(),
            branch_sizes: Vec::new(),
        }
    }

    /// 登记语句并返回分配的 ID
    pub fn add_statement(&mut self, span: Span) -> usize {
        let id = self.statements.len();
        self.statements.push(self.lines.loc(span));
        id
    }

    /// 登记函数并返回分配的 ID
    pub fn add_function(
        &mut self,
        name: Option<&str>,
        pending_name: Option<String>,
        decl: Span,
        span: Span,
    ) -> usize {
        let id = self.functions.len();
        let resolved_name = name
            .map(str::to_string)
            .or(pending_name)
            .unwrap_or_else(|| format!("(anonymous_{id})"));
        self.functions.push(FunctionMapping {
            name: resolved_name,
            decl: self.lines.loc(decl),
            loc: self.lines.loc(span),
            line: self.lines.line(decl),
        });
        id
    }

    /// 登记分支并返回分配的 ID
    pub fn add_branch(&mut self, kind: &str, span: Span, locations: &[Span]) -> usize {
        let locs: Vec<Range> = locations.iter().map(|s| self.lines.loc(*s)).collect();
        self.branch_sizes.push(locs.len());
        self.branches.push(BranchMapping {
            loc: self.lines.loc(span),
            kind: kind.to_string(),
            locations: locs,
            line: self.lines.line(span),
        });
        self.branches.len() - 1
    }

    /// 登记一个 goc 风格基本块
    pub fn emit_block(&mut self, span: Span, stmts: usize, counter: CounterRef) {
        let end = self.lines.trim_end(span.start, span.end);
        if end <= span.start {
            return;
        }
        self.blocks.push(BlockMapping {
            loc: self.lines.loc(Span::new(span.start, end)),
            stmts,
            counter,
        });
    }

    /// 登记一个基本块，并将内部嵌套的函数体/类体区间镂空拆分为互不重叠的若干子块
    pub fn emit_carved_block(
        &mut self,
        start: u32,
        end: u32,
        stmts: usize,
        counter: CounterRef,
        carves: &[Span],
    ) {
        let end = self.lines.trim_end(start, end);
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
            if let Some(last) = merged.last_mut()
                && c.start <= last.end
            {
                last.end = last.end.max(c.end);
                continue;
            }
            merged.push(c);
        }

        let bytes = self.lines.source().as_bytes();
        let mut cursor = start;
        let mut stmts_assigned = false;

        // 跳过前导空白和紧跟内层块结束符后的标点（`;`, `,`, `)`, `]`）；
        // 若该行剩余全是标点与空白，则推进到下一行首个非空白字符，避免误把内层块尾行算作外层覆盖。
        let advance_tail = |pos: u32, limit: u32| -> u32 {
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
            i as u32
        };

        for c in merged {
            let seg_start = if cursor == start {
                cursor
            } else {
                advance_tail(cursor, c.start)
            };
            let seg_end = self.lines.trim_end(seg_start, c.start);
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
            let tail_end = self.lines.trim_end(tail_start, end);
            if tail_end > tail_start {
                let s = if !stmts_assigned { stmts } else { 0 };
                self.emit_block(Span::new(tail_start, tail_end), s, counter);
            }
        }
    }

    /// 组装标准 `FileMeta`
    pub fn build_meta(&self, path: &str, hash: &str) -> FileMeta {
        FileMeta {
            path: path.to_string(),
            hash: hash.to_string(),
            statement_map: indexed_map(&self.statements),
            fn_map: indexed_map(&self.functions),
            branch_map: indexed_map(&self.branches),
            block_map: indexed_map(&self.blocks),
        }
    }

    /// 生成文件头初始化代码：
    /// 1. `runtime` 模式：注入 ESM `import` 并调用运行时注册函数
    /// 2. `global_register` 模式：直接调用 `globalThis[name](meta)`
    /// 3. 默认 Istanbul 内联模式：初始化并复用 `globalThis.__coverage__[path]`
    pub fn build_header(
        &self,
        var: &str,
        path: &str,
        hash: &str,
        meta: &FileMeta,
        meta_json: &str,
        options: &InstrumentOptions,
    ) -> String {
        if let Some(runtime) = &options.runtime {
            let import_name = options.register_import.as_deref().unwrap_or("register");
            return format!(
                "import {{ {import_name} as __oxc_cov_register }} from {runtime};const {var} = __oxc_cov_register(JSON.parse({meta}));",
                import_name = import_name,
                runtime = json!(runtime),
                meta = json!(meta_json),
                var = var,
            );
        }
        if let Some(global_register) = &options.global_register {
            return format!(
                "const {var} = (typeof globalThis !== \"undefined\" ? globalThis : this)[{name}](JSON.parse({meta}));",
                var = var,
                name = json!(global_register),
                meta = json!(meta_json),
            );
        }
        // 使用 JSON.parse 解析字面量字符串，减小大型对象字面量的 JS 引擎解析开销
        let zeros = |n: usize| {
            (0..n)
                .map(|i| (i.to_string(), json!(0)))
                .collect::<Map<_, _>>()
        };
        let b: Map<_, _> = self
            .branch_sizes
            .iter()
            .enumerate()
            .map(|(i, n)| (i.to_string(), json!(vec![0; *n])))
            .collect();
        let data = json!({
            "path": path,
            "statementMap": &meta.statement_map,
            "fnMap": &meta.fn_map,
            "branchMap": &meta.branch_map,
            "blockMap": &meta.block_map,
            "s": zeros(self.statements.len()),
            "f": zeros(self.functions.len()),
            "b": b,
            "hash": hash,
        });
        let path_lit = json!(path);
        let data_lit = json!(data.to_string());
        format!(
            "var {var} = (function () {{ var path = {path_lit}; var hash = \"{hash}\"; \
             var g = typeof globalThis !== \"undefined\" ? globalThis : this; \
             var c = g.__coverage__ || (g.__coverage__ = {{}}); \
             if (!c[path] || c[path].hash !== hash) c[path] = JSON.parse({data_lit}); \
             return c[path]; }})();",
        )
    }
}

fn indexed_map<T: Clone>(items: &[T]) -> BTreeMap<String, T> {
    items
        .iter()
        .enumerate()
        .map(|(i, item)| (i.to_string(), item.clone()))
        .collect()
}
