//! 纯 Rust ESM 导入路径解析器：
//! 支持 `tsconfig.paths` 别名、`baseUrl`、省略扩展名、目录 `index` 以及 `.ts/.mts/.tsx` 相对路径改写。

use std::{
    collections::{HashMap, HashSet},
    path::{Component, Path, PathBuf},
};

const RESOLVE_EXTS: &[&str] = &[".ts", ".tsx", ".mts", ".js", ".jsx", ".mjs", ".json"];

/// 项目级导入解析上下文
#[derive(Clone, Debug)]
pub struct ProjectResolver {
    pub base_url: Option<PathBuf>,
    pub paths_base_dir: PathBuf,
    pub paths: HashMap<String, Vec<String>>,
    /// 本次构建覆盖的所有输入源文件绝对规范路径（脚本 + 复制的资源）
    pub targets: HashSet<PathBuf>,
}

impl ProjectResolver {
    /// 解析单个导入说明符，若命中本次构建的源文件集合则返回其绝对规范路径
    pub fn resolve_target(&self, specifier: &str, importer: &Path) -> Option<PathBuf> {
        // 1. 优先匹配 tsconfig.paths 别名
        if let Some(found) = self.resolve_paths_alias(specifier) {
            return Some(found);
        }

        // 2. 相对导入（`./` 或 `../`）
        if specifier.starts_with("./") || specifier.starts_with("../") || specifier == "." || specifier == ".." {
            let base = importer.parent().unwrap_or_else(|| Path::new("."));
            return self.probe_candidate(&base.join(specifier));
        }

        // 3. `baseUrl` 非相对导入
        if let Some(base_url) = &self.base_url {
            if let Some(found) = self.probe_candidate(&base_url.join(specifier)) {
                return Some(found);
            }
        }

        None
    }

    /// 批量构造单文件的 `import_map`（原说明符 -> 输出目录中合法 ESM 相对说明符）
    pub fn build_import_map<F>(
        &self,
        specifiers: &[String],
        importer: &Path,
        out_of: F,
    ) -> HashMap<String, String>
    where
        F: Fn(&Path) -> Option<PathBuf>,
    {
        let Some(from_out) = out_of(importer) else {
            return HashMap::new();
        };
        let mut map = HashMap::new();
        for specifier in specifiers {
            if map.contains_key(specifier) {
                continue;
            }
            let Some(target) = self.resolve_target(specifier, importer) else {
                continue;
            };
            let Some(to_out) = out_of(&target) else {
                continue;
            };
            let next = relative_specifier(&from_out, &to_out);
            if next != *specifier {
                map.insert(specifier.clone(), next);
            }
        }
        map
    }

    fn resolve_paths_alias(&self, specifier: &str) -> Option<PathBuf> {
        // 先尝试精确匹配，再尝试带 `*` 通配符的最长前缀匹配
        if let Some(replacements) = self.paths.get(specifier) {
            for target_pat in replacements {
                if let Some(found) = self.probe_candidate(&self.paths_base_dir.join(target_pat)) {
                    return Some(found);
                }
            }
        }

        let mut wildcard_matches: Vec<(usize, &str, &Vec<String>)> = self
            .paths
            .iter()
            .filter_map(|(pattern, replacements)| {
                let (prefix, suffix) = pattern.split_once('*')?;
                if specifier.starts_with(prefix)
                    && specifier.ends_with(suffix)
                    && specifier.len() >= prefix.len() + suffix.len()
                {
                    let matched = &specifier[prefix.len()..specifier.len() - suffix.len()];
                    Some((prefix.len(), matched, replacements))
                } else {
                    None
                }
            })
            .collect();
        wildcard_matches.sort_by(|a, b| b.0.cmp(&a.0));

        for (_, matched, replacements) in wildcard_matches {
            for target_pat in replacements {
                let expanded = target_pat.replace('*', matched);
                if let Some(found) = self.probe_candidate(&self.paths_base_dir.join(expanded)) {
                    return Some(found);
                }
            }
        }
        None
    }

    fn probe_candidate(&self, raw: &Path) -> Option<PathBuf> {
        let base = normalize_path(raw);

        // 1. 直接命中（如 `./a.ts` 或 `./data.json`）
        if self.targets.contains(&base) {
            return Some(base);
        }

        // 2. TypeScript NodeNext 常见写法：源码中写 `./foo.js` / `./foo.mjs`，实际文件为 `.ts` / `.tsx` / `.mts`
        if let Some(ext) = base.extension().and_then(|e| e.to_str()) {
            let mapped_exts: &[&str] = match ext {
                "js" => &["ts", "tsx", "js", "jsx"],
                "jsx" => &["tsx", "jsx"],
                "mjs" => &["mts", "mjs"],
                _ => &[],
            };
            for candidate_ext in mapped_exts {
                let p = base.with_extension(candidate_ext);
                if self.targets.contains(&p) {
                    return Some(p);
                }
            }
        }

        // 3. 补全扩展名（如 `./math` -> `./math.ts`）
        let base_str = base.to_string_lossy();
        for ext in RESOLVE_EXTS {
            let p = PathBuf::from(format!("{base_str}{ext}"));
            if self.targets.contains(&p) {
                return Some(p);
            }
        }

        // 4. 目录 index（如 `./utils` -> `./utils/index.ts`）
        for ext in RESOLVE_EXTS {
            let p = base.join(format!("index{ext}"));
            if self.targets.contains(&p) {
                return Some(p);
            }
        }

        None
    }
}

/// 词法规范化路径（消除 `.` 与 `..`，不要求路径存在磁盘）
pub fn normalize_path(path: &Path) -> PathBuf {
    let mut stack: Vec<Component<'_>> = Vec::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                if matches!(stack.last(), Some(Component::Normal(_))) {
                    stack.pop();
                } else {
                    stack.push(comp);
                }
            }
            other => stack.push(other),
        }
    }
    stack.iter().collect()
}

/// 将路径转为 POSIX `/` 风格字符串
pub fn to_posix(path: &Path) -> String {
    path.components()
        .map(|c| c.as_os_str().to_string_lossy())
        .collect::<Vec<_>>()
        .join("/")
        .replace("//", "/")
}

/// 计算 `from_file` 所在目录指向 `to_file` 的合法 ESM 相对导入说明符（始终带 `./` 或 `../`）
pub fn relative_specifier(from_file: &Path, to_file: &Path) -> String {
    let from_dir = from_file.parent().unwrap_or_else(|| Path::new(""));
    let rel = diff_paths(to_file, from_dir);
    let posix = rel
        .components()
        .filter_map(|c| match c {
            Component::Normal(s) => Some(s.to_string_lossy().into_owned()),
            Component::ParentDir => Some("..".to_string()),
            Component::CurDir => Some(".".to_string()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("/");
    if posix.starts_with("./") || posix.starts_with("../") || posix == "." || posix == ".." {
        posix
    } else {
        format!("./{posix}")
    }
}

/// 计算 `target` 相对于 `base` 目录的相对路径
pub fn diff_paths(target: &Path, base: &Path) -> PathBuf {
    let t = normalize_path(target);
    let b = normalize_path(base);
    let t_comps: Vec<Component<'_>> = t.components().collect();
    let b_comps: Vec<Component<'_>> = b.components().collect();

    let mut common = 0;
    while common < t_comps.len() && common < b_comps.len() && t_comps[common] == b_comps[common] {
        common += 1;
    }

    let mut out = PathBuf::new();
    for _ in common..b_comps.len() {
        out.push("..");
    }
    for comp in &t_comps[common..] {
        out.push(comp.as_os_str());
    }
    out
}
