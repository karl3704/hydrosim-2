import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const ROOT_DIR = process.cwd();
const SRC_DIR = path.join(ROOT_DIR, 'src');
const SOFT_LINE_LIMIT = 250;
const HARD_LINE_LIMIT = 350;

const CORE_FORBIDDEN_PACKAGES = new Set(['three', 'react', 'react-dom', '@types/three']);
const CORE_FORBIDDEN_GLOBALS = new Set([
  'window', 'document', 'navigator', 'location', 'history', 'localStorage', 'sessionStorage',
  'HTMLElement', 'HTMLCanvasElement', 'CanvasRenderingContext2D', 'WebGLRenderingContext',
  'WebGL2RenderingContext', 'Worker', 'SharedWorker', 'DedicatedWorkerGlobalScope', 'self',
  'postMessage', 'importScripts', 'requestAnimationFrame', 'cancelAnimationFrame', 'DOMParser',
  'fetch',
]);

const toPosix = (p) => p.split(path.sep).join('/');
const relPath = (abs) => toPosix(path.relative(ROOT_DIR, abs));
const getLayer = (rel) => {
  const parts = rel.split('/');
  return parts[0] === 'src' && parts.length >= 3 ? parts[1] : 'root';
};

function walkSourceFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkSourceFiles(full, out);
    else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

function resolveRelativeImport(fromAbs, specifier) {
  const raw = path.resolve(path.dirname(fromAbs), specifier);
  const stripped = raw.replace(/\.(js|mjs|cjs)$/, '');
  const candidates = [
    raw, `${stripped}.ts`, `${stripped}.tsx`,
    path.join(stripped, 'index.ts'), path.join(stripped, 'index.tsx'),
  ];
  return candidates.find((c) => fs.existsSync(c) && fs.statSync(c).isFile()) ?? null;
}

function lineOf(sourceFile, node) {
  return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
}

function collectImports(sourceFile) {
  const imports = [];
  function visit(node) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      const named = clause?.namedBindings;
      const allNamedTypeOnly =
        Boolean(clause && !clause.name && named && ts.isNamedImports(named)) &&
        named.elements.length > 0 &&
        named.elements.every((el) => el.isTypeOnly);
      imports.push({
        specifier: node.moduleSpecifier.text,
        isTypeOnly: Boolean(clause?.isTypeOnly || allNamedTypeOnly),
        line: lineOf(sourceFile, node),
      });
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      imports.push({
        specifier: node.moduleSpecifier.text,
        isTypeOnly: node.isTypeOnly,
        line: lineOf(sourceFile, node),
      });
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require')) &&
      node.arguments.length === 1 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      imports.push({
        specifier: node.arguments[0].text,
        isTypeOnly: false,
        line: lineOf(sourceFile, node),
      });
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  return imports;
}

function isDeclarationIdentifier(node) {
  const p = node.parent;
  if (!p) return false;
  return Boolean(
    (ts.isPropertyAccessExpression(p) && p.name === node) ||
      (ts.isQualifiedName(p) && p.right === node) ||
      ((ts.isPropertyAssignment(p) || ts.isPropertySignature(p) || ts.isPropertyDeclaration(p)) &&
        p.name === node) ||
      ((ts.isMethodDeclaration(p) || ts.isMethodSignature(p)) && p.name === node) ||
      ((ts.isParameter(p) || ts.isVariableDeclaration(p) || ts.isFunctionDeclaration(p)) &&
        p.name === node) ||
      ((ts.isClassDeclaration(p) || ts.isInterfaceDeclaration(p) || ts.isTypeAliasDeclaration(p)) &&
        p.name === node) ||
      (ts.isTypeParameterDeclaration(p) && p.name === node) ||
      ((ts.isImportSpecifier(p) || ts.isExportSpecifier(p)) &&
        (p.name === node || p.propertyName === node)) ||
      ((ts.isImportClause(p) || ts.isNamespaceImport(p)) && p.name === node),
  );
}

function findCoreGlobalViolations(sourceFile, rel) {
  const hits = [];
  function visit(node) {
    if (ts.isIdentifier(node) && CORE_FORBIDDEN_GLOBALS.has(node.text) && !isDeclarationIdentifier(node)) {
      hits.push(`${rel}:${lineOf(sourceFile, node)} — Forbidden global "${node.text}" in src/core/`);
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  return hits;
}

function detectCycles(graph) {
  const cycles = [];
  const state = new Map();
  const stack = [];
  function dfs(node) {
    state.set(node, 1);
    stack.push(node);
    for (const next of graph.get(node) ?? []) {
      const nextState = state.get(next) ?? 0;
      if (nextState === 1) cycles.push([...stack.slice(stack.indexOf(next)), next].join(' -> '));
      else if (nextState === 0) dfs(next);
    }
    stack.pop();
    state.set(node, 2);
  }
  for (const node of graph.keys()) {
    if ((state.get(node) ?? 0) === 0) dfs(node);
  }
  return cycles;
}

function checkLayerRule(layer, rel, imp, targetRel, targetLayer, errors) {
  if (layer === 'core' && targetLayer !== 'core') {
    errors.push(`${rel}:${imp.line} — src/core/ must not import "${targetRel}"`);
  } else if (layer === 'renderer') {
    if (targetLayer === 'ui' || targetLayer === 'worker') {
      errors.push(`${rel}:${imp.line} — src/renderer/ must not import "${targetRel}"`);
    } else if (targetLayer === 'core' && !imp.isTypeOnly) {
      errors.push(`${rel}:${imp.line} — src/renderer/ allows only type-only imports from src/core/ ("${targetRel}")`);
    }
  } else if (layer === 'worker' && (targetLayer === 'ui' || targetLayer === 'renderer')) {
    errors.push(`${rel}:${imp.line} — src/worker/ must not import "${targetRel}"`);
  }
}

function main() {
  const files = walkSourceFiles(SRC_DIR);
  const errors = [];
  const warnings = [];
  const graph = new Map();

  for (const absFile of files) {
    const rel = relPath(absFile);
    const layer = getLayer(rel);
    const content = fs.readFileSync(absFile, 'utf8');
    const lineCount = content.split(/\r?\n/).length;

    if (lineCount > HARD_LINE_LIMIT) errors.push(`${rel} has ${lineCount} lines (hard max: ${HARD_LINE_LIMIT})`);
    else if (lineCount > SOFT_LINE_LIMIT) warnings.push(`${rel} has ${lineCount} lines (target max: ${SOFT_LINE_LIMIT})`);

    const kind = absFile.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const sourceFile = ts.createSourceFile(rel, content, ts.ScriptTarget.ES2023, true, kind);
    const edges = new Set();

    if (layer === 'core') errors.push(...findCoreGlobalViolations(sourceFile, rel));

    for (const imp of collectImports(sourceFile)) {
      const pkgRoot = imp.specifier.startsWith('@')
        ? imp.specifier.split('/').slice(0, 2).join('/')
        : imp.specifier.split('/')[0];
      if (layer === 'core' && CORE_FORBIDDEN_PACKAGES.has(pkgRoot)) {
        errors.push(`${rel}:${imp.line} — Forbidden package "${imp.specifier}" in src/core/`);
      }
      if (!imp.specifier.startsWith('.')) continue;
      const resolved = resolveRelativeImport(absFile, imp.specifier);
      if (!resolved) continue;
      const targetRel = relPath(resolved);
      edges.add(targetRel);
      checkLayerRule(layer, rel, imp, targetRel, getLayer(targetRel), errors);
    }
    graph.set(rel, edges);
  }

  for (const cycle of detectCycles(graph)) errors.push(`Circular dependency detected: ${cycle}`);
  for (const warning of warnings) console.warn(`[boundaries:warn] ${warning}`);

  if (errors.length > 0) {
    for (const error of errors) console.error(`[boundaries:error] ${error}`);
    process.exit(1);
  }
  console.log(
    `[boundaries:ok] Checked ${files.length} source file(s): 0 boundary errors, 0 cycles, ${warnings.length} line-count warning(s).`,
  );
}

main();
