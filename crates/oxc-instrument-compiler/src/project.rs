//! 纯 Rust 多核并行项目构建器（基于 `rayon` + `walkdir` + `globset` + Oxc 单次解析管线）。

use std::{
    collections::{BTreeMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
};

use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use globset::{Glob, GlobSet, GlobSetBuilder};
use oxc_instrument::{FileMeta, InstrumentOptions};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use walkdir::WalkDir;

use crate::{
    compile::{CompileOptions, Jsx, compile_with_import_resolver},
    resolver::{ProjectResolver, diff_paths, normalize_path, relative_specifier, to_posix},
    tsconfig::{ParsedTsConfig, is_target_at_least_es2022, normalize_target},
};

const SCRIPT_EXTS: &[&str] = &["ts", "tsx", "mts", "js", "jsx", "mjs"];
const DEFAULT_OUT_DIR: &str = "dist-cov";

/// Sourcemap 输出模式
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SourceMapMode {
    /// 生成独立 `.map` 文件并追加 `//# sourceMappingURL=<name>.map`
    #[default]
    External,
    /// Base64 内联到 JS 产物末尾
    Inline,
    /// 不生成 sourcemap
    None,
}

/// 项目级编译插桩配置
#[derive(Clone, Debug)]
pub struct ProjectBuildOptions {
    /// 项目根目录（默认当前工作目录）
    pub cwd: PathBuf,
    /// `tsconfig.json` 路径（相对 `cwd` 或绝对路径），为空时自动检测 `<cwd>/tsconfig.json`
    pub tsconfig: Option<PathBuf>,
    /// 参与编译的文件 glob（优先于 tsconfig `include`）
    pub include: Option<Vec<String>>,
    /// 排除编译的文件 glob（默认排除 `node_modules`）
    pub exclude: Option<Vec<String>>,
    /// 源码根目录（默认取 tsconfig `rootDir` 或输入文件最长公共父目录）
    pub root_dir: Option<PathBuf>,
    /// 输出目录（默认取 tsconfig `outDir` 或 `dist-cov`）
    pub out_dir: Option<PathBuf>,
    /// 覆盖 tsconfig 的 target（如 `es2021` / `esnext`）
    pub target: Option<String>,
    /// Sourcemap 输出模式（为空时遵循 tsconfig，缺省 `External`）
    pub source_map: Option<SourceMapMode>,
    /// 是否改写项目内部导入路径（paths 别名、无扩展名、目录 index），默认 true
    pub resolve_imports: bool,
    /// 是否复制非脚本静态资源（如 `.json`），默认 true
    pub copy_assets: bool,
    /// 是否开启插桩，默认 true
    pub instrument_enabled: bool,
    /// 仅对命中这些 glob 的文件插桩（为空表示全部参与编译的脚本）
    pub instrument_include: Option<Vec<String>>,
    /// 不对命中这些 glob 的文件插桩（仍会被编译输出）
    pub instrument_exclude: Vec<String>,
    /// 插桩选项（`runtime` / `register_import` / `global_register` / `statements` / `functions` / `branches`）
    pub instrument: InstrumentOptions,
    /// 可选：将全部已插桩文件的 `FileMeta` 汇总写入 JSON 文件
    pub meta_out: Option<PathBuf>,
}

impl Default for ProjectBuildOptions {
    fn default() -> Self {
        Self {
            cwd: PathBuf::from("."),
            tsconfig: None,
            include: None,
            exclude: None,
            root_dir: None,
            out_dir: None,
            target: None,
            source_map: None,
            resolve_imports: true,
            copy_assets: true,
            instrument_enabled: true,
            instrument_include: None,
            instrument_exclude: Vec::new(),
            instrument: InstrumentOptions::default(),
            meta_out: None,
        }
    }
}

/// 单文件编译失败详情
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct BuildError {
    pub file: PathBuf,
    pub message: String,
}

/// 项目级构建结果汇总
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectBuildResult {
    pub out_dir: PathBuf,
    pub compiled: Vec<PathBuf>,
    pub instrumented: Vec<PathBuf>,
    pub copied: Vec<PathBuf>,
    pub meta_map: BTreeMap<String, FileMeta>,
    pub warnings: Vec<String>,
    pub errors: Vec<BuildError>,
}

/// 执行纯 Rust 多核并行项目编译与插桩
pub fn build_project(options: &ProjectBuildOptions) -> Result<ProjectBuildResult, String> {
    if options.instrument_enabled {
        options.instrument.validate()?;
    }

    let cwd = if options.cwd.is_absolute() {
        normalize_path(&options.cwd)
    } else {
        normalize_path(
            &std::env::current_dir()
                .map_err(|e| format!("无法获取当前目录：{e}"))?
                .join(&options.cwd),
        )
    };
    let resolve_from_cwd = |p: &Path| {
        if p.is_absolute() { normalize_path(p) } else { normalize_path(&cwd.join(p)) }
    };

    let mut warnings = Vec::new();

    // 1. 解析 tsconfig.json
    let tsconfig_path = match &options.tsconfig {
        Some(p) => {
            let full = resolve_from_cwd(p);
            if !full.exists() {
                return Err(format!("tsconfig 不存在：{}", full.display()));
            }
            Some(full)
        }
        None => {
            let default_path = cwd.join("tsconfig.json");
            default_path.exists().then_some(default_path)
        }
    };
    let parsed_ts = match &tsconfig_path {
        Some(p) => Some(ParsedTsConfig::load(p)?),
        None => None,
    };

    let mut compile_options = match &parsed_ts {
        Some(ts) => ts.to_compile_options(&mut warnings),
        None => {
            let target = normalize_target(options.target.as_deref(), &mut warnings);
            let use_define_for_class_fields =
                options.target.is_some() && is_target_at_least_es2022(&target);
            CompileOptions {
                target: Some(target),
                use_define_for_class_fields,
                ..Default::default()
            }
        }
    };
    if let (Some(ts), Some(target_override)) = (&parsed_ts, &options.target) {
        let normalized = normalize_target(Some(target_override.as_str()), &mut warnings);
        if ts.use_define_for_class_fields.is_none() {
            compile_options.use_define_for_class_fields = is_target_at_least_es2022(&normalized);
        }
        compile_options.target = Some(normalized);
    }

    let out_dir = match &options.out_dir {
        Some(p) => resolve_from_cwd(p),
        None => parsed_ts
            .as_ref()
            .and_then(|ts| ts.out_dir.as_ref())
            .map(|p| normalize_path(p))
            .unwrap_or_else(|| cwd.join(DEFAULT_OUT_DIR)),
    };

    let source_map_mode = options.source_map.unwrap_or_else(|| match &parsed_ts {
        Some(ts) if ts.inline_source_map == Some(true) => SourceMapMode::Inline,
        Some(ts) if ts.source_map == Some(false) => SourceMapMode::None,
        _ => SourceMapMode::External,
    });

    // 2. 扫描项目输入文件
    let include_patterns = options
        .include
        .clone()
        .or_else(|| parsed_ts.as_ref().and_then(|ts| ts.include.clone()))
        .unwrap_or_else(|| vec!["**/*".to_string()]);
    let mut exclude_patterns = options
        .exclude
        .clone()
        .or_else(|| parsed_ts.as_ref().and_then(|ts| ts.exclude.clone()))
        .unwrap_or_else(|| vec!["node_modules".to_string()]);
    if !exclude_patterns.iter().any(|p| p.contains("node_modules")) {
        exclude_patterns.push("node_modules".to_string());
    }

    let include_set = build_glob_set(&include_patterns, true)?;
    let exclude_set = build_glob_set(&exclude_patterns, true)?;

    let mut candidates = Vec::new();
    if let Some(ts) = &parsed_ts
        && let Some(ts_files) = &ts.files
        && options.include.is_none()
    {
        for f in ts_files {
            let p = Path::new(f);
            let full = if p.is_absolute() {
                normalize_path(p)
            } else {
                normalize_path(&ts.config_dir.join(p))
            };
            if full.is_file() {
                candidates.push(full);
            }
        }
    }

    for entry in WalkDir::new(&cwd)
        .into_iter()
        .filter_entry(|e| {
            let p = normalize_path(e.path());
            if p == out_dir {
                return false;
            }
            if e.file_name() == "node_modules" || e.file_name() == ".git" {
                return false;
            }
            true
        })
        .filter_map(Result::ok)
    {
        if !entry.file_type().is_file() {
            continue;
        }
        let full = normalize_path(entry.path());
        if full.starts_with(&out_dir) {
            continue;
        }
        let rel = to_posix(&diff_paths(&full, &cwd));
        if exclude_set.is_match(&rel) {
            continue;
        }
        if include_set.is_match(&rel) {
            candidates.push(full);
        }
    }

    let mut seen = HashSet::new();
    candidates.retain(|p| seen.insert(p.clone()));
    candidates.sort();

    if candidates.is_empty() {
        return Err(
            "没有找到需要编译的文件：请通过 --include 指定文件，或确保 tsconfig.json 包含有效源文件"
                .to_string(),
        );
    }

    let mut scripts = Vec::new();
    let mut assets = Vec::new();
    for file in &candidates {
        if is_declaration_file(file) {
            continue;
        }
        if is_cjs_file(file) {
            let rel = to_posix(&diff_paths(file, &cwd));
            warnings.push(format!("仅支持 ESM，跳过 {rel}"));
            continue;
        }
        if is_script_file(file) {
            scripts.push(file.clone());
        } else {
            assets.push(file.clone());
        }
    }

    let root_dir = match &options.root_dir {
        Some(p) => resolve_from_cwd(p),
        None => parsed_ts
            .as_ref()
            .and_then(|ts| ts.root_dir.as_ref())
            .map(|p| normalize_path(p))
            .unwrap_or_else(|| {
                let basis = if scripts.is_empty() { &candidates } else { &scripts };
                common_dir(basis)
            }),
    };

    let preserve_jsx = compile_options.jsx == Jsx::Preserve;
    let out_of = |file: &Path| -> Result<PathBuf, String> {
        output_path(file, &root_dir, &out_dir, preserve_jsx)
    };

    // 3. 解析自定义 runtime 路径（本地 runtime 文件自身不插桩，避免模块初始化循环递归）
    let runtime_raw = options
        .instrument
        .runtime
        .as_deref()
        .filter(|r| !r.is_empty() && *r != "istanbul");
    let runtime_file = runtime_raw.and_then(|r| {
        if r.starts_with("./") || r.starts_with("../") || Path::new(r).is_absolute() {
            Some(resolve_from_cwd(Path::new(r)))
        } else {
            None
        }
    });
    let script_set: HashSet<PathBuf> = scripts.iter().cloned().collect();

    let ins_include_set = options
        .instrument_include
        .as_ref()
        .map(|pats| build_glob_set(pats, false))
        .transpose()?;
    let ins_exclude_set = build_glob_set(&options.instrument_exclude, false)?;

    let should_instrument = |file: &Path| -> bool {
        if !options.instrument_enabled {
            return false;
        }
        if runtime_file.as_deref() == Some(file) {
            return false;
        }
        let rel = to_posix(&diff_paths(file, &cwd));
        if ins_exclude_set.is_match(&rel) {
            return false;
        }
        match &ins_include_set {
            Some(set) => set.is_match(&rel),
            None => true,
        }
    };

    // 4. 构建纯 Rust 导入解析器
    let mut targets: HashSet<PathBuf> = scripts.iter().cloned().collect();
    if options.copy_assets {
        targets.extend(assets.iter().cloned());
    }
    let resolver = ProjectResolver {
        base_url: parsed_ts.as_ref().and_then(|ts| ts.base_url.clone()),
        paths_base_dir: parsed_ts
            .as_ref()
            .map(|ts| ts.paths_base_dir.clone())
            .unwrap_or_else(|| cwd.clone()),
        paths: parsed_ts.as_ref().map(|ts| ts.paths.clone()).unwrap_or_default(),
        targets,
    };

    // 5. Rayon 多核并行编译与插桩
    let compiled = Mutex::new(Vec::<PathBuf>::new());
    let instrumented = Mutex::new(Vec::<PathBuf>::new());
    let meta_map = Mutex::new(BTreeMap::<String, FileMeta>::new());
    let errors = Mutex::new(Vec::<BuildError>::new());

    scripts.par_iter().for_each(|file| {
        let task = (|| -> Result<(bool, Option<FileMeta>), String> {
            let out_file = out_of(file)?;
            let source =
                fs::read_to_string(file).map_err(|e| format!("读取失败：{} ({e})", file.display()))?;
            let filename_str = file.to_string_lossy();

            let will_instrument = should_instrument(file);
            let ins_opts = if will_instrument {
                let mut ins = options.instrument.clone();
                ins.runtime = runtime_raw.map(|raw| match &runtime_file {
                    Some(rt_path) if script_set.contains(rt_path) => {
                        out_of(rt_path)
                            .map(|rt_out| relative_specifier(&out_file, &rt_out))
                            .unwrap_or_else(|_| raw.to_string())
                    }
                    Some(rt_path) => relative_specifier(&out_file, rt_path),
                    None => raw.to_string(),
                });
                Some(ins)
            } else {
                None
            };

            let mut file_compile_opts = compile_options.clone();
            file_compile_opts.instrument = ins_opts;
            file_compile_opts.source_map = source_map_mode != SourceMapMode::None;

            // 单次 AST 解析内同时完成导入说明符收集、AST 插桩、转换、导入改写与代码生成
            let import_resolver = options.resolve_imports.then(|| {
                |specifiers: &[String]| resolver.build_import_map(specifiers, file, |p| out_of(p).ok())
            });
            let output = compile_with_import_resolver(
                &source,
                &filename_str,
                &file_compile_opts,
                import_resolver,
            )?;
            let mut final_code = output.code;

            if let Some(parent) = out_file.parent() {
                fs::create_dir_all(parent)
                    .map_err(|e| format!("创建输出目录失败：{} ({e})", parent.display()))?;
            }

            if let Some(raw_map) = output.map {
                let patched = patch_sourcemap(&raw_map, file, &out_file)?;
                match source_map_mode {
                    SourceMapMode::Inline => {
                        let b64 = BASE64.encode(patched.as_bytes());
                        final_code.push_str(&format!(
                            "\n//# sourceMappingURL=data:application/json;charset=utf-8;base64,{b64}\n"
                        ));
                    }
                    SourceMapMode::External => {
                        let map_name = format!(
                            "{}.map",
                            out_file.file_name().unwrap_or_default().to_string_lossy()
                        );
                        final_code.push_str(&format!("\n//# sourceMappingURL={map_name}\n"));
                        let map_path = PathBuf::from(format!("{}.map", out_file.display()));
                        fs::write(&map_path, patched)
                            .map_err(|e| format!("写入 sourcemap 失败：{} ({e})", map_path.display()))?;
                    }
                    SourceMapMode::None => {}
                }
            }

            fs::write(&out_file, final_code)
                .map_err(|e| format!("写入输出文件失败：{} ({e})", out_file.display()))?;

            Ok((will_instrument, output.meta))
        })();

        match task {
            Ok((was_instrumented, meta)) => {
                compiled.lock().unwrap().push(file.clone());
                if was_instrumented {
                    instrumented.lock().unwrap().push(file.clone());
                    if let Some(m) = meta {
                        meta_map.lock().unwrap().insert(file.to_string_lossy().into_owned(), m);
                    }
                }
            }
            Err(message) => {
                errors.lock().unwrap().push(BuildError { file: file.clone(), message });
            }
        }
    });

    // 6. 并行复制非脚本静态资源
    let copied = Mutex::new(Vec::<PathBuf>::new());
    if options.copy_assets {
        assets.par_iter().for_each(|file| {
            let task = (|| -> Result<(), String> {
                let out_file = out_of(file)?;
                if let Some(parent) = out_file.parent() {
                    fs::create_dir_all(parent)
                        .map_err(|e| format!("创建资源目录失败：{} ({e})", parent.display()))?;
                }
                fs::copy(file, &out_file)
                    .map_err(|e| format!("复制资源失败：{} ({e})", file.display()))?;
                Ok(())
            })();
            match task {
                Ok(()) => copied.lock().unwrap().push(file.clone()),
                Err(message) => {
                    errors.lock().unwrap().push(BuildError { file: file.clone(), message });
                }
            }
        });
    }

    let mut compiled = compiled.into_inner().unwrap();
    let mut instrumented = instrumented.into_inner().unwrap();
    let mut copied = copied.into_inner().unwrap();
    let mut errors = errors.into_inner().unwrap();
    let meta_map = meta_map.into_inner().unwrap();

    compiled.sort();
    instrumented.sort();
    copied.sort();
    errors.sort_by(|a, b| a.file.cmp(&b.file));

    if let Some(meta_out) = &options.meta_out {
        let meta_path = resolve_from_cwd(meta_out);
        if let Some(parent) = meta_path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("创建元数据目录失败：{} ({e})", parent.display()))?;
        }
        let json = serde_json::to_string_pretty(&meta_map)
            .map_err(|e| format!("序列化 meta_map 失败：{e}"))?;
        fs::write(&meta_path, json)
            .map_err(|e| format!("写入元数据失败：{} ({e})", meta_path.display()))?;
    }

    Ok(ProjectBuildResult { out_dir, compiled, instrumented, copied, meta_map, warnings, errors })
}

fn patch_sourcemap(raw_map: &str, src_file: &Path, out_file: &Path) -> Result<String, String> {
    let mut map: Value = serde_json::from_str(raw_map).map_err(|e| e.to_string())?;
    if let Some(obj) = map.as_object_mut() {
        let file_name = out_file.file_name().unwrap_or_default().to_string_lossy().into_owned();
        let rel_source = to_posix(&diff_paths(
            src_file,
            out_file.parent().unwrap_or_else(|| Path::new(".")),
        ));
        obj.insert("file".to_string(), Value::String(file_name));
        obj.insert("sources".to_string(), Value::Array(vec![Value::String(rel_source)]));
    }
    serde_json::to_string(&map).map_err(|e| e.to_string())
}

fn build_glob_set(patterns: &[String], expand_bare_dirs: bool) -> Result<GlobSet, String> {
    let mut builder = GlobSetBuilder::new();
    for raw in patterns {
        let trimmed = raw.trim().trim_start_matches("./").trim_end_matches('/');
        if trimmed.is_empty() {
            continue;
        }
        builder.add(Glob::new(trimmed).map_err(|e| format!("无效 glob `{raw}`：{e}"))?);
        if expand_bare_dirs && !trimmed.contains('*') && !trimmed.contains('.') {
            let sub = format!("{trimmed}/**");
            builder.add(Glob::new(&sub).map_err(|e| format!("无效 glob `{sub}`：{e}"))?);
        }
    }
    builder.build().map_err(|e| format!("构建 glob 匹配器失败：{e}"))
}

fn is_declaration_file(path: &Path) -> bool {
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
    name.ends_with(".d.ts") || name.ends_with(".d.mts") || name.ends_with(".d.cts")
}

fn is_cjs_file(path: &Path) -> bool {
    matches!(path.extension().and_then(|e| e.to_str()), Some("cjs" | "cts"))
}

fn is_script_file(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|ext| SCRIPT_EXTS.contains(&ext))
}

fn common_dir(files: &[PathBuf]) -> PathBuf {
    let Some(first_dir) = files.first().and_then(|f| f.parent()) else {
        return PathBuf::from(".");
    };
    let mut prefix: Vec<_> = first_dir.components().collect();
    for file in &files[1..] {
        let dir = file.parent().unwrap_or_else(|| Path::new(""));
        let comps: Vec<_> = dir.components().collect();
        let mut i = 0;
        while i < prefix.len() && i < comps.len() && prefix[i] == comps[i] {
            i += 1;
        }
        prefix.truncate(i);
    }
    if prefix.is_empty() { PathBuf::from("/") } else { prefix.iter().collect() }
}

fn output_path(
    file: &Path,
    root_dir: &Path,
    out_dir: &Path,
    preserve_jsx: bool,
) -> Result<PathBuf, String> {
    let rel = file
        .strip_prefix(root_dir)
        .map_err(|_| format!("文件不在 rootDir（{}）下：{}", root_dir.display(), file.display()))?;
    let ext = file.extension().and_then(|e| e.to_str()).unwrap_or("");
    let out_ext = match ext {
        "mts" | "mjs" => "mjs",
        "tsx" | "jsx" if preserve_jsx => "jsx",
        e if SCRIPT_EXTS.contains(&e) => "js",
        other => other,
    };
    let mut out = out_dir.join(rel);
    if !out_ext.is_empty() {
        out.set_extension(out_ext);
    }
    Ok(out)
}
