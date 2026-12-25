import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";
import { MAX_ATTACHMENTS, MAX_MESSAGE_BYTES } from "../../sdk/js/src/protocol/envelope.ts";
import { DEFAULT_KEPT_FACTOR, DEFAULT_MAX_MARGIN, type CostsFile } from "../src/generate.ts";

const worker = fileURLToPath(new URL("../../workers/api/src/", import.meta.url));
const costs = parse(readFileSync(new URL("../costs.yaml", import.meta.url), "utf8")) as CostsFile;
const skuArgument: Readonly<Record<string, number>> = {
  actionPriceMicros: 1,
  estimatedCostMicros: 0,
  livePriceMicros: 1,
  meterApiRequest: 4,
  rentNanos: 1,
};

const namedLimits: ReadonlyMap<string, readonly [number, string]> = new Map([
  ["MESSAGE_BYTES", [MAX_MESSAGE_BYTES, "MAX_MESSAGE_BYTES"]],
  ["MAX_MESSAGE_BYTES", [MAX_MESSAGE_BYTES, "MAX_MESSAGE_BYTES"]],
  ["MAX_ATTACHMENTS", [MAX_ATTACHMENTS, "MAX_ATTACHMENTS"]],
  ["kept_factor", [DEFAULT_KEPT_FACTOR, "DEFAULT_KEPT_FACTOR"]],
  ["keptFactor", [DEFAULT_KEPT_FACTOR, "DEFAULT_KEPT_FACTOR"]],
  ["max_margin", [DEFAULT_MAX_MARGIN, "DEFAULT_MAX_MARGIN"]],
  ["maxMargin", [DEFAULT_MAX_MARGIN, "DEFAULT_MAX_MARGIN"]],
]);

function nameOf(node: ts.Node): string | undefined {
  if (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
}

function repeatedLimits(source: ts.SourceFile) {
  const found: { expression: string; line: number; constant: string }[] = [];
  const check = (node: ts.Expression | undefined, context: ts.Node, limit: number, constant: string) => {
    if (node && ts.isNumericLiteral(node) && Number(node.text) === limit) {
      found.push({ expression: context.getText(source), line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, constant });
    }
  };
  const checkNamed = (node: ts.Expression | undefined, context: ts.Node, key: string | undefined) => {
    const limit = key && namedLimits.get(key);
    if (limit) check(node, context, ...limit);
  };
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node)) {
      const key = nameOf(node.name);
      checkNamed(node.initializer, node, key);
      if (key === "message" && node.initializer && ts.isCallExpression(node.initializer)) {
        for (const arg of node.initializer.arguments) check(arg, node, MAX_MESSAGE_BYTES, "MAX_MESSAGE_BYTES");
      }
    }
    if (ts.isBinaryExpression(node)) {
      const { left, operatorToken, right } = node;
      if (operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || operatorToken.kind === ts.SyntaxKind.BarBarToken) {
        checkNamed(right, node, nameOf(left));
      }
      if (ts.isPropertyAccessExpression(left) && left.name.text === "length" && nameOf(left.expression) === "attachments") {
        check(right, node, MAX_ATTACHMENTS, "MAX_ATTACHMENTS");
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function unknownSkus(source: ts.SourceFile): string[] {
  const unknown: string[] = [];
  const check = (sku: string, node: ts.Node) => {
    if (Object.hasOwn(costs.skus, sku)) return;
    const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
    unknown.push(`${source.fileName}:${line + 1}:${character + 1} ${sku}`);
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
    if ((ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) && node.text.includes("sku=")) {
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

describe("Worker literals", () => {
  it("finds duplicated protocol and price defaults in their named contexts", () => {
    const source = ts.createSourceFile("test.ts", `
      const sample = bytes.subarray(0, 4096);
      const MSG = { message: source.slice(0, 4_096) };
      const valid = envelope.attachments.length <= 10;
      const kept = pricing.kept_factor ?? 0.92;
      const margin = { max_margin: 0.5 };
    `, ts.ScriptTarget.Latest);
    expect(repeatedLimits(source).map(({ constant }) => constant)).toEqual([
      "MAX_MESSAGE_BYTES", "MAX_ATTACHMENTS", "DEFAULT_KEPT_FACTOR", "DEFAULT_MAX_MARGIN",
    ]);
  });

  it("finds undeclared SKUs in metadata tags and conditional SKU fields", () => {
    const source = ts.createSourceFile("test.ts", [
      'const meta = "sku=undeclared_metadata";',
      'const event = { sku: queued ? "publish" : "undeclared_action" };',
      'const sql = "sku=prefix%";',
    ].join("\n"), ts.ScriptTarget.Latest);
    expect(unknownSkus(source)).toEqual([
      "test.ts:1:14 undeclared_metadata",
      "test.ts:2:43 undeclared_action",
    ]);
  });

  it("uses declared SKUs, protocol limits, and price defaults", () => {
    const failures: string[] = [];
    for (const entry of readdirSync(worker, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".ts") || entry.name.endsWith(".d.ts")) continue;
      const file = join(entry.parentPath, entry.name);
      const path = relative(worker, file);
      const source = ts.createSourceFile(path, readFileSync(file, "utf8"), ts.ScriptTarget.Latest);
      failures.push(...unknownSkus(source));
      if (path.startsWith("vendor/")) continue;
      for (const { expression, line, constant } of repeatedLimits(source)) {
        failures.push(`${path}:${line}: use ${constant} in ${expression}`);
      }
    }
    expect(failures.sort()).toEqual([]);
  }, 30_000); // it parses the whole relay, about 2 s of work, which a busy machine can stretch past 5
});
