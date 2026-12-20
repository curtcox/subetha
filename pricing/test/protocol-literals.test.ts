import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { MAX_ATTACHMENTS, MAX_MESSAGE_BYTES } from "../../sdk/js/src/protocol/envelope.ts";
import { DEFAULT_KEPT_FACTOR, DEFAULT_MAX_MARGIN } from "../src/generate.ts";

const worker = fileURLToPath(new URL("../../workers/api/src/", import.meta.url));
const namedLimits: ReadonlyMap<string, readonly [number, string]> = new Map([
  ["MESSAGE_BYTES", [MAX_MESSAGE_BYTES, "MAX_MESSAGE_BYTES"]],
  ["MAX_MESSAGE_BYTES", [MAX_MESSAGE_BYTES, "MAX_MESSAGE_BYTES"]],
  ["MAX_ATTACHMENTS", [MAX_ATTACHMENTS, "MAX_ATTACHMENTS"]],
  ["kept_factor", [DEFAULT_KEPT_FACTOR, "DEFAULT_KEPT_FACTOR"]],
  ["keptFactor", [DEFAULT_KEPT_FACTOR, "DEFAULT_KEPT_FACTOR"]],
  ["max_margin", [DEFAULT_MAX_MARGIN, "DEFAULT_MAX_MARGIN"]],
  ["maxMargin", [DEFAULT_MAX_MARGIN, "DEFAULT_MAX_MARGIN"]],
]);

function name(node: ts.Node): string | undefined {
  if (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
}

function repeatedLimits(path: string, text: string) {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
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
      const key = name(node.name);
      checkNamed(node.initializer, node, key);
      if (key === "message" && node.initializer && ts.isCallExpression(node.initializer)) {
        for (const arg of node.initializer.arguments) check(arg, node, MAX_MESSAGE_BYTES, "MAX_MESSAGE_BYTES");
      }
    }
    if (ts.isBinaryExpression(node)) {
      const { left, operatorToken, right } = node;
      if (operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || operatorToken.kind === ts.SyntaxKind.BarBarToken) {
        checkNamed(right, node, name(left));
      }
      if (ts.isPropertyAccessExpression(left) && left.name.text === "length" && name(left.expression) === "attachments") {
        check(right, node, MAX_ATTACHMENTS, "MAX_ATTACHMENTS");
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

describe("Worker literals", () => {
  it("finds duplicated protocol and price defaults in their named contexts", () => {
    const findings = repeatedLimits("test.ts", `
      const sample = bytes.subarray(0, 4096);
      const MSG = { message: source.slice(0, 4_096) };
      const valid = envelope.attachments.length <= 10;
      const kept = pricing.kept_factor ?? 0.92;
      const margin = { max_margin: 0.5 };
    `);
    expect(findings.map(({ constant }) => constant)).toEqual([
      "MAX_MESSAGE_BYTES", "MAX_ATTACHMENTS", "DEFAULT_KEPT_FACTOR", "DEFAULT_MAX_MARGIN",
    ]);
  });

  it("uses declared constants for protocol limits and price defaults", () => {
    // Remove these two existing expressions when ^chat-hook-byte-limit lands.
    const grandfathered = new Set([
      "control.ts: message: e.text!.slice(0, 4096)",
      "control.ts: message: text.slice(0, 4096)",
    ]);
    const failures: string[] = [];
    for (const entry of readdirSync(worker, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".ts") || entry.name.endsWith(".d.ts")) continue;
      const file = join(entry.parentPath, entry.name);
      const path = relative(worker, file);
      if (path.startsWith("vendor/")) continue;
      for (const { expression, line, constant } of repeatedLimits(path, readFileSync(file, "utf8"))) {
        if (grandfathered.delete(`${path}: ${expression}`)) continue;
        failures.push(`${path}:${line}: use ${constant}`);
      }
    }
    expect(failures.sort()).toEqual([]);
    expect([...grandfathered]).toEqual([]);
  });
});
