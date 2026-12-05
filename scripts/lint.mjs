import { readdirSync, readFileSync } from "node:fs"
import { dirname, join, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const targets = ["src", "test"]

/** @type {Array<{ file: string; line: number; column: number; rule: string; snippet: string }>} */
const violations = []

for (const target of targets) {
  const base = join(root, target)
  const entries = readdirSync(base, { recursive: true })
    .map(String)
    .filter((entry) => entry.endsWith(".ts"))
    .sort()

  for (const entry of entries) {
    const filename = join(base, entry)
    const relPath = relative(root, filename).split(sep).join("/")
    const source = ts.createSourceFile(
      filename,
      readFileSync(filename, "utf8"),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    )

    /** @param {ts.Node} node */
    const visit = (node) => {
      if (ts.isNonNullExpression(node)) {
        const pos = source.getLineAndCharacterOfPosition(node.getStart(source))
        violations.push({
          file: relPath,
          line: pos.line + 1,
          column: pos.character + 1,
          rule: "no-non-null-assertion",
          snippet: node.getText(source).replace(/\s+/gu, " ").slice(0, 80),
        })
      } else if ((ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) && !ts.isConstTypeReference(node.type)) {
        const pos = source.getLineAndCharacterOfPosition(node.getStart(source))
        violations.push({
          file: relPath,
          line: pos.line + 1,
          column: pos.character + 1,
          rule: "no-type-assertion",
          snippet: node.getText(source).replace(/\s+/gu, " ").slice(0, 80),
        })
      }
      ts.forEachChild(node, visit)
    }

    visit(source)
  }
}

if (violations.length > 0) {
  for (const item of violations) {
    console.error(`${item.file}:${item.line}:${item.column} [${item.rule}] 禁止使用非空断言或类型断言（仅允许 as const 与 satisfies）：${item.snippet}`)
  }
  process.exitCode = 1
}
