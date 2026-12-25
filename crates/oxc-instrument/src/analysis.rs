//! 公共 AST 分析辅助函数：供源码级插桩与 Oxc AST 级插件共用。

use oxc_ast::ast::*;
use oxc_ast_visit::{Visit, walk};
use oxc_span::{GetSpan, Span};
use oxc_syntax::scope::ScopeFlags;

use crate::meta::LineIndex;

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

pub fn collect_nested_bodies<'a>(stmt: &Statement<'a>, out: &mut Vec<Span>) {
    let mut c = CarveCollector { spans: vec![] };
    c.visit_statement(stmt);
    out.extend(c.spans);
}

pub fn collect_nested_bodies_expr<'a>(expr: &Expression<'a>, out: &mut Vec<Span>) {
    let mut c = CarveCollector { spans: vec![] };
    c.visit_expression(expr);
    out.extend(c.spans);
}

/// 仅收集控制流语句头部条件表达式中的内层函数体（不进入循环/分支体）
pub fn collect_control_flow_header_carves<'a>(stmt: &Statement<'a>, out: &mut Vec<Span>) {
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

pub fn extract_class_declaration<'a>(stmt: &'a Statement<'a>) -> Option<&'a Class<'a>> {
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

pub fn is_exported_function_decl(stmt: &Statement) -> bool {
    match stmt {
        Statement::ExportDeclaration(d) => {
            matches!(d.declaration, Declaration::FunctionDeclaration(_))
        }
        Statement::ExportDefaultDeclaration(d) => {
            matches!(
                d.declaration,
                ExportDefaultDeclarationKind::FunctionDeclaration(_)
            )
        }
        _ => false,
    }
}

pub fn is_control_flow_statement(stmt: &Statement) -> bool {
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

pub fn is_terminator_statement(stmt: &Statement) -> bool {
    matches!(
        stmt,
        Statement::ReturnStatement(_)
            | Statement::ThrowStatement(_)
            | Statement::BreakStatement(_)
            | Statement::ContinueStatement(_)
    )
}

/// 判断声明是否为纯 TypeScript 语法（无运行期产物）
pub fn is_ts_only_declaration(decl: &Declaration) -> bool {
    match decl {
        Declaration::TSEnumDeclaration(e) => e.r#const || e.declare,
        Declaration::ClassDeclaration(c) => c.declare,
        Declaration::VariableDeclaration(v) => v.declare,
        Declaration::FunctionDeclaration(f) => f.declare || f.body.is_none(),
        _ => decl.is_typescript_syntax(),
    }
}

/// 不计入语句覆盖率的节点（与 istanbul 行为保持一致，同时正确跳过所有纯 TS 类型声明）
pub fn skip_statement(stmt: &Statement) -> bool {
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
            matches!(
                d.declaration,
                ExportDefaultDeclarationKind::FunctionDeclaration(_)
            ) || matches!(&d.declaration, ExportDefaultDeclarationKind::ClassDeclaration(c) if c.declare)
                || matches!(
                    &d.declaration,
                    ExportDefaultDeclarationKind::TSInterfaceDeclaration(_)
                )
        }
        Statement::TSEnumDeclaration(e) => e.r#const || e.declare,
        Statement::ClassDeclaration(c) => c.declare,
        Statement::VariableDeclaration(v) => v.declare,
        _ => stmt.is_typescript_syntax(),
    }
}

/// 判断表达式是否为函数表达式 / 箭头函数
pub fn is_function_expression(expr: &Expression) -> bool {
    matches!(
        expr.without_parentheses(),
        Expression::ArrowFunctionExpression(_) | Expression::FunctionExpression(_)
    )
}

/// 计算语句的头部 span：复合语句（class / if / loop / switch / try 等）不吞并子块范围
pub fn statement_header_span(lines: &LineIndex<'_>, stmt: &Statement) -> Span {
    if let Some(class) = extract_class_declaration(stmt) {
        return Span::new(stmt.span().start, class.body.span.start + 1);
    }
    if is_control_flow_statement(stmt) {
        return Span::new(stmt.span().start, control_flow_header_end(lines, stmt));
    }
    stmt.span()
}

/// 计算控制流语句头部的结束字节偏移（紧止于子块 `{` 或单语句体之前）
pub fn control_flow_header_end(lines: &LineIndex<'_>, stmt: &Statement) -> u32 {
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
            let bytes = lines.source().as_bytes();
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
    lines.trim_end(start, raw_end).max(start + 1)
}
