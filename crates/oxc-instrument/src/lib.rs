//! `oxc-instrument` —— 纯 Rust 单文件 JS/TS 覆盖率插桩与 Oxc AST 级插桩插件。
//!
//! 提供两层能力：
//! 1. **单文件源码级插桩（`instrument` / `instrument_program`）**：基于 `oxc_parser` + `string_wizard`，
//!    保留原代码排版并产出高精度 boundary Sourcemap，适用于 Node.js JIT 单文件运行期插桩与前端插件。
//! 2. **Oxc AST 级原位插桩插件（`InstrumentPlugin` / `instrument_ast`）**：直接改写 Oxc `Program<'a>`，
//!    可直接嵌入 `Parser -> InstrumentPlugin -> SemanticBuilder -> Transformer -> Codegen` 单次解析编译管线。

pub mod analysis;
pub mod ast_plugin;
pub mod meta;
pub mod options;
pub mod remap;
pub mod source;

pub use ast_plugin::{InstrumentPlugin, instrument_ast};
pub use meta::{
    BlockMapping, BranchMapping, CounterRef, FileMeta, FunctionMapping, LineIndex, Position, Range,
    clean_path, content_hash, coverage_var_name, fnv1a,
};
pub use options::{AstInstrumentOutput, InstrumentOptions, InstrumentOutput};
pub use source::{instrument, instrument_program};

#[cfg(test)]
mod tests {
    use std::path::Path;

    use oxc_allocator::Allocator;
    use oxc_codegen::{Codegen, CodegenOptions};
    use oxc_parser::Parser;
    use oxc_semantic::SemanticBuilder;
    use oxc_span::SourceType;
    use oxc_transformer::{TransformOptions, Transformer};

    use super::*;

    const SAMPLE_TS: &str = r#"import type { Foo } from './foo'
export type Bar = { x: number }

export class Demo {
  value = 1
  constructor() {
    this.value = 2
  }
  make() {
    return (n: number) => {
      if (n > 0) {
        return this.value + n
      }
      return 0
    }
  }
}

export const pick = (v: number) => (v > 0 ? 'pos' : 'neg')
export const fallback = (v: string | null) => v ?? 'default'
"#;

    #[test]
    fn source_and_ast_plugin_produce_identical_file_meta() {
        let opts = InstrumentOptions {
            runtime: Some("oxc-instrument-traffic".to_string()),
            ..Default::default()
        };

        let src_out = instrument(SAMPLE_TS, "/src/demo.ts", &opts).expect("source instrument");

        let allocator = Allocator::default();
        let ret = Parser::new(&allocator, SAMPLE_TS, SourceType::ts().with_module(true)).parse();
        assert!(!ret.diagnostics.has_errors());
        let mut program = ret.program;
        let plugin = InstrumentPlugin::new(opts);
        let ast_out = plugin
            .instrument_ast(&allocator, &mut program, "/src/demo.ts")
            .expect("ast instrument");

        assert_eq!(src_out.coverage_var, ast_out.coverage_var);
        assert_eq!(src_out.meta, ast_out.meta);
        assert_eq!(src_out.meta_json, ast_out.meta_json);
    }

    #[test]
    fn ast_plugin_integrates_into_single_pass_oxc_pipeline() {
        let opts = InstrumentOptions {
            runtime: Some("oxc-instrument-traffic".to_string()),
            ..Default::default()
        };

        let allocator = Allocator::default();
        let path = Path::new("/src/demo.ts");
        let ret = Parser::new(&allocator, SAMPLE_TS, SourceType::ts().with_module(true)).parse();
        assert!(!ret.diagnostics.has_errors());
        let mut program = ret.program;

        let ast_out = InstrumentPlugin::new(opts)
            .instrument_ast(&allocator, &mut program, "/src/demo.ts")
            .expect("ast instrument");

        let scoping = SemanticBuilder::new()
            .with_excess_capacity(2.0)
            .with_enum_eval(true)
            .build(&program)
            .semantic
            .into_scoping();
        let transform_opts = TransformOptions::from_target("es2021").unwrap();
        let tr = Transformer::new(&allocator, path, &transform_opts)
            .build_with_scoping(scoping, &mut program);
        assert!(!tr.diagnostics.has_errors());

        let codegen = Codegen::new()
            .with_options(CodegenOptions {
                source_map_path: Some(path.to_path_buf()),
                ..CodegenOptions::default()
            })
            .build(&program);

        assert!(
            codegen.code.contains(
                "import { register as __oxc_cov_register } from \"oxc-instrument-traffic\""
            )
        );
        assert!(
            codegen
                .code
                .contains(&format!("{}.f(", ast_out.coverage_var))
        );
        assert!(
            codegen
                .code
                .contains(&format!("{}.s(", ast_out.coverage_var))
        );
        assert!(
            codegen
                .code
                .contains(&format!("{}.b(", ast_out.coverage_var))
        );
        assert!(!codegen.code.contains("export type Bar"));
        assert!(codegen.map.is_some());
    }

    #[test]
    fn rejects_conflicting_runtime_and_global_register() {
        let opts = InstrumentOptions {
            runtime: Some("oxc-instrument-traffic".to_string()),
            global_register: Some("__cov".to_string()),
            ..Default::default()
        };
        let err = instrument("const x = 1", "/src/a.js", &opts).err().unwrap();
        assert!(err.contains("cannot specify both"));

        let bad_import = InstrumentOptions {
            runtime: Some("oxc-instrument-traffic".to_string()),
            register_import: Some("register; evil()".to_string()),
            ..Default::default()
        };
        let err = instrument("const x = 1", "/src/a.js", &bad_import)
            .err()
            .unwrap();
        assert!(err.contains("invalid `registerImport`"));
    }

    #[test]
    fn preserves_directives_and_hashbang() {
        let out = instrument(
            "'use strict'\nconst a = 1\na",
            "/src/a.js",
            &InstrumentOptions::default(),
        )
        .expect("directive");
        assert!(out.code.starts_with("'use strict';var cov_"));

        let hb = instrument(
            "#!/usr/bin/env node\nconst a = 1",
            "/src/bin.js",
            &InstrumentOptions::default(),
        )
        .expect("hashbang");
        assert!(hb.code.starts_with("#!/usr/bin/env node\nvar cov_"));
    }

    #[test]
    fn ast_plugin_matches_source_meta_on_complex_control_flow() {
        let code = r#"'use strict'
function check(n: number) {
  if (n > 0) return 'pos'
  else if (n < 0) return 'neg'
  if (n === 0) n = 1
  for (let i = 0; i < n; i++) n += 0
  switch (n) {
    case 1:
    case 2:
      return 'small'
    default:
      return 'other'
  }
}
const make = () => ({ ok: true })
try {} catch (e) {} finally {}
export { check, make }
"#;
        for opts in [
            InstrumentOptions::default(),
            InstrumentOptions {
                runtime: Some("oxc-instrument-traffic".to_string()),
                register_import: Some("createCounter".to_string()),
                ..Default::default()
            },
            InstrumentOptions {
                global_register: Some("__myCov".to_string()),
                ..Default::default()
            },
        ] {
            let src_out = instrument(code, "/src/complex.ts", &opts).expect("source");

            let allocator = Allocator::default();
            let ret = Parser::new(&allocator, code, SourceType::ts().with_module(true)).parse();
            assert!(!ret.diagnostics.has_errors());
            let mut program = ret.program;
            let ast_out = InstrumentPlugin::new(opts.clone())
                .instrument_ast(&allocator, &mut program, "/src/complex.ts")
                .expect("ast");

            assert_eq!(src_out.meta, ast_out.meta);

            // 验证 AST 改写后的代码经 Transformer + Codegen 后仍能被 Oxc 再次无错解析
            let scoping = SemanticBuilder::new()
                .with_excess_capacity(2.0)
                .with_enum_eval(true)
                .build(&program)
                .semantic
                .into_scoping();
            let transform_opts = TransformOptions::from_target("es2021").unwrap();
            let tr = Transformer::new(&allocator, Path::new("/src/complex.ts"), &transform_opts)
                .build_with_scoping(scoping, &mut program);
            assert!(!tr.diagnostics.has_errors());
            let generated = Codegen::new().build(&program).code;

            let reparse_alloc = Allocator::default();
            let reparsed = Parser::new(&reparse_alloc, &generated, SourceType::mjs()).parse();
            assert!(
                !reparsed.diagnostics.has_errors(),
                "generated JS failed to parse:\n{generated}"
            );
            assert!(generated.starts_with("\"use strict\";"));
        }
    }
}
