import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";
import { parse } from "yaml";
import type { CostsFile } from "../src/generate.ts";

const worker = fileURLToPath(new URL("../../workers/api/src/", import.meta.url));
const costs = parse(readFileSync(new URL("../costs.yaml", import.meta.url), "utf8")) as CostsFile;
const skuArgument: Readonly<Record<string, number>> = {
  actionPriceMicros: 1,
  estimatedCostMicros: 0,
  livePriceMicros: 1,
  meterApiRequest: 4,
  rentNanos: 1,
};

function nameOf(node: ts.Node): string | undefined {
  if (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
}

function unknownSkus(source: ts.SourceFile): string[] {
  const unknown: string[] = [];
  const check = (sku: string, node: ts.Node) => {
    if (Object.hasOwn(costs.skus, sku)) return;
    const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
    unknown.push(`${relative(worker, source.fileName)}:${line + 1}:${character + 1} ${sku}`);
  };
  const checkValue = (value: ts.Expression | undefined) => {
    if (!value) return;
    if (ts.isStringLiteralLike(value)) check(value.text, value);
    if (ts.isConditionalExpression(value)) {
      checkValue(value.whenTrue);
      checkValue(value.whenFalse);
    }
  };
  const visit = (node: ts.Node) => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) {
      // A partial template token has more text after the interpolation, so its end is
      // not a valid delimiter. SQL LIKE patterns with % are prefixes, not SKU names.
      const tag = /(?:^|[,'";\s])sku=([a-z0-9_]+)(?=$|[,'";\s])/g;
      const text = ts.isTemplateHead(node) || ts.isTemplateMiddle(node) ? node.text + "$" : node.text;
      for (const match of text.matchAll(tag)) check(match[1]!, node);
    }
    if ((ts.isPropertyAssignment(node) || ts.isVariableDeclaration(node) || ts.isParameter(node))
        && nameOf(node.name) === "sku") checkValue(node.initializer);
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
        && nameOf(node.left) === "sku") checkValue(node.right);
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const index = skuArgument[node.expression.text];
      if (index !== undefined) checkValue(node.arguments[index]);
    }
    if (ts.isPropertyAccessExpression(node) && ts.isPropertyAccessExpression(node.expression)
        && node.expression.name.text === "skus") check(node.name.text, node.name);
    if (ts.isElementAccessExpression(node) && nameOf(node.expression) === "skus") checkValue(node.argumentExpression);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return unknown;
}

it("uses only declared SKU literals in Worker pricing, refs, metadata, and SKU fields", () => {
  const found = readdirSync(worker, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts"))
    .flatMap((entry) => {
      const path = join(entry.parentPath, entry.name);
      return unknownSkus(ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true));
    });
  expect(found.sort()).toEqual([]);
});
