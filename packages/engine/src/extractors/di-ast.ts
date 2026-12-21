import type Parser from 'web-tree-sitter';
import type { RawDiInjection, RawDiProducer, RawDiTypeDecl } from '../types.js';

export interface ExtractedDiSummary {
  isDiProvider: boolean;
  isDiConsumer: boolean;
  diTypes: RawDiTypeDecl[];
  diProducers: RawDiProducer[];
  diInjections: RawDiInjection[];
}

/**
 * Framework-general TypeScript / JavaScript DI decorators across Angular, NestJS, TSyringe, and Inversify.
 */
const TS_DI_PROVIDER_DECORATORS = new Set([
  // Angular
  'Injectable',
  'Component',
  'Directive',
  'Pipe',
  'NgModule',
  // NestJS / general TS DI
  'Controller',
  'Module',
  'Singleton',
  'autoInjectable',
  'injectable',
  'Resolver',
  'Guard',
  'Interceptor',
]);

const TS_PARAM_DI_DECORATORS = new Set([
  'Inject',
  'inject',
  'Optional',
  'Self',
  'SkipSelf',
  'Host',
]);

const TS_PRIMITIVE_TYPES = new Set([
  'string',
  'number',
  'boolean',
  'bigint',
  'symbol',
  'undefined',
  'null',
  'void',
  'never',
  'any',
  'unknown',
  'object',
  'String',
  'Number',
  'Boolean',
  'Object',
  'Function',
]);

const TS_COLLECTION_WRAPPERS = new Set(['Array', 'ReadonlyArray', 'Set', 'ReadonlySet']);

/**
 * Extracts framework-general Dependency Injection providers, consumers, tokens, interfaces,
 * abstract/concrete class hierarchies, `inject(Token)` calls, and `{ provide, useClass/useFactory/... }`
 * bindings from TypeScript / TSX / JavaScript ASTs.
 */
export function extractTsJsDiFromAst(root: Parser.SyntaxNode): ExtractedDiSummary {
  let isDiProvider = false;
  let isDiConsumer = false;
  const diTypes: RawDiTypeDecl[] = [];
  const diProducers: RawDiProducer[] = [];
  const diInjections: RawDiInjection[] = [];

  const recordInjection = (inj: RawDiInjection | null) => {
    if (!inj || !inj.targetType || TS_PRIMITIVE_TYPES.has(inj.targetType)) return;
    diInjections.push(inj);
    isDiConsumer = true;
  };

  const stack: Parser.SyntaxNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    const t = node.type;

    // 1. TypeScript `interface Foo extends Bar`
    if (t === 'interface_declaration') {
      const name = node.childForFieldName('name')?.text?.trim();
      if (name) {
        const supertypes: string[] = [];
        for (const child of node.namedChildren) {
          if (child.type === 'extends_type_clause') {
            collectTsTypeIdentifiers(child, supertypes);
          }
        }
        diTypes.push({
          name,
          kind: 'interface',
          supertypes,
          isDiProvider: false,
          qualifiers: [],
        });
      }
    }

    // 2. Classes & Abstract Classes (`@Injectable() export class Foo implements Bar`)
    if (t === 'class_declaration' || t === 'abstract_class_declaration') {
      const name = node.childForFieldName('name')?.text?.trim();
      const isAbstract =
        t === 'abstract_class_declaration' ||
        /^abstract\s+class\b/.test(node.text.trimStart());

      const decorators = collectTsClassDecorators(node);
      const hasDiDecorator = decorators.some((d) => TS_DI_PROVIDER_DECORATORS.has(d.name));
      if (hasDiDecorator) {
        isDiProvider = true;
      }

      const supertypes: string[] = [];
      for (const child of node.namedChildren) {
        if (child.type === 'class_heritage') {
          for (const clause of child.namedChildren) {
            if (clause.type === 'extends_clause' || clause.type === 'implements_clause') {
              collectTsTypeIdentifiers(clause, supertypes);
            }
          }
        }
      }

      if (name) {
        diTypes.push({
          name,
          kind: isAbstract ? 'abstract_class' : 'class',
          supertypes,
          isDiProvider: hasDiDecorator,
          annotations: decorators.map((d) => d.name),
          qualifiers: [],
        });
      }

      // Inspect constructor parameters for DI injection
      const body = node.childForFieldName('body');
      if (body) {
        for (const member of body.namedChildren) {
          if (
            member.type === 'method_definition' &&
            member.childForFieldName('name')?.text === 'constructor'
          ) {
            const params = member.childForFieldName('parameters');
            if (params) {
              for (const param of params.namedChildren) {
                if (
                  param.type !== 'required_parameter' &&
                  param.type !== 'optional_parameter'
                ) {
                  continue;
                }
                const paramDecorators = extractTsDecoratorsFromNode(param);
                const injectDec = paramDecorators.find(
                  (d) => d.name === 'Inject' || d.name === 'inject',
                );
                const hasParamDiDec = paramDecorators.some((d) =>
                  TS_PARAM_DI_DECORATORS.has(d.name),
                );
                if (!hasDiDecorator && !hasParamDiDec) continue;

                const typeAnn = param.childForFieldName('type');
                const parsedType = extractTsParamTargetType(typeAnn);

                if (injectDec?.firstArg) {
                  recordInjection({
                    targetType: injectDec.firstArg,
                    qualifier: injectDec.firstArg,
                    isCollection: parsedType?.isCollection || undefined,
                  });
                } else if (parsedType) {
                  recordInjection(parsedType);
                }
              }
            }
          }
        }
      }
    }

    // 3. `export const AUTH_TOKEN = new InjectionToken<AuthPort>('AUTH_TOKEN')`
    if (t === 'variable_declarator') {
      const varName = node.childForFieldName('name')?.text?.trim();
      const valNode = node.childForFieldName('value');
      if (varName && valNode?.type === 'new_expression') {
        const ctorName = valNode
          .childForFieldName('constructor')
          ?.text?.replace(/<.*$/, '')
          .trim();
        if (ctorName === 'InjectionToken' || ctorName?.endsWith('.InjectionToken')) {
          const typeArgsNode = valNode.childForFieldName('type_arguments') ??
            valNode.namedChildren.find((c) => c.type === 'type_arguments');
          const genericSupertypes: string[] = [];
          if (typeArgsNode?.namedChild(0)) {
            const inner = extractTsParamTargetType(typeArgsNode.namedChild(0));
            if (inner && !TS_PRIMITIVE_TYPES.has(inner.targetType)) {
              genericSupertypes.push(inner.targetType);
            }
          }
          diTypes.push({
            name: varName,
            kind: 'interface',
            supertypes: genericSupertypes,
            isDiProvider: false,
            qualifiers: [varName],
          });
        }
      }
    }

    // 4. Functional DI consumer: Angular `inject(Token)` / `inject<T>(Token)`
    if (t === 'call_expression') {
      const fnNode = node.childForFieldName('function');
      const argsNode = node.childForFieldName('arguments');
      const fnText = fnNode?.text?.replace(/<.*$/, '').trim();
      if (fnText === 'inject' && argsNode && argsNode.namedChildCount >= 1) {
        const firstArg = argsNode.namedChild(0)!;
        const tokenName = extractCleanTokenIdentifier(firstArg);
        if (tokenName) {
          recordInjection({ targetType: tokenName });
        }
      }
    }

    // 5. Angular / NestJS provider bindings: `{ provide: Token, useClass / useFactory / useExisting / useValue }`
    if (t === 'object') {
      extractTsProviderObjectBinding(node, diProducers, recordInjection, () => {
        isDiProvider = true;
      });
    }

    for (let i = node.namedChildCount - 1; i >= 0; i--) {
      const child = node.namedChild(i);
      if (child) stack.push(child);
    }
  }

  return {
    isDiProvider,
    isDiConsumer,
    diTypes,
    diProducers,
    diInjections,
  };
}

/**
 * Extracts Python DI usage (e.g. FastAPI `Depends(dep)` / `Security(dep)`, Litestar `Provide(dep)`).
 */
export function extractPythonDiFromAst(root: Parser.SyntaxNode): ExtractedDiSummary {
  let isDiConsumer = false;
  const diInjections: RawDiInjection[] = [];

  const stack: Parser.SyntaxNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.type === 'call') {
      const fnText = node.childForFieldName('function')?.text?.trim() ?? '';
      const simpleFn = fnText.split('.').pop() ?? '';
      if (simpleFn === 'Depends' || simpleFn === 'Security' || simpleFn === 'Provide') {
        const args = node.childForFieldName('arguments');
        const first = args?.namedChild(0);
        const target = first ? extractCleanTokenIdentifier(first) : undefined;
        if (target) {
          diInjections.push({ targetType: target });
        }
        isDiConsumer = true;
      }
    }
    for (let i = node.namedChildCount - 1; i >= 0; i--) {
      const child = node.namedChild(i);
      if (child) stack.push(child);
    }
  }

  return {
    isDiProvider: false,
    isDiConsumer,
    diTypes: [],
    diProducers: [],
    diInjections,
  };
}

// ============================================================================
// Internal TS DI AST Helpers
// ============================================================================

interface ParsedTsDecorator {
  name: string;
  firstArg?: string;
}

function collectTsClassDecorators(classNode: Parser.SyntaxNode): ParsedTsDecorator[] {
  const out = extractTsDecoratorsFromNode(classNode);
  if (classNode.parent?.type === 'export_statement') {
    out.push(...extractTsDecoratorsFromNode(classNode.parent));
  }
  return out;
}

function extractTsDecoratorsFromNode(owner: Parser.SyntaxNode): ParsedTsDecorator[] {
  const out: ParsedTsDecorator[] = [];
  for (const child of owner.namedChildren) {
    if (child.type !== 'decorator') continue;
    const expr = child.namedChild(0);
    if (!expr) continue;
    if (expr.type === 'identifier' || expr.type === 'member_expression') {
      const name = expr.text.split('.').pop()?.trim();
      if (name) out.push({ name });
    } else if (expr.type === 'call_expression') {
      const fn = expr.childForFieldName('function');
      const name = fn?.text.split('.').pop()?.trim();
      const args = expr.childForFieldName('arguments');
      const firstArgNode = args?.namedChild(0);
      const firstArg = firstArgNode ? extractCleanTokenIdentifier(firstArgNode) : undefined;
      if (name) out.push({ name, firstArg });
    }
  }
  return out;
}

function collectTsTypeIdentifiers(clauseNode: Parser.SyntaxNode, out: string[]): void {
  for (const child of clauseNode.namedChildren) {
    if (child.type === 'type_arguments') continue;
    if (child.type === 'generic_type') {
      const base = child.namedChild(0);
      const clean = base ? base.text.split('.').pop()?.trim() : undefined;
      if (clean && !TS_PRIMITIVE_TYPES.has(clean)) out.push(clean);
      continue;
    }
    if (
      child.type === 'type_identifier' ||
      child.type === 'identifier' ||
      child.type === 'nested_type_identifier' ||
      child.type === 'member_expression'
    ) {
      const clean = child.text.replace(/<.*$/, '').split('.').pop()?.trim();
      if (clean && !TS_PRIMITIVE_TYPES.has(clean)) out.push(clean);
      continue;
    }
    collectTsTypeIdentifiers(child, out);
  }
}

function extractTsParamTargetType(
  typeNode: Parser.SyntaxNode | null | undefined,
): RawDiInjection | null {
  if (!typeNode) return null;
  if (typeNode.type === 'type_annotation') {
    return extractTsParamTargetType(typeNode.namedChild(0));
  }
  if (typeNode.type === 'array_type') {
    const inner = extractTsParamTargetType(typeNode.namedChild(0));
    return inner ? { targetType: inner.targetType, isCollection: true } : null;
  }
  if (typeNode.type === 'union_type') {
    // e.g. `PaymentGateway | null | undefined`
    for (const branch of typeNode.namedChildren) {
      if (branch.type === 'literal_type' || branch.type === 'predefined_type') continue;
      const hit = extractTsParamTargetType(branch);
      if (hit) return hit;
    }
    return null;
  }
  if (typeNode.type === 'generic_type') {
    const base = typeNode.namedChild(0)?.text.split('.').pop()?.trim() ?? '';
    const args = typeNode.namedChildren.find((c) => c.type === 'type_arguments');
    if (TS_COLLECTION_WRAPPERS.has(base) && args?.namedChild(0)) {
      const inner = extractTsParamTargetType(args.namedChild(0));
      return inner ? { targetType: inner.targetType, isCollection: true } : null;
    }
    if (!base || TS_PRIMITIVE_TYPES.has(base)) return null;
    return { targetType: base };
  }
  if (
    typeNode.type === 'type_identifier' ||
    typeNode.type === 'nested_type_identifier' ||
    typeNode.type === 'identifier'
  ) {
    const clean = typeNode.text.split('.').pop()?.trim() ?? '';
    if (!clean || TS_PRIMITIVE_TYPES.has(clean)) return null;
    return { targetType: clean };
  }
  return null;
}

function extractCleanTokenIdentifier(node: Parser.SyntaxNode): string | undefined {
  if (node.type === 'identifier' || node.type === 'type_identifier') {
    return node.text.trim() || undefined;
  }
  if (node.type === 'member_expression') {
    return node.text.split('.').pop()?.trim() || undefined;
  }
  if (node.type === 'string') {
    const stripped = node.text.replace(/^['"`]|['"`]$/g, '').trim();
    return stripped || undefined;
  }
  // `forwardRef(() => Token)` in Angular / NestJS!
  if (node.type === 'call_expression') {
    const fn = node.childForFieldName('function')?.text?.trim();
    if (fn === 'forwardRef') {
      const arrow = node.childForFieldName('arguments')?.namedChild(0);
      const body = arrow?.childForFieldName('body');
      if (body) return extractCleanTokenIdentifier(body);
    }
  }
  return undefined;
}

function extractTsProviderObjectBinding(
  objNode: Parser.SyntaxNode,
  diProducers: RawDiProducer[],
  recordInjection: (inj: RawDiInjection | null) => void,
  markProvider: () => void,
): void {
  let provideToken: string | undefined;
  let producerKind: string | undefined;
  let implementationType: string | undefined;
  let isMulti = false;
  const depsTokens: string[] = [];

  for (const child of objNode.namedChildren) {
    if (child.type !== 'pair') continue;
    const keyNode = child.childForFieldName('key');
    const valNode = child.childForFieldName('value');
    if (!keyNode || !valNode) continue;
    const key = keyNode.text.replace(/^['"`]|['"`]$/g, '').trim();

    if (key === 'provide') {
      provideToken = extractCleanTokenIdentifier(valNode);
    } else if (key === 'useClass' || key === 'useExisting') {
      producerKind = key;
      implementationType = extractCleanTokenIdentifier(valNode);
    } else if (key === 'useFactory' || key === 'useValue') {
      producerKind = key;
    } else if (key === 'multi' && valNode.text.trim() === 'true') {
      isMulti = true;
    } else if (key === 'deps' && valNode.type === 'array') {
      for (const elem of valNode.namedChildren) {
        const depTok = extractCleanTokenIdentifier(elem);
        if (depTok) depsTokens.push(depTok);
      }
    }
  }

  if (!provideToken || !producerKind) return;

  markProvider();
  diProducers.push({
    producedType: provideToken,
    producerName: provideToken,
    producerKind,
    implementationType,
    qualifiers: [provideToken],
    isPrimary: !isMulti || undefined,
  });

  for (const dep of depsTokens) {
    recordInjection({ targetType: dep });
  }
}
