import type Parser from 'web-tree-sitter';
import type { VirtualFile } from '../types.js';
import type { RawHttpCall, RawHttpRoute } from './java-ast.js';

const HTTP_VERBS = new Set(['get', 'post', 'put', 'delete', 'patch']);

/**
 * Extracts string properties exported from `environment*.ts` / `env*.ts` files
 * (e.g. `export const environment = { apiUrl: '/api', billingUrl: 'http://billing:8082' }`)
 * so Angular/TS `environment.apiUrl` interpolations resolve deterministically.
 */
export async function loadTsEnvironmentConsts(
  repoFiles: ReadonlyArray<VirtualFile>,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const envTsFiles = repoFiles.filter((f) =>
    /(?:^|\/)environment(?:\.[a-zA-Z0-9_-]+)?\.ts$/.test(f.relPath),
  );
  // Process base `environment.ts` after `.prod.ts` so dev/base config wins when keys collide
  envTsFiles.sort((a, b) => b.relPath.length - a.relPath.length);

  for (const ef of envTsFiles) {
    try {
      const raw = await ef.readText();
      const propRe = /([a-zA-Z_$][a-zA-Z0-9_$]*)\s*:\s*(['"`])([^'"`$]+)\2/g;
      let m: RegExpExecArray | null;
      while ((m = propRe.exec(raw)) !== null) {
        if (m[1] && m[3] !== undefined) {
          out.set(`environment.${m[1]}`, m[3].trim());
        }
      }
    } catch {
      // Ignore unreadable environment file
    }
  }
  return out;
}

/**
 * Extracts inbound HTTP routes (NestJS `@Controller`, Express/Fastify/Hono `app.get`)
 * and outbound HTTP client calls (Angular `HttpClient`, `fetch`, `axios`) from a TS/JS AST.
 */
export function extractTsJsHttpFromAst(
  root: Parser.SyntaxNode,
  externalEnvConsts: ReadonlyMap<string, string>,
): {
  exposedRoutes: RawHttpRoute[];
  outboundCalls: RawHttpCall[];
} {
  const exposedRoutes: RawHttpRoute[] = [];
  const outboundCalls: RawHttpCall[] = [];

  // 1. Pre-scan intra-file string constants & class fields (`private readonly apiUrl = `${environment.apiUrl}/orders``)
  const stringBindings = new Map<string, string>(externalEnvConsts);
  const constStack: Parser.SyntaxNode[] = [root];
  while (constStack.length > 0) {
    const n = constStack.pop()!;
    if (
      n.type === 'variable_declarator' ||
      n.type === 'public_field_definition' ||
      n.type === 'field_definition'
    ) {
      const nameNode = n.childForFieldName('name');
      const valNode = n.childForFieldName('value');
      if (nameNode && valNode) {
        const val = evalTsUrlExpr(valNode, stringBindings, false);
        if (val !== null) {
          stringBindings.set(nameNode.text.trim(), val);
          stringBindings.set(`this.${nameNode.text.trim()}`, val);
        }
      }
    }
    for (let i = n.namedChildCount - 1; i >= 0; i--) {
      const c = n.namedChild(i);
      if (c) constStack.push(c);
    }
  }

  // 2. Scan classes (NestJS `@Controller` decorators) and call expressions (Angular `HttpClient`, `fetch`, `axios`, Express/Hono)
  const stack: Parser.SyntaxNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;

    if (node.type === 'class_declaration' || node.type === 'export_statement') {
      const classNode =
        node.type === 'class_declaration'
          ? node
          : node.namedChildren.find((c) => c.type === 'class_declaration');
      if (classNode && node === classNode) {
        extractNestJsControllerRoutes(classNode, node.parent, stringBindings, exposedRoutes);
      }
    }

    if (node.type === 'call_expression') {
      const fnNode = node.childForFieldName('function');
      const argsNode = node.childForFieldName('arguments');
      if (fnNode && argsNode && argsNode.namedChildCount >= 1) {
        const fnText = fnNode.text.trim();

        // Standard `fetch(url, { method: 'POST' })`
        if (fnText === 'fetch' || fnText === 'window.fetch' || fnText === 'globalThis.fetch') {
          const urlVal = evalTsUrlExpr(argsNode.namedChild(0)!, stringBindings, true);
          if (urlVal) {
            let method = 'GET';
            if (argsNode.namedChildCount >= 2) {
              const optText = argsNode.namedChild(1)?.text ?? '';
              const mm = optText.match(/method\s*:\s*['"](GET|POST|PUT|DELETE|PATCH)['"]/i);
              if (mm?.[1]) method = mm[1].toUpperCase();
            }
            outboundCalls.push({ method, urlOrPath: urlVal });
          }
        } else if (fnNode.type === 'member_expression') {
          const objText = fnNode.childForFieldName('object')?.text.trim() ?? '';
          const propText = fnNode.childForFieldName('property')?.text.trim() ?? '';
          const lowerProp = propText.toLowerCase();

          // Angular `this.http.request('POST', url)`
          if (
            lowerProp === 'request' &&
            isLikelyHttpClientObject(objText) &&
            argsNode.namedChildCount >= 2
          ) {
            const mVal = evalTsUrlExpr(argsNode.namedChild(0)!, stringBindings, false);
            const uVal = evalTsUrlExpr(argsNode.namedChild(1)!, stringBindings, true);
            if (mVal && uVal && HTTP_VERBS.has(mVal.toLowerCase())) {
              outboundCalls.push({ method: mVal.toUpperCase(), urlOrPath: uVal });
            }
          } else if (HTTP_VERBS.has(lowerProp)) {
            const firstArg = argsNode.namedChild(0)!;
            const urlVal = evalTsUrlExpr(firstArg, stringBindings, true);
            if (urlVal && urlVal.includes('/')) {
              const hasHandlerCallback = argsNode.namedChildren
                .slice(1)
                .some(
                  (a) =>
                    a.type === 'arrow_function' ||
                    a.type === 'function_expression' ||
                    a.type === 'function',
                );
              if (isLikelyHttpClientObject(objText)) {
                outboundCalls.push({ method: lowerProp.toUpperCase(), urlOrPath: urlVal });
              } else if (hasHandlerCallback && isLikelyServerRouterObject(objText)) {
                exposedRoutes.push({ method: lowerProp.toUpperCase(), path: urlVal });
              }
            }
          }
        }
      }
    }

    for (let i = node.namedChildCount - 1; i >= 0; i--) {
      const c = node.namedChild(i);
      if (c) stack.push(c);
    }
  }

  return { exposedRoutes, outboundCalls };
}

/**
 * Extracts Python FastAPI / Flask `@app.get("/...")` routes and `requests` / `httpx` client calls.
 */
export function extractPythonHttpFromAst(root: Parser.SyntaxNode): {
  exposedRoutes: RawHttpRoute[];
  outboundCalls: RawHttpCall[];
} {
  const exposedRoutes: RawHttpRoute[] = [];
  const outboundCalls: RawHttpCall[] = [];

  const stack: Parser.SyntaxNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;

    if (node.type === 'decorator') {
      const m = node.text.match(
        /^@([a-zA-Z0-9_.]+)\.(get|post|put|delete|patch|route)\(\s*['"]([^'"]+)['"]/i,
      );
      if (m?.[2] && m[3]) {
        const verb = m[2].toLowerCase() === 'route' ? 'ANY' : m[2].toUpperCase();
        exposedRoutes.push({ method: verb, path: m[3] });
      }
    } else if (node.type === 'call') {
      const fn = node.childForFieldName('function')?.text?.trim() ?? '';
      const args = node.childForFieldName('arguments');
      const cm = fn.match(/(?:^|\.)(requests|httpx|client|async_client|session)\.(get|post|put|delete|patch)$/i);
      if (cm?.[2] && args && args.namedChildCount >= 1) {
        const arg0 = args.namedChild(0)!;
        const parsed = evalPythonStringOrFString(arg0.text);
        if (parsed && parsed.includes('/')) {
          outboundCalls.push({ method: cm[2].toUpperCase(), urlOrPath: parsed });
        }
      }
    }

    for (let i = node.namedChildCount - 1; i >= 0; i--) {
      const c = node.namedChild(i);
      if (c) stack.push(c);
    }
  }

  return { exposedRoutes, outboundCalls };
}

// ============================================================================
// Internal TS/Python Helpers
// ============================================================================

function extractNestJsControllerRoutes(
  classNode: Parser.SyntaxNode,
  parentNode: Parser.SyntaxNode | null,
  stringBindings: ReadonlyMap<string, string>,
  exposedRoutes: RawHttpRoute[],
): void {
  const decorators = [
    ...classNode.namedChildren.filter((c) => c.type === 'decorator'),
    ...(parentNode?.type === 'export_statement'
      ? parentNode.namedChildren.filter((c) => c.type === 'decorator')
      : []),
  ];
  const ctrlDec = decorators.find((d) => /^@Controller\b/.test(d.text));
  if (!ctrlDec) return;

  const baseMatch = ctrlDec.text.match(/^@Controller\(\s*(['"`])([^'"`]*)\1/);
  const basePath = baseMatch?.[2] ? `/${baseMatch[2].replace(/^\/+/, '')}` : '';

  const body = classNode.childForFieldName('body');
  if (!body) return;

  for (const member of body.namedChildren) {
    if (member.type !== 'method_definition') continue;
    for (const dec of member.namedChildren) {
      if (dec.type !== 'decorator') continue;
      const dm = dec.text.match(/^@(Get|Post|Put|Delete|Patch)\(([^)]*)\)/);
      if (!dm?.[1]) continue;
      const verb = dm[1].toUpperCase();
      const rawArg = dm[2]?.trim() ?? '';
      let subPath = '';
      if (rawArg) {
        const q = rawArg.match(/^(['"`])([^'"`]*)\1/);
        if (q?.[2]) subPath = q[2];
        else if (stringBindings.has(rawArg)) subPath = stringBindings.get(rawArg)!;
      }
      const combined = joinSimplePaths(basePath, subPath);
      if (combined) {
        exposedRoutes.push({ method: verb, path: combined });
      }
    }
  }
}

function isLikelyHttpClientObject(objText: string): boolean {
  const clean = objText.replace(/^this\./, '').toLowerCase();
  return (
    clean === 'http' ||
    clean === 'httpclient' ||
    clean === 'axios' ||
    clean === 'api' ||
    clean === 'apiclient' ||
    clean === 'restclient' ||
    clean.endsWith('http') ||
    clean.endsWith('httpclient') ||
    clean.endsWith('axios')
  );
}

function isLikelyServerRouterObject(objText: string): boolean {
  const clean = objText.replace(/^this\./, '').toLowerCase();
  return (
    clean === 'app' ||
    clean === 'router' ||
    clean === 'server' ||
    clean === 'fastify' ||
    clean.endsWith('router')
  );
}

function evalTsUrlExpr(
  node: Parser.SyntaxNode,
  stringBindings: ReadonlyMap<string, string>,
  allowUnknownVarWildcard: boolean,
): string | null {
  if (node.type === 'string') {
    return unquoteTs(node.text);
  }
  if (node.type === 'parenthesized_expression' && node.namedChildCount > 0) {
    return evalTsUrlExpr(node.namedChild(0)!, stringBindings, allowUnknownVarWildcard);
  }
  if (node.type === 'template_string') {
    // Walk raw children in source order to interleave template fragments and `${...}` substitutions accurately
    let acc = '';
    for (let i = 0; i < node.childCount; i++) {
      const ch = node.child(i)!;
      if (ch.type === '`' || ch.text === '`') continue;
      if (ch.type === 'template_substitution') {
        const inner = ch.namedChild(0);
        if (!inner) continue;
        const resolved = evalTsUrlExpr(inner, stringBindings, allowUnknownVarWildcard);
        if (resolved === null) {
          if (!allowUnknownVarWildcard) return null;
          acc += '{}';
        } else {
          acc += resolved;
        }
      } else {
        acc += ch.text;
      }
    }
    return acc;
  }
  if (node.type === 'identifier' || node.type === 'member_expression') {
    const key = node.text.trim();
    const stripped = key.replace(/^this\./, '');
    if (stringBindings.has(key)) return stringBindings.get(key)!;
    if (stringBindings.has(stripped)) return stringBindings.get(stripped)!;
    return allowUnknownVarWildcard ? '{}' : null;
  }
  if (node.type === 'binary_expression' && node.text.includes('+')) {
    const left = node.childForFieldName('left') ?? node.namedChild(0);
    const right = node.childForFieldName('right') ?? node.namedChild(1);
    if (!left || !right) return null;
    const l = evalTsUrlExpr(left, stringBindings, allowUnknownVarWildcard);
    const r = evalTsUrlExpr(right, stringBindings, allowUnknownVarWildcard);
    if (l === null || r === null) return null;
    return `${l}${r}`;
  }
  if (node.type === 'call_expression' && allowUnknownVarWildcard) {
    return '{}';
  }
  return null;
}

function evalPythonStringOrFString(rawText: string): string | null {
  const t = rawText.trim();
  const isF = /^f['"]/i.test(t);
  const body = isF ? t.slice(1) : t;
  if (
    (body.startsWith('"') && body.endsWith('"')) ||
    (body.startsWith("'") && body.endsWith("'"))
  ) {
    const inner = body.slice(1, -1);
    return isF ? inner.replace(/\{[^}]+\}/g, '{}') : inner;
  }
  return null;
}

function unquoteTs(raw: string): string {
  if (raw.length >= 2) {
    const f = raw[0];
    const l = raw[raw.length - 1];
    if ((f === '"' || f === "'" || f === '`') && f === l) {
      return raw.slice(1, -1);
    }
  }
  return raw;
}

function joinSimplePaths(a: string, b: string): string {
  const ca = a.trim();
  const cb = b.trim();
  if (!ca && !cb) return '/';
  if (!ca) return cb.startsWith('/') ? cb : `/${cb}`;
  if (!cb) return ca.startsWith('/') ? ca : `/${ca}`;
  const left = ca.endsWith('/') ? ca.slice(0, -1) : ca;
  const right = cb.startsWith('/') ? cb : `/${cb}`;
  return `${left}${right}`;
}
