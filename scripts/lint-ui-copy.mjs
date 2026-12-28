#!/usr/bin/env node

/**
 * UI copy lint. The rules and the reasons are in docs/guides/ui/ground-rules.md.
 *
 * Reads the renderer's TSX and TS through the TypeScript parser and checks the
 * text people see: JSX text, and any string with a space in it. Class names,
 * identifiers, imports, types and console calls are skipped.
 *
 * To keep a line the lint rejects, put `ui-copy-ok: <reason>` in a comment on
 * the line above it, or above its statement.
 *
 * Wire-up: `pnpm lint:ui-copy`, part of `pnpm lint`.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";

const repoRoot = resolve(import.meta.dirname, "..");
const root = "apps/desktop/src/renderer/src";

/** Longest single line of copy. About two lines of a dialog. */
export const MAX_LENGTH = 140;

/** Folders and files not swept yet. Delete a line in the PR that cleans it. */
const PENDING = [
  // graph dialogs that the sidebar opens, swept with the sidebar
  "features/graph/PullDivergenceDialog.tsx",
  "features/graph/ResetToRemoteDialog.tsx",
  "features/graph/SparseCheckoutDialog.tsx",
  "features/graph/SshRemoteRecoveryDialog.tsx",
  "features/graph/reset-impact.ts",

  // sidebar
  "features/sidebar/",

  // windows
  "features/contributions/",
  "features/identity/",
  "features/onboarding/",
  "features/settings/"
];

export const RULES = [
  {
    id: "input-tutorial",
    fix: "Drop it. Controls look clickable; keys go in the tooltip as (⌘P).",
    test: (text) =>
      /(?:^|[.;:·—–(]\s*|\b(?:or|and|then)\s+)(?:double-click|right-click|click|tap|press|hover|drag|hit)\s+(?:to|for|a|an|the|on|any|it|one|enter|space|esc)\b/i.test(
        text
      ) ||
      /\b(?:Click|Double-click|Right-click|Press|Drag|Tap|Hover) to\b/.test(text) ||
      /\b(?:arrow keys?|arrows select|tab and|space (?:bar )?(?:activates|selects|toggles)|enter (?:opens|selects|activates))\b/i.test(
        text
      ) ||
      /(?:[↑↓←→↵⏎]\s*)+(?:navigate|select|open|switch|back|remote|review|check|fetch)\b/i.test(text)
  },
  {
    id: "key-as-label",
    jsxOnly: true,
    fix: "Use CloseButton, or put the key in the control's tooltip.",
    test: (text) => /^(?:esc|escape|enter|return|tab|space)$/i.test(text)
  },
  {
    id: "em-dash",
    fix: "Use a period, or cut the aside.",
    test: (text) => /\S\s*—\s*\S/.test(text)
  },
  {
    id: "filler",
    fix: "Cut the reassurance or the adverb. Say what happens.",
    test: (text) =>
      /\b(?:any ?time|whenever you|when(?:ever)? you(?:'|’)?(?: a)?re ready|until you say so|on its own|on purpose|simply|easily|effortless(?:ly)?|seamless(?:ly)?|dramatically|don(?:'|’)t worry|all caught up|rest assured|under the hood)\b/i.test(
        text
      )
  },
  {
    id: "too-long",
    fix: `Keep it to ${MAX_LENGTH} characters. Say the consequence, not the mechanism.`,
    test: (text) => text.length > MAX_LENGTH
  }
];

const SKIPPED_ATTRIBUTES = /^(?:class|className|d|id|key|style|viewBox|data-.*|src|href)$/;

function isConsoleCall(node) {
  return ts.isCallExpression(node) && /^(?:console|log|logger)\b/.test(node.expression.getText());
}

/** The comment directly above the statement that holds `node`. */
function statementComment(node) {
  let at = node;
  while (at.parent !== undefined && !ts.isStatement(at)) at = at.parent;
  return at.getFullText().slice(0, at.getStart() - at.getFullStart());
}

function templateText(node) {
  return node.head.text + node.templateSpans.map((span) => `…${span.literal.text}`).join("");
}

export function findings(source, fileName = "x.tsx") {
  const file = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    fileName.endsWith(".ts") ? ts.ScriptKind.TS : ts.ScriptKind.TSX
  );
  const lines = source.split("\n");
  const out = [];

  const check = (node, raw, jsx) => {
    const text = raw.replace(/\s+/g, " ").trim();
    if (!/[A-Za-z]{2}/.test(text)) return;
    // SVG, CSS selectors and shell are strings with spaces, but not copy.
    if (!jsx && (!text.includes(" ") || /^[<.#[]|[{}]|&&|=>|--\w+[=:]|:not\(/.test(text))) return;
    const line = file.getLineAndCharacterOfPosition(node.getStart()).line;
    const near = `${lines[line - 1] ?? ""}\n${lines[line]}`;
    if (near.includes("ui-copy-ok:") || statementComment(node).includes("ui-copy-ok:")) return;
    for (const rule of RULES) {
      if (rule.jsxOnly && !jsx) continue;
      if (rule.test(text)) out.push({ line: line + 1, rule: rule.id, fix: rule.fix, text });
    }
  };

  const visit = (node) => {
    if (ts.isImportDeclaration(node) || ts.isTypeNode(node) || isConsoleCall(node)) return;
    if (ts.isJsxAttribute(node) && SKIPPED_ATTRIBUTES.test(node.name.getText())) return;
    if (ts.isJsxText(node)) {
      check(node, node.text, true);
      return;
    }
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      check(node, node.text, node.parent !== undefined && ts.isJsxExpression(node.parent));
      return;
    }
    if (ts.isTemplateExpression(node)) check(node, templateText(node), false);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return out;
}

function sourceFiles(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const path = resolve(dir, entry);
    if (statSync(path).isDirectory()) {
      if (entry !== "test-support") sourceFiles(path, out);
    } else if (/\.tsx?$/.test(entry) && !/\.(?:test|spec)\./.test(entry)) out.push(path);
  }
  return out;
}

function main() {
  // `--all` reads the pending folders too: what a sweep still has to do.
  const all = process.argv.includes("--all");
  const only = process.argv.slice(2).find((arg) => !arg.startsWith("--"));
  const violations = [];
  let checked = 0;
  for (const path of sourceFiles(resolve(repoRoot, root))) {
    const name = relative(resolve(repoRoot, root), path).replaceAll("\\", "/");
    if (only !== undefined ? !name.startsWith(only) : !all && PENDING.some((dir) => name.startsWith(dir))) {
      continue;
    }
    checked += 1;
    for (const found of findings(readFileSync(path, "utf8"), name)) {
      violations.push({ name, ...found });
    }
  }
  if (violations.length === 0) {
    console.log(`UI copy lint passed (${checked} files, ${PENDING.length} folders pending)`);
    return;
  }
  console.error(`UI copy lint failed: ${violations.length} line(s).\n`);
  for (const v of violations) console.error(`  ${v.name}:${v.line} [${v.rule}]\n    ${v.text}\n    ${v.fix}`);
  console.error("\nRules: docs/guides/ui/ground-rules.md");
  process.exitCode = 1;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) main();
