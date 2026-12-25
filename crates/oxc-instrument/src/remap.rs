//! 将插桩 `FileMeta` 的位置按输入 sourcemap 映射回原始源码。
//!
//! 用于 Vite 等先编译再插桩的场景：计数器仍打在编译后的 JS 上，覆盖率坐标回到源文件。
//! 起点映射不到目标源文件的计数点从元信息中移除，但保留原计数器 id，避免 Istanbul 内联计数越界。

use std::path::{Component, Path, PathBuf};

use oxc_sourcemap::{LookupCursor, SourceMap, Token};

use crate::meta::{
    BlockMapping, BranchMapping, CounterRef, FileMeta, FunctionMapping, Position, Range,
};

const GENERATED_PREFIXES: [&str; 2] = ["_cache[", "const _hoisted_"];

/// 把 `meta` 中的编译后坐标映射回 `filename`。`map_json` 为当前代码到原始源码的 sourcemap。
pub fn remap_meta(
    meta: &FileMeta,
    code: &str,
    map_json: &str,
    filename: &str,
) -> Result<FileMeta, String> {
    let map = SourceMap::from_json_string(map_json)
        .map_err(|e| format!("invalid inputSourceMap: {e}"))?;
    Ok(Remapper::new(code, &map, filename).remap(meta))
}

struct Remapper<'a> {
    code: &'a str,
    line_starts: Vec<usize>,
    map: &'a SourceMap<'a>,
    self_sources: Vec<bool>,
}

impl<'a> Remapper<'a> {
    fn new(code: &'a str, map: &'a SourceMap<'a>, filename: &str) -> Self {
        let self_sources = map
            .get_sources()
            .map(|source| {
                source.is_some_and(|source| source_matches(source, filename, map.get_source_root()))
            })
            .collect();
        Self {
            code,
            line_starts: line_starts(code),
            map,
            self_sources,
        }
    }

    fn remap(&self, meta: &FileMeta) -> FileMeta {
        let mut cursor = self.map.lookup_cursor();
        let mut statement_map = std::collections::BTreeMap::new();
        for (key, range) in &meta.statement_map {
            if let Some(mapped) = self.map_range(*range, &mut cursor) {
                statement_map.insert(key.clone(), mapped);
            }
        }

        let mut fn_map = std::collections::BTreeMap::new();
        for (key, function) in &meta.fn_map {
            let Some(loc) = self.map_range(function.loc, &mut cursor) else {
                continue;
            };
            let decl = self.map_range(function.decl, &mut cursor).unwrap_or(loc);
            fn_map.insert(
                key.clone(),
                FunctionMapping {
                    name: function.name.clone(),
                    decl,
                    loc,
                    line: loc.start.line,
                },
            );
        }

        let mut branch_map = std::collections::BTreeMap::new();
        for (key, branch) in &meta.branch_map {
            let Some(loc) = self.map_range(branch.loc, &mut cursor) else {
                continue;
            };
            let locations = branch
                .locations
                .iter()
                .map(|range| self.map_range(*range, &mut cursor).unwrap_or(loc))
                .collect();
            branch_map.insert(
                key.clone(),
                BranchMapping {
                    loc,
                    kind: branch.kind.clone(),
                    locations,
                    line: loc.start.line,
                },
            );
        }

        let mut block_map = std::collections::BTreeMap::new();
        for (key, block) in &meta.block_map {
            let Some(loc) = self.map_range(block.loc, &mut cursor) else {
                continue;
            };
            let kept = match block.counter {
                CounterRef::Statement { id } => statement_map.contains_key(&id.to_string()),
                CounterRef::Function { id } => fn_map.contains_key(&id.to_string()),
                CounterRef::Branch { id, .. } => branch_map.contains_key(&id.to_string()),
            };
            if kept {
                block_map.insert(
                    key.clone(),
                    BlockMapping {
                        loc,
                        stmts: block.stmts,
                        counter: block.counter,
                    },
                );
            }
        }

        FileMeta {
            path: meta.path.clone(),
            hash: meta.hash.clone(),
            statement_map,
            fn_map,
            branch_map,
            block_map,
        }
    }

    fn map_range(&self, range: Range, cursor: &mut LookupCursor<'_>) -> Option<Range> {
        if self.is_generated(range.start) {
            return None;
        }
        let start = self.map_start(range.start, cursor)?;
        let end = self
            .map_pos(range.end, cursor)
            .filter(|end| !before(*end, start))
            .unwrap_or(start);
        Some(Range { start, end })
    }

    fn map_start(&self, pos: Position, cursor: &mut LookupCursor<'_>) -> Option<Position> {
        if let Some(mapped) = self.map_pos(pos, cursor) {
            return Some(mapped);
        }
        // 模板编译结果常见 `(_openBlock(), ...)`：起点本身没有映射时，跳过这段前缀再取下一个片段。
        let line = pos.line.checked_sub(1)? as u32;
        let token = cursor.lookup_token_approx(line, pos.column as u32)?;
        if token.get_dst_col() <= pos.column as u32 {
            return None;
        }
        let prefix = self.text_at(pos, token.get_dst_col() as usize - pos.column);
        if !is_open_block_prefix(prefix) {
            return None;
        }
        self.map_token(token)
    }

    fn map_pos(&self, pos: Position, cursor: &mut LookupCursor<'_>) -> Option<Position> {
        let line = pos.line.checked_sub(1)? as u32;
        let token = cursor.lookup_token(line, pos.column as u32)?;
        let mapped = self.map_token(token)?;
        Some(Position {
            line: mapped.line,
            column: mapped.column + pos.column.saturating_sub(token.get_dst_col() as usize),
        })
    }

    fn map_token(&self, token: Token) -> Option<Position> {
        let source_id = token.get_source_id()? as usize;
        if !self.self_sources.get(source_id).copied().unwrap_or(false) {
            return None;
        }
        Some(Position {
            line: token.get_src_line() as usize + 1,
            column: token.get_src_col() as usize,
        })
    }

    fn is_generated(&self, pos: Position) -> bool {
        let text = self.text_at(pos, 32);
        GENERATED_PREFIXES
            .iter()
            .any(|prefix| text.starts_with(prefix))
    }

    fn text_at(&self, pos: Position, max_chars: usize) -> &str {
        let Some(line) = self.code_line(pos.line) else {
            return "";
        };
        let start = byte_index(line, pos.column);
        let rest = &line[start..];
        let end = rest
            .char_indices()
            .nth(max_chars)
            .map(|(i, _)| i)
            .unwrap_or(rest.len());
        &rest[..end]
    }

    fn code_line(&self, line: usize) -> Option<&str> {
        let start = *self.line_starts.get(line.checked_sub(1)?)?;
        let end = self
            .line_starts
            .get(line)
            .copied()
            .unwrap_or(self.code.len());
        let slice = self.code.get(start..end)?;
        Some(
            slice
                .strip_suffix('\n')
                .unwrap_or(slice)
                .strip_suffix('\r')
                .unwrap_or(slice),
        )
    }
}

fn line_starts(code: &str) -> Vec<usize> {
    std::iter::once(0)
        .chain(code.match_indices('\n').map(|(i, _)| i + 1))
        .collect()
}

fn byte_index(line: &str, utf16_col: usize) -> usize {
    let mut units = 0;
    for (index, ch) in line.char_indices() {
        if units >= utf16_col {
            return index;
        }
        units += ch.len_utf16();
    }
    line.len()
}

fn before(a: Position, b: Position) -> bool {
    a.line < b.line || (a.line == b.line && a.column < b.column)
}

fn is_open_block_prefix(prefix: &str) -> bool {
    let trimmed = prefix.trim_start_matches([' ', '\t', '(']);
    trimmed.is_empty() || trimmed.starts_with("_openBlock(")
}

fn source_matches(source: &str, filename: &str, source_root: Option<&str>) -> bool {
    let source = strip_query(source.strip_prefix("file://").unwrap_or(source));
    let filename = strip_query(filename);
    if normalize(source) == normalize(filename) {
        return true;
    }
    let joined = if Path::new(source).is_absolute() {
        PathBuf::from(source)
    } else {
        let base = source_root
            .map(PathBuf::from)
            .or_else(|| Path::new(filename).parent().map(Path::to_path_buf))
            .unwrap_or_else(|| PathBuf::from("."));
        base.join(source)
    };
    if normalize_path(&joined) == normalize(filename) {
        return true;
    }
    // Vite 开发态偶发 `/src/Foo.vue` 这种站点根路径，按路径后缀对齐。
    let source_norm = normalize(source);
    let file_norm = normalize(filename);
    source_norm.starts_with('/') && file_norm.ends_with(&source_norm)
}

fn strip_query(path: &str) -> &str {
    path.split(['?', '#']).next().unwrap_or(path)
}

fn normalize(path: &str) -> String {
    normalize_path(Path::new(path))
}

fn normalize_path(path: &Path) -> String {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out.to_string_lossy().replace('\\', "/")
}

#[cfg(test)]
mod tests {
    use oxc_sourcemap::SourceMapBuilder;

    use crate::{InstrumentOptions, instrument};

    fn map_for(source_name: &str, original: &str, tokens: &[(u32, u32, u32, u32)]) -> String {
        let mut builder = SourceMapBuilder::default();
        let source_id = builder.add_source_and_content(source_name, original);
        for &(dst_line, dst_col, src_line, src_col) in tokens {
            builder.add_token(dst_line, dst_col, src_line, src_col, Some(source_id), None);
        }
        builder.into_sourcemap().to_json_string()
    }

    #[test]
    fn remaps_compiled_positions_back_to_original_source() {
        let original = "const n = 1\nif (n > 0) n\n";
        let compiled = "const n = 1;\nif (n > 0) n;\n";
        let map = map_for("/src/a.ts", original, &[(0, 0, 0, 0), (1, 0, 1, 0)]);
        let out = instrument(
            compiled,
            "/src/a.ts",
            &InstrumentOptions {
                input_source_map: Some(map),
                ..Default::default()
            },
        )
        .expect("instrument");

        assert_eq!(out.meta.statement_map["0"].start.line, 1);
        assert_eq!(out.meta.branch_map["0"].line, 2);
    }

    #[test]
    fn drops_generated_counters_but_keeps_istanbul_updates_safe() {
        let compiled = "const _hoisted_1 = 1;\nconst n = 1;\n";
        let map = map_for("/src/a.vue", "const n = 1\n", &[(0, 0, 0, 0), (1, 0, 0, 0)]);
        let out = instrument(
            compiled,
            "/src/a.vue",
            &InstrumentOptions {
                input_source_map: Some(map),
                ..Default::default()
            },
        )
        .expect("instrument");

        assert!(out.code.contains(".s[0]++"));
        assert!(out.code.contains(".s[1]++"));
        assert_eq!(out.meta.statement_map.len(), 1);
        assert!(out.meta.statement_map.contains_key("1"));
    }
}
