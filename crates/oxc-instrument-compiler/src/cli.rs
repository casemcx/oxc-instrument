//! 共享 Rust CLI 实现：供原生二进制 `oxc-instrument-compiler` 与 napi-rs 绑定共用。
//!
//! 提供项目级并发编译插桩（`build`）以及单文件插桩（`instrument`）/编译（`compile`）。

use std::{
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
};

use clap::{Parser, Subcommand, ValueEnum};
use oxc_instrument::InstrumentOptions;

use crate::{CompileOptions, Jsx, ProjectBuildOptions, SourceMapMode, build_project, compile};

#[derive(Parser)]
#[command(
    name = "oxc-instrument-compiler",
    about = "纯 Rust Oxc 编译插桩器（支持单文件 JIT 插桩与多核并行项目编译）",
    version
)]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Copy, Clone, Debug, ValueEnum)]
enum CliSourceMap {
    External,
    Inline,
    None,
}

impl From<CliSourceMap> for SourceMapMode {
    fn from(v: CliSourceMap) -> Self {
        match v {
            CliSourceMap::External => Self::External,
            CliSourceMap::Inline => Self::Inline,
            CliSourceMap::None => Self::None,
        }
    }
}

#[derive(Copy, Clone, Debug, ValueEnum)]
enum CliJsx {
    Automatic,
    Classic,
    Preserve,
}

impl From<CliJsx> for Jsx {
    fn from(v: CliJsx) -> Self {
        match v {
            CliJsx::Automatic => Self::Automatic,
            CliJsx::Classic => Self::Classic,
            CliJsx::Preserve => Self::Preserve,
        }
    }
}

#[derive(Subcommand)]
enum Commands {
    /// 纯 Rust 多核并行编译并插桩整个 Node.js / TypeScript 项目
    Build {
        /// 项目工作目录
        #[arg(long, default_value = ".")]
        cwd: PathBuf,
        /// tsconfig.json 路径
        #[arg(long)]
        tsconfig: Option<PathBuf>,
        /// 输出目录（默认跟随 tsconfig outDir 或 dist-cov）
        #[arg(short, long)]
        out_dir: Option<PathBuf>,
        /// 源码根目录
        #[arg(long)]
        root_dir: Option<PathBuf>,
        /// 目标 ECMAScript 版本（如 es2021 / es2022 / esnext）
        #[arg(long)]
        target: Option<String>,
        /// 参与编译的文件 glob（可重复传入）
        #[arg(long)]
        include: Vec<String>,
        /// 排除编译的文件 glob（可重复传入）
        #[arg(long)]
        exclude: Vec<String>,
        /// 参与插桩的文件 glob（可重复传入）
        #[arg(long)]
        instrument_include: Vec<String>,
        /// 排除插桩的文件 glob（可重复传入）
        #[arg(long)]
        instrument_exclude: Vec<String>,
        /// 仅编译不插桩
        #[arg(long)]
        no_instrument: bool,
        /// 计数器运行时模块说明符（如 oxc-instrument-traffic）
        #[arg(long)]
        runtime: Option<String>,
        /// 运行时导出的注册函数名
        #[arg(long)]
        register_import: Option<String>,
        /// 全局注册函数名（与 --runtime 互斥）
        #[arg(long)]
        global_register: Option<String>,
        /// Sourcemap 输出模式
        #[arg(long, value_enum)]
        sourcemap: Option<CliSourceMap>,
        /// 禁用导入路径自动改写
        #[arg(long)]
        no_resolve_imports: bool,
        /// 禁用非脚本静态资源复制
        #[arg(long)]
        no_copy_assets: bool,
        /// 将所有已插桩文件的 FileMeta 汇总写入指定 JSON 路径
        #[arg(long)]
        meta_out: Option<PathBuf>,
    },

    /// 单文件源码级插桩（面向 JIT / 调试，不做 TS 语法转换）
    Instrument {
        /// 输入源文件路径
        file: PathBuf,
        /// 输出文件路径（不传则输出到 stdout）
        #[arg(short, long)]
        out: Option<PathBuf>,
        /// Sourcemap 输出路径
        #[arg(long)]
        map_out: Option<PathBuf>,
        /// FileMeta JSON 输出路径
        #[arg(long)]
        meta_out: Option<PathBuf>,
        /// 计数器运行时模块说明符
        #[arg(long)]
        runtime: Option<String>,
        /// 运行时导出的注册函数名
        #[arg(long)]
        register_import: Option<String>,
        /// 全局注册函数名
        #[arg(long)]
        global_register: Option<String>,
    },

    /// 单文件 Oxc 编译（单次解析 + 可选 AST 级插桩）
    Compile {
        /// 输入源文件路径
        file: PathBuf,
        /// 输出文件路径（不传则输出到 stdout）
        #[arg(short, long)]
        out: Option<PathBuf>,
        /// 目标 ECMAScript 版本
        #[arg(long, default_value = "es2021")]
        target: String,
        /// JSX 转换模式
        #[arg(long, value_enum)]
        jsx: Option<CliJsx>,
        /// 仅编译不插桩
        #[arg(long)]
        no_instrument: bool,
        /// 计数器运行时模块说明符
        #[arg(long)]
        runtime: Option<String>,
        /// 运行时导出的注册函数名
        #[arg(long)]
        register_import: Option<String>,
        /// 全局注册函数名
        #[arg(long)]
        global_register: Option<String>,
        /// Sourcemap 输出路径
        #[arg(long)]
        map_out: Option<PathBuf>,
        /// FileMeta JSON 输出路径
        #[arg(long)]
        meta_out: Option<PathBuf>,
    },
}

/// 解析并执行 CLI 命令，返回进程退出码（不直接调用 `std::process::exit`，便于 napi-rs 宿主安全收尾）
pub fn run_cli<I, T>(args: I) -> i32
where
    I: IntoIterator<Item = T>,
    T: Into<String>,
{
    let normalized = normalize_args(args);
    let exit_code = match Cli::try_parse_from(&normalized) {
        Ok(cli) => match run(cli) {
            Ok(()) => 0,
            Err(err) => {
                eprintln!("error: {err}");
                1
            }
        },
        Err(err) => {
            let _ = err.print();
            err.exit_code()
        }
    };
    let _ = io::stdout().flush();
    let _ = io::stderr().flush();
    exit_code
}

/// 当调用方省略子命令且直接传入选项（如 `--out-dir dist`）时，默认补全 `build` 子命令
fn normalize_args<I, T>(args: I) -> Vec<String>
where
    I: IntoIterator<Item = T>,
    T: Into<String>,
{
    let mut list: Vec<String> = args.into_iter().map(Into::into).collect();
    if list.is_empty() {
        list.push("oxc-instrument-compiler".to_string());
    }
    if let Some(first) = list.get(1) {
        let is_global_flag = matches!(first.as_str(), "-h" | "--help" | "-V" | "--version");
        if first.starts_with('-') && !is_global_flag {
            list.insert(1, "build".to_string());
        }
    }
    list
}

fn write_file_ensuring_dir(path: &Path, content: &str, label: &str) -> Result<(), String> {
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent)
            .map_err(|e| format!("创建{label}目录失败：{} ({e})", parent.display()))?;
    }
    fs::write(path, content).map_err(|e| format!("写入{label}失败：{} ({e})", path.display()))
}

fn run(cli: Cli) -> Result<(), String> {
    match cli.command {
        Commands::Build {
            cwd,
            tsconfig,
            out_dir,
            root_dir,
            target,
            include,
            exclude,
            instrument_include,
            instrument_exclude,
            no_instrument,
            runtime,
            register_import,
            global_register,
            sourcemap,
            no_resolve_imports,
            no_copy_assets,
            meta_out,
        } => {
            let opts = ProjectBuildOptions {
                cwd,
                tsconfig,
                include: (!include.is_empty()).then_some(include),
                exclude: (!exclude.is_empty()).then_some(exclude),
                root_dir,
                out_dir,
                target,
                source_map: sourcemap.map(Into::into),
                resolve_imports: !no_resolve_imports,
                copy_assets: !no_copy_assets,
                instrument_enabled: !no_instrument,
                instrument_include: (!instrument_include.is_empty()).then_some(instrument_include),
                instrument_exclude,
                instrument: InstrumentOptions {
                    runtime,
                    register_import,
                    global_register,
                    ..Default::default()
                },
                meta_out,
            };

            let res = build_project(&opts)?;
            for w in &res.warnings {
                eprintln!("warning: {w}");
            }
            for e in &res.errors {
                eprintln!("error [{}]: {}", e.file.display(), e.message);
            }
            println!(
                "编译 {} 个文件（插桩 {}），复制 {} 个文件 -> {}",
                res.compiled.len(),
                res.instrumented.len(),
                res.copied.len(),
                res.out_dir.display()
            );
            if !res.errors.is_empty() {
                return Err(format!("{} 个文件编译失败", res.errors.len()));
            }
            Ok(())
        }
        Commands::Instrument {
            file,
            out,
            map_out,
            meta_out,
            runtime,
            register_import,
            global_register,
        } => {
            let source =
                fs::read_to_string(&file).map_err(|e| format!("无法读取 {}：{e}", file.display()))?;
            let filename = file.to_string_lossy();
            let opts = InstrumentOptions {
                runtime,
                register_import,
                global_register,
                ..Default::default()
            };
            let result = oxc_instrument::instrument(&source, &filename, &opts)?;
            if let Some(p) = map_out {
                write_file_ensuring_dir(&p, &result.map.to_json_string(), "sourcemap")?;
            }
            if let Some(p) = meta_out {
                write_file_ensuring_dir(&p, &result.meta_json, "meta")?;
            }
            if let Some(p) = out {
                write_file_ensuring_dir(&p, &result.code, "输出文件")?;
            } else {
                print!("{}", result.code);
            }
            Ok(())
        }
        Commands::Compile {
            file,
            out,
            target,
            jsx,
            no_instrument,
            runtime,
            register_import,
            global_register,
            map_out,
            meta_out,
        } => {
            let source =
                fs::read_to_string(&file).map_err(|e| format!("无法读取 {}：{e}", file.display()))?;
            let filename = file.to_string_lossy();
            let opts = CompileOptions {
                instrument: (!no_instrument).then_some(InstrumentOptions {
                    runtime,
                    register_import,
                    global_register,
                    ..Default::default()
                }),
                target: Some(target),
                jsx: jsx.map(Into::into).unwrap_or_default(),
                source_map: map_out.is_some(),
                ..Default::default()
            };
            let result = compile(&source, &filename, &opts)?;
            if let (Some(p), Some(map)) = (map_out, result.map) {
                write_file_ensuring_dir(&p, &map, "sourcemap")?;
            }
            if let (Some(p), Some(meta_json)) = (meta_out, result.meta_json) {
                write_file_ensuring_dir(&p, &meta_json, "meta")?;
            }
            if let Some(p) = out {
                write_file_ensuring_dir(&p, &result.code, "输出文件")?;
            } else {
                print!("{}", result.code);
            }
            Ok(())
        }
    }
}
