//! `oxc-instrument-compiler` —— 基于 Oxc 二开的纯 Rust Node.js 编译插桩器。
//!
//! 集成 `oxc-instrument` 的 Oxc AST 级原位插桩插件，在单次 AST 解析内完成：
//! `Parser -> InstrumentPlugin::instrument_ast -> SemanticBuilder -> Transformer -> ImportRewriter -> Codegen`
//!
//! 启用 `project` 特性时额外提供纯 Rust `tsconfig.json` 解析、路径别名改写与 `rayon` 多核并行项目构建。

#[cfg(feature = "cli")]
pub mod cli;
pub mod compile;
#[cfg(feature = "project")]
pub mod project;
#[cfg(feature = "project")]
pub mod resolver;
#[cfg(feature = "project")]
pub mod tsconfig;

pub use compile::{
    CompileOptions, CompileOutput, ImportRewriter, Jsx, OxcCompiler, build_transform_options,
    collect_import_specifiers, collect_import_specifiers_from_program, compile,
    compile_with_import_resolver,
};
pub use oxc_instrument;

#[cfg(feature = "project")]
pub use project::{
    BuildError, ProjectBuildOptions, ProjectBuildResult, SourceMapMode, build_project,
};
#[cfg(feature = "project")]
pub use resolver::{ProjectResolver, normalize_path, relative_specifier};
#[cfg(feature = "project")]
pub use tsconfig::ParsedTsConfig;

#[cfg(test)]
mod tests {
    use oxc_instrument::InstrumentOptions;
    use oxc_sourcemap::SourceMap;

    use super::*;

    const TS_SOURCE: &str = r#"import type { Foo } from './types.ts'
import { helper } from './helper.ts'
interface Point { x: number }
enum Kind { A, B }
export function pick(p: Point | null): number {
  return p?.x ?? -1
}
export const marker: string = 'MARKER'
export { helper, Kind }
"#;

    #[test]
    fn single_pass_compile_strips_types_lowers_syntax_and_preserves_sourcemap() {
        let out = compile(
            TS_SOURCE,
            "/src/a.ts",
            &CompileOptions {
                instrument: Some(InstrumentOptions::default()),
                target: Some("es2019".to_string()),
                rewrite_relative_import_extensions: true,
                source_map: true,
                ..Default::default()
            },
        )
        .expect("compile");

        assert!(!out.code.contains("interface Point"));
        assert!(!out.code.contains("import type"));
        assert!(out.code.contains("from \"./helper.js\""));
        assert!(out.code.contains("cov_"));
        assert!(out.meta.is_some());

        // 验证单段 Sourcemap 直接将产物中的 `'MARKER'` / `"MARKER"` 精确映射回原始 TS 第 7 行（0-based）
        let map_json = out.map.expect("sourcemap");
        let sm = SourceMap::from_json_string(&map_json).expect("valid sourcemap");
        let marker_line = out
            .code
            .lines()
            .position(|l| l.contains("'MARKER'") || l.contains("\"MARKER\""))
            .expect("marker line");
        let line_str = out.code.lines().nth(marker_line).unwrap();
        let marker_col = line_str
            .find("'MARKER'")
            .or_else(|| line_str.find("\"MARKER\""))
            .expect("marker col");
        let table = sm.generate_lookup_table();
        let token = sm
            .lookup_token(&table, marker_line as u32, marker_col as u32)
            .expect("sourcemap token");
        assert_eq!(token.get_src_line(), 7);
        assert_eq!(
            token.get_src_col() as usize,
            TS_SOURCE.lines().nth(7).unwrap().find("'MARKER'").unwrap()
        );
    }

    #[cfg(feature = "project")]
    #[test]
    fn pure_rust_project_build_resolves_paths_and_compiles_in_parallel() {
        use std::fs;
        use std::time::{SystemTime, UNIX_EPOCH};

        let stamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let root = std::env::temp_dir().join(format!("oxc-rust-compiler-test-{stamp}"));
        fs::create_dir_all(root.join("src/utils")).unwrap();

        fs::write(
            root.join("tsconfig.json"),
            r#"{
  // JSONC 注释与尾逗号测试
  "compilerOptions": {
    "target": "ES2020",
    "module": "ESNext",
    "paths": { "@/*": ["./src/*"] },
    "sourceMap": true,
  },
  "include": ["src"],
}"#,
        )
        .unwrap();

        fs::write(
            root.join("src/index.ts"),
            r#"import { add } from '@/math'
import { twice } from './utils'
export const run = async () => {
  const { triple } = await import('./utils/triple')
  return [add(1, 2), twice(2), triple(2)]
}
"#,
        )
        .unwrap();
        fs::write(root.join("src/math.ts"), "export const add = (a: number, b: number) => a + b\n")
            .unwrap();
        fs::write(root.join("src/utils/index.ts"), "export { twice } from './twice'\n").unwrap();
        fs::write(root.join("src/utils/twice.ts"), "export const twice = (n: number) => n * 2\n")
            .unwrap();
        fs::write(root.join("src/utils/triple.ts"), "export const triple = (n: number) => n * 3\n")
            .unwrap();
        fs::write(root.join("src/data.json"), "{\"ok\":true}\n").unwrap();

        let opts = ProjectBuildOptions {
            cwd: root.clone(),
            out_dir: Some(root.join("out")),
            instrument: InstrumentOptions {
                runtime: Some("oxc-instrument-traffic".to_string()),
                ..Default::default()
            },
            meta_out: Some(root.join("out/meta.json")),
            ..Default::default()
        };

        let res = build_project(&opts).expect("project build");
        assert!(res.errors.is_empty(), "errors: {:?}", res.errors);
        assert_eq!(res.compiled.len(), 5);
        assert_eq!(res.instrumented.len(), 5);
        assert_eq!(res.copied.len(), 1);
        assert_eq!(res.meta_map.len(), 5);
        assert!(root.join("out/meta.json").is_file());

        let index_js = fs::read_to_string(root.join("out/index.js")).unwrap();
        assert!(index_js.contains("from \"./math.js\""), "{index_js}");
        assert!(index_js.contains("from \"./utils/index.js\""), "{index_js}");
        assert!(index_js.contains("import(\"./utils/triple.js\")"), "{index_js}");
        assert!(index_js.contains("//# sourceMappingURL=index.js.map"));
        assert!(root.join("out/index.js.map").is_file());
        assert!(root.join("out/data.json").is_file());

        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(feature = "project")]
    #[test]
    fn tsconfig_extends_and_local_runtime_exclusion() {
        use std::fs;
        use std::time::{SystemTime, UNIX_EPOCH};

        let stamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let root = std::env::temp_dir().join(format!("oxc-rust-compiler-ext-{stamp}"));
        fs::create_dir_all(root.join("src")).unwrap();

        fs::write(
            root.join("tsconfig.base.json"),
            r#"{ "compilerOptions": { "target": "ES2020", "sourceMap": true } }"#,
        )
        .unwrap();
        // 故意省略 `.json` 扩展名，验证 `resolve_extends_path` 不会将 `./tsconfig.base` 误改为 `./tsconfig.json`
        fs::write(
            root.join("tsconfig.json"),
            r#"{ "extends": "./tsconfig.base", "include": ["src"] }"#,
        )
        .unwrap();
        fs::write(
            root.join("src/rt.ts"),
            "export function register() { return { s() {}, f() {}, b() {} } }\n",
        )
        .unwrap();
        fs::write(root.join("src/app.ts"), "export const v: number = 42\n").unwrap();
        fs::write(root.join("src/skip.ts"), "export const s: number = 1\n").unwrap();

        let opts = ProjectBuildOptions {
            cwd: root.clone(),
            out_dir: Some(root.join("dist")),
            instrument_exclude: vec!["src/skip.ts".to_string()],
            instrument: InstrumentOptions {
                runtime: Some("./src/rt.ts".to_string()),
                ..Default::default()
            },
            ..Default::default()
        };

        let res = build_project(&opts).expect("build");
        assert!(res.errors.is_empty(), "errors: {:?}", res.errors);
        assert_eq!(res.compiled.len(), 3);
        // 本地 runtime（src/rt.ts）与 exclude（src/skip.ts）均被跳过插桩，仅 src/app.ts 插桩
        assert_eq!(res.instrumented.len(), 1);
        assert!(res.instrumented[0].ends_with("app.ts"));

        let app_js = fs::read_to_string(root.join("dist/app.js")).unwrap();
        assert!(app_js.contains("from \"./rt.js\""), "{app_js}");
        let rt_js = fs::read_to_string(root.join("dist/rt.js")).unwrap();
        assert!(!rt_js.contains("__oxc_cov_register"), "{rt_js}");

        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(feature = "project")]
    #[test]
    fn missing_extends_warns_and_subdir_tsconfig_files_and_early_validation() {
        use std::fs;
        use std::path::PathBuf;
        use std::time::{SystemTime, UNIX_EPOCH};

        let stamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let root = std::env::temp_dir().join(format!("oxc-rust-compiler-warn-{stamp}"));
        fs::create_dir_all(root.join("configs")).unwrap();
        fs::create_dir_all(root.join("src")).unwrap();

        fs::write(
            root.join("configs/tsconfig.app.json"),
            r#"{
  "extends": "@nonexistent/tsconfig/base.json",
  "files": ["../src/only.ts"],
  "include": []
}"#,
        )
        .unwrap();
        fs::write(root.join("src/only.ts"), "export const x: number = 1\n").unwrap();

        // 1. 冲突的 runtime + global_register 应在并行循环之前提前失败
        let bad_res = build_project(&ProjectBuildOptions {
            cwd: root.clone(),
            tsconfig: Some(PathBuf::from("configs/tsconfig.app.json")),
            instrument: InstrumentOptions {
                runtime: Some("rt".to_string()),
                global_register: Some("__g".to_string()),
                ..Default::default()
            },
            ..Default::default()
        });
        assert!(bad_res.is_err());

        // 2. 子目录 tsconfig.files 相对 tsconfig 所在目录解析，且缺失 extends 产生 warning
        let res = build_project(&ProjectBuildOptions {
            cwd: root.clone(),
            tsconfig: Some(PathBuf::from("configs/tsconfig.app.json")),
            out_dir: Some(root.join("dist")),
            ..Default::default()
        })
        .expect("build");
        assert!(res.errors.is_empty(), "errors: {:?}", res.errors);
        assert_eq!(res.compiled.len(), 1);
        assert!(res.compiled[0].ends_with("only.ts"));
        assert!(
            res.warnings.iter().any(|w| w.contains("@nonexistent/tsconfig/base.json")),
            "expected missing extends warning, got: {:?}",
            res.warnings
        );

        let _ = fs::remove_dir_all(&root);
    }
}
