//! 纯 Rust `tsconfig.json` 解析器（支持 JSONC 注释、尾逗号与 `extends` 继承），完全脱离 `typescript` 依赖。

use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
};

use serde::Deserialize;

use crate::compile::{CompileOptions, Jsx};

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawTsConfig {
    extends: Option<String>,
    compiler_options: Option<RawCompilerOptions>,
    include: Option<Vec<String>>,
    exclude: Option<Vec<String>>,
    files: Option<Vec<String>>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawCompilerOptions {
    target: Option<String>,
    module: Option<String>,
    jsx: Option<String>,
    jsx_import_source: Option<String>,
    jsx_factory: Option<String>,
    jsx_fragment_factory: Option<String>,
    experimental_decorators: Option<bool>,
    emit_decorator_metadata: Option<bool>,
    use_define_for_class_fields: Option<bool>,
    verbatim_module_syntax: Option<bool>,
    rewrite_relative_import_extensions: Option<bool>,
    source_map: Option<bool>,
    inline_source_map: Option<bool>,
    root_dir: Option<String>,
    out_dir: Option<String>,
    base_url: Option<String>,
    paths: Option<HashMap<String, Vec<String>>>,
}

/// 解析合并后的 `tsconfig.json` 配置
#[derive(Clone, Debug, Default)]
pub struct ParsedTsConfig {
    pub config_dir: PathBuf,
    pub target: Option<String>,
    pub module: Option<String>,
    pub jsx: Option<String>,
    pub jsx_import_source: Option<String>,
    pub jsx_factory: Option<String>,
    pub jsx_fragment_factory: Option<String>,
    pub experimental_decorators: Option<bool>,
    pub emit_decorator_metadata: Option<bool>,
    pub use_define_for_class_fields: Option<bool>,
    pub verbatim_module_syntax: Option<bool>,
    pub rewrite_relative_import_extensions: Option<bool>,
    pub source_map: Option<bool>,
    pub inline_source_map: Option<bool>,
    pub root_dir: Option<PathBuf>,
    pub out_dir: Option<PathBuf>,
    pub base_url: Option<PathBuf>,
    pub paths_base_dir: PathBuf,
    pub paths: HashMap<String, Vec<String>>,
    pub include: Option<Vec<String>>,
    pub exclude: Option<Vec<String>>,
    pub files: Option<Vec<String>>,
    pub warnings: Vec<String>,
}

impl ParsedTsConfig {
    /// 从磁盘读取并解析 `tsconfig.json`（自动递归解析 `extends`）
    pub fn load(path: &Path) -> Result<Self, String> {
        let mut visited = HashSet::new();
        load_recursive(path, &mut visited)
    }

    /// 转换为 Oxc `CompileOptions` 并记录不兼容配置警告
    pub fn to_compile_options(&self, warnings: &mut Vec<String>) -> CompileOptions {
        warnings.extend(self.warnings.iter().cloned());
        if let Some(module) = &self.module {
            let lower = module.to_ascii_lowercase();
            if matches!(lower.as_str(), "commonjs" | "amd" | "umd") {
                warnings.push(format!("仅支持 ESM 输出，忽略 module: {module}"));
            }
        }

        let target = normalize_target(self.target.as_deref(), warnings);
        let (jsx, jsx_development) = match self.jsx.as_deref().map(str::to_ascii_lowercase).as_deref() {
            Some("preserve" | "react-native") => (Jsx::Preserve, false),
            Some("react") => (Jsx::Classic, false),
            Some("react-jsxdev") => (Jsx::Automatic, true),
            Some("react-jsx") | None => (Jsx::Automatic, false),
            Some(other) => {
                warnings.push(format!("未知 jsx 模式 {other}，回退为 automatic"));
                (Jsx::Automatic, false)
            }
        };

        let target_is_es2022_or_newer = is_target_at_least_es2022(&target);
        let use_define_for_class_fields = self
            .use_define_for_class_fields
            .unwrap_or(self.target.is_some() && target_is_es2022_or_newer);

        CompileOptions {
            instrument: None,
            target: Some(target),
            jsx,
            jsx_development,
            jsx_import_source: self.jsx_import_source.clone(),
            jsx_factory: self.jsx_factory.clone(),
            jsx_fragment_factory: self.jsx_fragment_factory.clone(),
            experimental_decorators: self.experimental_decorators.unwrap_or(false),
            emit_decorator_metadata: self.emit_decorator_metadata.unwrap_or(false),
            use_define_for_class_fields,
            verbatim_module_syntax: self.verbatim_module_syntax.unwrap_or(false),
            rewrite_relative_import_extensions: self
                .rewrite_relative_import_extensions
                .unwrap_or(false),
            source_map: false,
            import_map: HashMap::new(),
        }
    }
}

fn load_recursive(path: &Path, visited: &mut HashSet<PathBuf>) -> Result<ParsedTsConfig, String> {
    let canonical = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    if !visited.insert(canonical.clone()) {
        return Err(format!("tsconfig extends 存在循环引用：{}", path.display()));
    }

    let raw_text = fs::read_to_string(path)
        .map_err(|e| format!("无法读取 tsconfig {}：{e}", path.display()))?;
    let clean_json = strip_jsonc(&raw_text);
    let raw: RawTsConfig = serde_json::from_str(&clean_json)
        .map_err(|e| format!("tsconfig 解析失败 {}：{e}", path.display()))?;

    let dir = path.parent().unwrap_or_else(|| Path::new(".")).to_path_buf();
    let mut cfg = if let Some(ext) = &raw.extends {
        let ext_path = resolve_extends_path(&dir, ext);
        if ext_path.exists() {
            load_recursive(&ext_path, visited)?
        } else {
            let mut empty = ParsedTsConfig {
                config_dir: dir.clone(),
                paths_base_dir: dir.clone(),
                ..Default::default()
            };
            empty.warnings.push(format!(
                "tsconfig `{}` 继承的 `{ext}` 未在本地路径找到，已忽略该 extends",
                path.display()
            ));
            empty
        }
    } else {
        ParsedTsConfig {
            config_dir: dir.clone(),
            paths_base_dir: dir.clone(),
            ..Default::default()
        }
    };
    cfg.config_dir = dir.clone();

    if let Some(opts) = raw.compiler_options {
        if opts.target.is_some() {
            cfg.target = opts.target;
        }
        if opts.module.is_some() {
            cfg.module = opts.module;
        }
        if opts.jsx.is_some() {
            cfg.jsx = opts.jsx;
        }
        if opts.jsx_import_source.is_some() {
            cfg.jsx_import_source = opts.jsx_import_source;
        }
        if opts.jsx_factory.is_some() {
            cfg.jsx_factory = opts.jsx_factory;
        }
        if opts.jsx_fragment_factory.is_some() {
            cfg.jsx_fragment_factory = opts.jsx_fragment_factory;
        }
        if opts.experimental_decorators.is_some() {
            cfg.experimental_decorators = opts.experimental_decorators;
        }
        if opts.emit_decorator_metadata.is_some() {
            cfg.emit_decorator_metadata = opts.emit_decorator_metadata;
        }
        if opts.use_define_for_class_fields.is_some() {
            cfg.use_define_for_class_fields = opts.use_define_for_class_fields;
        }
        if opts.verbatim_module_syntax.is_some() {
            cfg.verbatim_module_syntax = opts.verbatim_module_syntax;
        }
        if opts.rewrite_relative_import_extensions.is_some() {
            cfg.rewrite_relative_import_extensions = opts.rewrite_relative_import_extensions;
        }
        if opts.source_map.is_some() {
            cfg.source_map = opts.source_map;
        }
        if opts.inline_source_map.is_some() {
            cfg.inline_source_map = opts.inline_source_map;
        }
        if let Some(root_dir) = opts.root_dir {
            cfg.root_dir = Some(dir.join(root_dir));
        }
        if let Some(out_dir) = opts.out_dir {
            cfg.out_dir = Some(dir.join(out_dir));
        }
        if let Some(base_url) = opts.base_url {
            cfg.base_url = Some(dir.join(base_url));
        }
        if let Some(paths) = opts.paths {
            cfg.paths = paths;
            cfg.paths_base_dir = cfg.base_url.clone().unwrap_or_else(|| dir.clone());
        }
    }

    if raw.include.is_some() {
        cfg.include = raw.include;
    }
    if raw.exclude.is_some() {
        cfg.exclude = raw.exclude;
    }
    if raw.files.is_some() {
        cfg.files = raw.files;
    }

    Ok(cfg)
}

fn resolve_extends_path(dir: &Path, extends: &str) -> PathBuf {
    let candidate = dir.join(extends);
    if candidate.is_file() {
        return candidate;
    }
    // 在路径末尾追加 `.json`，避免 `with_extension("json")` 将 `./tsconfig.base` 错误替换为 `./tsconfig.json`
    let mut with_json = candidate.as_os_str().to_os_string();
    with_json.push(".json");
    let with_json = PathBuf::from(with_json);
    if with_json.is_file() {
        return with_json;
    }
    candidate.join("tsconfig.json")
}

pub fn normalize_target(target: Option<&str>, warnings: &mut Vec<String>) -> String {
    let Some(raw) = target else {
        // 默认 es2021，确保产物直接兼容 Node >= 16
        return "es2021".to_string();
    };
    let lower = raw.to_ascii_lowercase();
    match lower.as_str() {
        "es3" | "es5" => {
            warnings.push(format!("target {raw} 低于 ES2015，按 es2015 输出"));
            "es2015".to_string()
        }
        "es6" => "es2015".to_string(),
        _ => lower,
    }
}

pub fn is_target_at_least_es2022(target: &str) -> bool {
    if target == "esnext" {
        return true;
    }
    target
        .strip_prefix("es")
        .and_then(|year| year.parse::<u32>().ok())
        .is_some_and(|year| year >= 2022)
}

/// 剥离 JSONC 单行/多行注释及对象/数组中的尾逗号，转换为标准 JSON
pub fn strip_jsonc(input: &str) -> String {
    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut no_comments = Vec::with_capacity(len);
    let mut i = 0;
    let mut in_string = false;

    while i < len {
        if in_string {
            let b = bytes[i];
            no_comments.push(b);
            if b == b'\\' && i + 1 < len {
                i += 1;
                no_comments.push(bytes[i]);
            } else if b == b'"' {
                in_string = false;
            }
            i += 1;
            continue;
        }
        if bytes[i] == b'"' {
            in_string = true;
            no_comments.push(b'"');
            i += 1;
            continue;
        }
        if bytes[i] == b'/' && i + 1 < len && bytes[i + 1] == b'/' {
            i += 2;
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if bytes[i] == b'/' && i + 1 < len && bytes[i + 1] == b'*' {
            i += 2;
            while i + 1 < len && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(len);
            continue;
        }
        no_comments.push(bytes[i]);
        i += 1;
    }

    // 去除对象/数组末尾多余逗号
    let mut out = Vec::with_capacity(no_comments.len());
    let mut j = 0;
    let n = no_comments.len();
    in_string = false;
    while j < n {
        if in_string {
            let b = no_comments[j];
            out.push(b);
            if b == b'\\' && j + 1 < n {
                j += 1;
                out.push(no_comments[j]);
            } else if b == b'"' {
                in_string = false;
            }
            j += 1;
            continue;
        }
        if no_comments[j] == b'"' {
            in_string = true;
            out.push(b'"');
            j += 1;
            continue;
        }
        if no_comments[j] == b',' {
            let mut k = j + 1;
            while k < n && no_comments[k].is_ascii_whitespace() {
                k += 1;
            }
            if k < n && matches!(no_comments[k], b'}' | b']') {
                j += 1;
                continue;
            }
        }
        out.push(no_comments[j]);
        j += 1;
    }

    String::from_utf8(out).unwrap_or_default()
}
