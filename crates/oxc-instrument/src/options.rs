//! 插桩配置项与输出结果定义。

use oxc_sourcemap::SourceMap;
use oxc_syntax::identifier::is_identifier_name;

use crate::meta::FileMeta;

/// 插桩配置项（单文件源码级插桩与 Oxc AST 级插件共用）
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
    /// 当前代码到原始源码的 sourcemap JSON。传入后 `FileMeta` 坐标会映射回 `filename`
    pub input_source_map: Option<String>,
    /// 写入 `FileMeta.path` 与 Istanbul 覆盖率键的路径；默认使用 `filename`
    pub coverage_path: Option<String>,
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
            input_source_map: None,
            coverage_path: None,
        }
    }
}

impl InstrumentOptions {
    /// 校验配置合法性
    pub fn validate(&self) -> Result<(), String> {
        if self.runtime.is_some() && self.global_register.is_some() {
            return Err("cannot specify both `runtime` and `globalRegister`".to_string());
        }
        if let Some(name) = &self.register_import
            && !is_identifier_name(name)
        {
            return Err(format!("invalid `registerImport` identifier: `{name}`"));
        }
        Ok(())
    }

    /// 是否采用函数调用形式的计数器（`cov.s(id)`），而非 Istanbul 内联自增（`cov.s[id]++`）
    pub fn uses_callback_counter(&self) -> bool {
        self.runtime.is_some() || self.global_register.is_some()
    }
}

/// 单文件源码级插桩输出结果（面向 Node.js JIT / 单文件插桩场景）
pub struct InstrumentOutput {
    /// 插桩后的源码
    pub code: String,
    /// 插桩前后的精确 sourcemap（插桩代码 -> 原始源码）
    pub map: SourceMap<'static>,
    /// 生成的文件级覆盖率变量名（如 `cov_1a2b3c4d`）
    pub coverage_var: String,
    /// 结构化文件覆盖率元信息
    pub meta: FileMeta,
    /// 序列化后的 `FileMeta` JSON 字符串
    pub meta_json: String,
}

/// Oxc AST 原位插桩输出结果（无中间字符串输出，供 Oxc 编译管线直接使用）
pub struct AstInstrumentOutput {
    /// 生成的文件级覆盖率变量名（如 `cov_1a2b3c4d`）
    pub coverage_var: String,
    /// 结构化文件覆盖率元信息
    pub meta: FileMeta,
    /// 序列化后的 `FileMeta` JSON 字符串
    pub meta_json: String,
}
