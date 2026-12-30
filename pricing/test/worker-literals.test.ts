import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import {
  SyntaxKind,
  isBinaryExpression,
  isCallExpression,
  isConditionalExpression,
  isElementAccessExpression,
  isIdentifier,
  isNumericLiteral,
  isParameterDeclaration,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isStringLiteralLikeNode,
  isTemplateHead,
  isTemplateLiteralToken,
  isTemplateMiddle,
  isVariableDeclaration,
  type Expression,
  type Node,
  type SourceFile,
} from "typescript/ast";
import { API } from "typescript/sync";
import { parse } from "yaml";
import { afterAll, describe, expect, it } from "vitest";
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

function nameOf(node: Node): string | undefined {
  if (isIdentifier(node) || isStringLiteralLikeNode(node)) return node.text;
  if (isPropertyAccessExpression(node)) return node.name.text;
}

function repeatedLimits(source: SourceFile) {
  const found: { expression: string; line: number; constant: string }[] = [];
  const check = (node: Expression | undefined, context: Node, limit: number, constant: string) => {
    if (node && isNumericLiteral(node) && Number(node.text) === limit) {
      found.push({ expression: context.getText(source), line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, constant });
    }
  };
  const checkNamed = (node: Expression | undefined, context: Node, key: string | undefined) => {
    const limit = key && namedLimits.get(key);
    if (limit) check(node, context, ...limit);
  };
  const visit = (node: Node) => {
    if (isVariableDeclaration(node) || isPropertyAssignment(node)) {
      const key = nameOf(node.name);
      checkNamed(node.initializer, node, key);
      if (key === "message" && node.initializer && isCallExpression(node.initializer)) {
        for (const arg of node.initializer.arguments) check(arg, node, MAX_MESSAGE_BYTES, "MAX_MESSAGE_BYTES");
      }
    }
    if (isBinaryExpression(node)) {
      const { left, operatorToken, right } = node;
      if (operatorToken.kind === SyntaxKind.QuestionQuestionToken || operatorToken.kind === SyntaxKind.BarBarToken) {
        checkNamed(right, node, nameOf(left));
      }
      if (isPropertyAccessExpression(left) && left.name.text === "length" && nameOf(left.expression) === "attachments") {
        check(right, node, MAX_ATTACHMENTS, "MAX_ATTACHMENTS");
      }
    }
    node.forEachChild(visit);
  };
  visit(source);
  return found;
}

function unknownSkus(source: SourceFile, fileName: string): string[] {
  const unknown: string[] = [];
  const check = (sku: string, node: Node) => {
    if (Object.hasOwn(costs.skus, sku)) return;
    const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
    unknown.push(`${fileName}:${line + 1}:${character + 1} ${sku}`);
  };
  const checkValue = (value: Expression | undefined) => {
    if (!value) return;
    if (isStringLiteralLikeNode(value)) check(value.text, value);
    if (isConditionalExpression(value)) {
      checkValue(value.whenTrue);
      checkValue(value.whenFalse);
    }
  };
  const visit = (node: Node) => {
    if ((isStringLiteralLikeNode(node) || isTemplateLiteralToken(node)) && node.text.includes("sku=")) {
      // A partial template token has more text after the interpolation, so its end is
      // not a valid delimiter. SQL LIKE patterns with % are prefixes, not SKU names.
      const tag = /(?:^|[,'";\s])sku=([a-z0-9_]+)(?=$|[,'";\s])/g;
      const text = isTemplateHead(node) || isTemplateMiddle(node) ? node.text + "$" : node.text;
      for (const match of text.matchAll(tag)) check(match[1]!, node);
    }
    if ((isPropertyAssignment(node) || isVariableDeclaration(node) || isParameterDeclaration(node))
        && nameOf(node.name) === "sku") checkValue(node.initializer);
    if (isBinaryExpression(node) && node.operatorToken.kind === SyntaxKind.EqualsToken
        && nameOf(node.left) === "sku") checkValue(node.right);
    if (isCallExpression(node) && isIdentifier(node.expression)) {
      const index = skuArgument[node.expression.text];
      if (index !== undefined) checkValue(node.arguments[index]);
    }
    if (isPropertyAccessExpression(node) && isPropertyAccessExpression(node.expression)
        && node.expression.name.text === "skus") check(node.name.text, node.name);
    if (isElementAccessExpression(node) && nameOf(node.expression) === "skus") checkValue(node.argumentExpression);
    node.forEachChild(visit);
  };
  visit(source);
  return unknown;
}

describe("Worker literals", () => {
  const api = new API();
  afterAll(() => api.close());

  function withSource<T>(fileName: string, text: string, fn: (source: SourceFile) => T): T {
    const handle = api.createSourceFile(fileName, text);
    try {
      return fn(handle.sourceFile);
    } finally {
      handle.dispose();
    }
  }

  it("finds duplicated protocol and price defaults in their named contexts", () => {
    const found = withSource("test.ts", `
      const sample = bytes.subarray(0, 4096);
      const MSG = { message: source.slice(0, 4_096) };
      const valid = envelope.attachments.length <= 10;
      const kept = pricing.kept_factor ?? 0.92;
      const margin = { max_margin: 0.5 };
    `, repeatedLimits);
    expect(found.map(({ constant }) => constant)).toEqual([
      "MAX_MESSAGE_BYTES", "MAX_ATTACHMENTS", "DEFAULT_KEPT_FACTOR", "DEFAULT_MAX_MARGIN",
    ]);
  });

  it("finds undeclared SKUs in metadata tags and conditional SKU fields", () => {
    const found = withSource("test.ts", [
      'const meta = "sku=undeclared_metadata";',
      'const event = { sku: queued ? "publish" : "undeclared_action" };',
      'const sql = "sku=prefix%";',
    ].join("\n"), (source) => unknownSkus(source, "test.ts"));
    expect(found).toEqual([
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
      withSource(path, readFileSync(file, "utf8"), (source) => {
        failures.push(...unknownSkus(source, path));
        if (path.startsWith("vendor/")) return;
        for (const { expression, line, constant } of repeatedLimits(source)) {
          failures.push(`${path}:${line}: use ${constant} in ${expression}`);
        }
      });
    }
    expect(failures.sort()).toEqual([]);
  }, 30_000); // it parses the whole relay, about 2 s of work, which a busy machine can stretch past 5
});
