import type Parser from 'web-tree-sitter';
import type { RawDiInjection, RawDiProducer, RawDiTypeDecl } from '../types.js';

export interface RawHttpRoute {
  method: string;
  path: string;
}

export interface RawHttpCall {
  method: string;
  urlOrPath: string;
  targetHint?: string;
}

export interface JavaAstSummary {
  javaPackage?: string;
  exportedClasses: string[];
  explicitImports: string[];
  wildcardPackages: string[];
  referencedSimpleTypes: string[];
  isEntrypoint: boolean;
  entrypointKind?: string;
  exposedRoutes: RawHttpRoute[];
  outboundCalls: RawHttpCall[];
  isDiProvider: boolean;
  isDiConsumer: boolean;
  definedStereotypes: string[];
  diTypes: RawDiTypeDecl[];
  diProducers: RawDiProducer[];
  diInjections: RawDiInjection[];
}

/**
 * Framework-general Java DI provider stereotypes spanning Spring, Jakarta EE / CDI / Quarkus / EJB,
 * JSR-330 / Micronaut / Guice, and declarative HTTP clients.
 */
const JAVA_DI_PROVIDER_STEREOTYPES = new Set([
  // Spring
  'Component',
  'Service',
  'Repository',
  'Controller',
  'RestController',
  'Configuration',
  'ControllerAdvice',
  'RestControllerAdvice',
  'SpringBootApplication',
  // Jakarta EE / CDI / Quarkus / EJB
  'ApplicationScoped',
  'RequestScoped',
  'SessionScoped',
  'ConversationScoped',
  'Dependent',
  'Stereotype',
  'Stateless',
  'Stateful',
  'MessageDriven',
  // JSR-330 / Jakarta Inject / Micronaut / Guice
  'Singleton',
  'Named',
  'Factory',
  'Context',
  'Prototype',
  'Infrastructure',
  // Declarative DI-managed clients
  'FeignClient',
  'RegisterRestClient',
]);

const JAVA_DI_INJECT_ANNOTATIONS = new Set(['Autowired', 'Inject', 'Resource']);

const JAVA_COLLECTION_DI_WRAPPERS = new Set([
  'List',
  'Set',
  'Collection',
  'Iterable',
  'Instance',
]);

const JAVA_SINGLE_DI_WRAPPERS = new Set([
  'Optional',
  'Provider',
  'ObjectProvider',
  'ObjectFactory',
  'Lazy',
  'Supplier',
]);

const JAVA_TRIVIAL_SCALAR_TYPES = new Set([
  'String',
  'Object',
  'Integer',
  'Long',
  'Double',
  'Float',
  'Boolean',
  'Byte',
  'Short',
  'Character',
  'Void',
  'int',
  'long',
  'double',
  'float',
  'boolean',
  'byte',
  'short',
  'char',
  'void',
]);

const SPRING_METHOD_ANNOTATIONS: Record<string, string> = {
  GetMapping: 'GET',
  PostMapping: 'POST',
  PutMapping: 'PUT',
  DeleteMapping: 'DELETE',
  PatchMapping: 'PATCH',
  Get: 'GET',
  Post: 'POST',
  Put: 'PUT',
  Delete: 'DELETE',
  Patch: 'PATCH',
};

const SPRING_EXCHANGE_ANNOTATIONS: Record<string, string> = {
  GetExchange: 'GET',
  PostExchange: 'POST',
  PutExchange: 'PUT',
  DeleteExchange: 'DELETE',
  PatchExchange: 'PATCH',
  HttpExchange: 'ANY',
};

const JAXRS_VERB_ANNOTATIONS = new Set(['GET', 'POST', 'PUT', 'DELETE', 'PATCH']);

const ENTRYPOINT_CLASS_ANNOTATIONS: Record<string, string> = {
  SpringBootApplication: 'spring-boot-app',
  QuarkusMain: 'quarkus-app',
  MicronautApplication: 'micronaut-app',
};

const REST_TEMPLATE_METHODS: Record<string, string> = {
  getForObject: 'GET',
  getForEntity: 'GET',
  postForObject: 'POST',
  postForEntity: 'POST',
  postForLocation: 'POST',
  put: 'PUT',
  patchForObject: 'PATCH',
  delete: 'DELETE',
  exchange: 'ANY',
  execute: 'ANY',
};

const BUILTIN_JAVA_TYPES = new Set([
  'String',
  'Object',
  'Integer',
  'Long',
  'Double',
  'Float',
  'Boolean',
  'Byte',
  'Short',
  'Character',
  'Void',
  'Number',
  'BigDecimal',
  'BigInteger',
  'UUID',
  'URI',
  'URL',
  'List',
  'ArrayList',
  'Map',
  'HashMap',
  'Set',
  'HashSet',
  'Collection',
  'Optional',
  'Stream',
  'CompletableFuture',
  'Exception',
  'RuntimeException',
  'Throwable',
  'ResponseEntity',
  'HttpEntity',
  'RequestEntity',
  'HttpHeaders',
  'HttpStatus',
  'HttpMethod',
  'RestTemplate',
  'WebClient',
  'RestClient',
  'HttpClient',
  'HttpRequest',
  'HttpResponse',
  'Mono',
  'Flux',
]);

interface ParsedJavaAnnotation {
  simpleName: string;
  defaultValues: string[];
  namedArgs: Map<string, string[]>;
  rawArgsNode: Parser.SyntaxNode | null;
}

/**
 * General standalone Java AST visitor powered by tree-sitter-java.
 * Works on any Java source file (plain javac, Maven, Gradle, Spring, Jakarta/JAX-RS, Micronaut)
 * without requiring any specific build tool or framework.
 */
export function analyzeJavaAst(root: Parser.SyntaxNode): JavaAstSummary {
  let javaPackage: string | undefined;
  const exportedClasses = new Set<string>();
  const explicitImports = new Set<string>();
  const wildcardPackages = new Set<string>();
  const referencedSimpleTypes = new Set<string>();
  let isEntrypoint = false;
  let entrypointKind: string | undefined;
  const exposedRoutes: RawHttpRoute[] = [];
  const outboundCalls: RawHttpCall[] = [];
  let isDiProvider = false;
  let isDiConsumer = false;
  const definedStereotypes = new Set<string>();
  const diTypes: RawDiTypeDecl[] = [];
  const diProducers: RawDiProducer[] = [];
  const diInjections: RawDiInjection[] = [];

  // Intra-file string constants & @Value("${prop:default}") bindings
  const stringBindings = new Map<string, string>();
  const propertyHints = new Map<string, string>();
  // Client field base URLs (e.g. `this.billingClient = builder.baseUrl(billingUrl).build()`)
  const clientFieldBaseUrl = new Map<string, { base: string; hint?: string }>();

  // 1. Top-level package & import scan + collect intra-file String constants / @Value fields
  const collectConstantsStack: Parser.SyntaxNode[] = [root];
  while (collectConstantsStack.length > 0) {
    const node = collectConstantsStack.pop()!;
    const t = node.type;

    if (t === 'package_declaration') {
      const pkgId = node.namedChildren.find(
        (c) => c.type === 'scoped_identifier' || c.type === 'identifier',
      );
      if (pkgId?.text) {
        javaPackage = pkgId.text.trim();
      }
      continue;
    }

    if (t === 'import_declaration') {
      const hasWildcard = node.namedChildren.some((c) => c.type === 'asterisk');
      const isStatic = /\bstatic\b/.test(node.text.slice(0, 20));
      const target = node.namedChildren.find(
        (c) => c.type === 'scoped_identifier' || c.type === 'identifier',
      )?.text;
      if (target) {
        if (hasWildcard) {
          if (isStatic) {
            // `import static com.acme.Paths.*;` -> imports static members of class com.acme.Paths
            explicitImports.add(target);
          } else {
            wildcardPackages.add(target);
          }
        } else {
          explicitImports.add(target);
          if (isStatic) {
            // `import static com.acme.Paths.BASE;` -> also record enclosing class `com.acme.Paths`
            const lastDot = target.lastIndexOf('.');
            if (lastDot > 0) {
              explicitImports.add(target.slice(0, lastDot));
            }
          }
        }
      }
      continue;
    }

    if (t === 'type_identifier') {
      const name = node.text.trim();
      if (name && !BUILTIN_JAVA_TYPES.has(name) && name.length > 1) {
        referencedSimpleTypes.add(name);
      }
    }

    if (t === 'field_declaration' || t === 'constant_declaration' || t === 'formal_parameter') {
      const annotations = extractJavaAnnotations(node, stringBindings);
      const valAnn = annotations.find((a) => a.simpleName === 'Value');
      const rawValExpr = valAnn?.defaultValues[0] ?? valAnn?.namedArgs.get('value')?.[0];

      if (t === 'formal_parameter') {
        const paramName = node.childForFieldName('name')?.text;
        if (paramName && rawValExpr) {
          bindSpringValuePlaceholder(paramName, rawValExpr, stringBindings, propertyHints);
        }
      } else {
        for (const child of node.namedChildren) {
          if (child.type !== 'variable_declarator') continue;
          const varName = child.childForFieldName('name')?.text ?? child.namedChild(0)?.text;
          if (!varName) continue;
          if (rawValExpr) {
            bindSpringValuePlaceholder(varName, rawValExpr, stringBindings, propertyHints);
          } else {
            const initNode = child.childForFieldName('value') ?? child.namedChild(1);
            if (initNode) {
              const strVal = evalJavaStringExpr(initNode, stringBindings);
              if (strVal !== null) {
                stringBindings.set(varName, strVal);
              }
            }
          }
        }
      }
    }

    for (let i = node.namedChildCount - 1; i >= 0; i--) {
      const child = node.namedChild(i);
      if (child) collectConstantsStack.push(child);
    }
  }

  const hasJaxRsProducesImport =
    explicitImports.has('jakarta.ws.rs.Produces') ||
    explicitImports.has('javax.ws.rs.Produces');

  const recordInjection = (inj: RawDiInjection | null) => {
    if (!inj) return;
    if (JAVA_TRIVIAL_SCALAR_TYPES.has(inj.targetType) && !inj.qualifier) return;
    diInjections.push(inj);
    isDiConsumer = true;
  };

  // 2. Second pass: extract classes/interfaces, DI providers/consumers/producers, entrypoints, routes & outbound HTTP calls
  const visitTypeDecl = (typeNode: Parser.SyntaxNode) => {
    const typeName = typeNode.childForFieldName('name')?.text;
    if (typeName) {
      exportedClasses.add(typeName);
    }

    const typeAnnotations = extractJavaAnnotations(typeNode, stringBindings);
    const typeAnnNames = typeAnnotations.map((a) => a.simpleName);

    // Custom meta-annotation stereotypes (e.g. `@Component public @interface UseCase {}`)
    if (typeNode.type === 'annotation_type_declaration') {
      if (
        typeName &&
        typeAnnotations.some((a) => JAVA_DI_PROVIDER_STEREOTYPES.has(a.simpleName))
      ) {
        definedStereotypes.add(typeName);
      }
      return;
    }

    for (const ann of typeAnnotations) {
      const epKind = ENTRYPOINT_CLASS_ANNOTATIONS[ann.simpleName];
      if (epKind) {
        isEntrypoint = true;
        entrypointKind = epKind;
      }
    }

    const supertypes = extractJavaSupertypes(typeNode);
    const modNode = typeNode.namedChildren.find((c) => c.type === 'modifiers');
    const modText = modNode?.text ?? '';
    const isInterface = typeNode.type === 'interface_declaration';
    const isAbstract = !isInterface && /\babstract\b/.test(modText);

    const hasProviderStereotype =
      typeAnnotations.some((a) => JAVA_DI_PROVIDER_STEREOTYPES.has(a.simpleName)) ||
      (isInterface && supertypes.some((s) => /Repository$/.test(s)));

    if (hasProviderStereotype) {
      isDiProvider = true;
    }

    const typeQualifiers = extractJavaQualifiers(typeAnnotations);
    const typeIsPrimary = typeAnnotations.some(
      (a) => a.simpleName === 'Primary' || a.simpleName === 'Default',
    );

    if (typeName && (typeNode.type === 'class_declaration' || isInterface || typeNode.type === 'record_declaration')) {
      diTypes.push({
        name: typeName,
        kind: isInterface ? 'interface' : isAbstract ? 'abstract_class' : 'class',
        supertypes,
        isDiProvider: hasProviderStereotype,
        annotations: typeAnnNames,
        qualifiers: typeQualifiers,
        isPrimary: typeIsPrimary || undefined,
      });
    }

    const hasLombokReqArgs = typeAnnNames.includes('RequiredArgsConstructor');
    const hasLombokAllArgs = typeAnnNames.includes('AllArgsConstructor');

    const feignAnn = typeAnnotations.find((a) => a.simpleName === 'FeignClient');
    const httpExchangeAnn = typeAnnotations.find((a) => a.simpleName === 'HttpExchange');
    const isDeclarativeClient = Boolean(feignAnn) || (typeNode.type === 'interface_declaration' && Boolean(httpExchangeAnn));

    const classReqMapping = typeAnnotations.find(
      (a) => a.simpleName === 'RequestMapping' || a.simpleName === 'Path',
    );
    const micronautController = typeAnnotations.find((a) => a.simpleName === 'Controller');
    const isServerController =
      !isDeclarativeClient &&
      typeAnnotations.some(
        (a) =>
          a.simpleName === 'RestController' ||
          a.simpleName === 'Controller' ||
          a.simpleName === 'Path' ||
          a.simpleName === 'RequestMapping',
      );

    let classBasePaths = [''];
    if (isDeclarativeClient) {
      const feignUrl =
        feignAnn?.namedArgs.get('url')?.[0] ?? '';
      const feignPath =
        feignAnn?.namedArgs.get('path')?.[0] ??
        httpExchangeAnn?.defaultValues[0] ??
        httpExchangeAnn?.namedArgs.get('value')?.[0] ??
        httpExchangeAnn?.namedArgs.get('url')?.[0] ??
        classReqMapping?.defaultValues[0] ??
        classReqMapping?.namedArgs.get('value')?.[0] ??
        classReqMapping?.namedArgs.get('path')?.[0] ??
        '';
      classBasePaths = [joinUrlAndPath(feignUrl, feignPath)];
    } else if (classReqMapping) {
      const extracted = getAnnotationPaths(classReqMapping);
      if (extracted.length > 0) classBasePaths = extracted;
    } else if (micronautController) {
      const extracted = getAnnotationPaths(micronautController);
      if (extracted.length > 0) classBasePaths = extracted;
    }

    const feignServiceHint =
      feignAnn?.namedArgs.get('name')?.[0] ??
      feignAnn?.namedArgs.get('value')?.[0] ??
      feignAnn?.defaultValues[0];

    const bodyNode = typeNode.childForFieldName('body');
    if (!bodyNode) return;

    // Pre-scan constructor/field assignments for WebClient / RestClient `.baseUrl(...)` bindings
    scanClientBuilderBaseUrls(bodyNode, stringBindings, propertyHints, clientFieldBaseUrl);

    const constructors: Array<{
      node: Parser.SyntaxNode;
      hasExplicitInject: boolean;
    }> = [];

    for (const member of bodyNode.namedChildren) {
      if (
        member.type === 'class_declaration' ||
        member.type === 'interface_declaration' ||
        member.type === 'enum_declaration' ||
        member.type === 'record_declaration' ||
        member.type === 'annotation_type_declaration'
      ) {
        visitTypeDecl(member);
        continue;
      }

      if (member.type === 'field_declaration') {
        const fieldAnns = extractJavaAnnotations(member, stringBindings);
        const fieldModText =
          member.namedChildren.find((c) => c.type === 'modifiers')?.text ?? '';
        const isStaticField = /\bstatic\b/.test(fieldModText);
        const isFinalField = /\bfinal\b/.test(fieldModText);
        const hasValueAnn = fieldAnns.some((a) => a.simpleName === 'Value');

        // Jakarta CDI `@Produces` producer field (marker annotation with no media-type arguments)
        const cdiProducesFieldAnn = !hasJaxRsProducesImport
          ? fieldAnns.find(
              (a) =>
                a.simpleName === 'Produces' &&
                (!a.rawArgsNode || a.rawArgsNode.namedChildCount === 0),
            )
          : undefined;
        if (cdiProducesFieldAnn) {
          const produced = extractJavaDiTypeInfo(member.childForFieldName('type'));
          if (produced) {
            const varName = member.namedChildren
              .find((c) => c.type === 'variable_declarator')
              ?.childForFieldName('name')?.text;
            const quals = extractJavaQualifiers(fieldAnns, varName);
            diProducers.push({
              producedType: produced.targetType,
              producerName: varName,
              producerKind: '@Produces',
              qualifiers: quals,
              isPrimary: fieldAnns.some((a) => a.simpleName === 'Default') || undefined,
            });
            isDiProvider = true;
          }
        }

        // Field DI injection (`@Autowired` / `@Inject` / `@Resource`) OR Lombok `@RequiredArgsConstructor` / `@AllArgsConstructor`
        const hasFieldInject = fieldAnns.some((a) =>
          JAVA_DI_INJECT_ANNOTATIONS.has(a.simpleName),
        );
        const hasUninitDeclarator = member.namedChildren.some(
          (c) => c.type === 'variable_declarator' && !c.childForFieldName('value'),
        );
        const isLombokInjected =
          !isStaticField &&
          !hasValueAnn &&
          hasUninitDeclarator &&
          ((hasLombokReqArgs && isFinalField) || hasLombokAllArgs);

        if (hasFieldInject || isLombokInjected) {
          const parsedType = extractJavaDiTypeInfo(member.childForFieldName('type'));
          if (parsedType) {
            const qual = extractJavaSingleQualifier(fieldAnns);
            recordInjection({
              targetType: parsedType.targetType,
              qualifier: qual,
              isCollection: parsedType.isCollection || undefined,
            });
          }
        }
        continue;
      }

      if (member.type === 'method_declaration' || member.type === 'constructor_declaration') {
        const memberAnns = extractJavaAnnotations(member, stringBindings);

        if (member.type === 'constructor_declaration') {
          const hasExplicitInject = memberAnns.some((a) =>
            JAVA_DI_INJECT_ANNOTATIONS.has(a.simpleName),
          );
          constructors.push({ node: member, hasExplicitInject });
        }

        if (member.type === 'method_declaration') {
          const mName = member.childForFieldName('name')?.text;
          const mModNode = member.namedChildren.find((c) => c.type === 'modifiers');
          const mModText = mModNode?.text ?? '';
          if (
            mName === 'main' &&
            /\bpublic\b/.test(mModText) &&
            /\bstatic\b/.test(mModText)
          ) {
            isEntrypoint = true;
            entrypointKind = entrypointKind ?? 'java-main';
          }

          extractMethodAnnotationsRoutesOrCalls({
            methodAnns: memberAnns,
            isDeclarativeClient,
            isServerController,
            classBasePaths,
            feignServiceHint,
            exposedRoutes,
            outboundCalls,
          });

          // Producer methods: Spring/Micronaut `@Bean`, Jakarta CDI `@Produces` (non-JAX-RS), Guice/Dagger `@Provides`
          const beanAnn = memberAnns.find((a) => a.simpleName === 'Bean');
          const providesAnn = memberAnns.find((a) => a.simpleName === 'Provides');
          const isHttpEndpointMethod = memberAnns.some(
            (a) =>
              Boolean(SPRING_METHOD_ANNOTATIONS[a.simpleName]) ||
              JAXRS_VERB_ANNOTATIONS.has(a.simpleName) ||
              a.simpleName === 'Path' ||
              a.simpleName === 'RequestMapping',
          );
          const cdiProducesAnn =
            !hasJaxRsProducesImport && !isHttpEndpointMethod
              ? memberAnns.find(
                  (a) =>
                    a.simpleName === 'Produces' &&
                    (!a.rawArgsNode || a.rawArgsNode.namedChildCount === 0),
                )
              : undefined;

          const producerAnn = beanAnn ?? cdiProducesAnn ?? providesAnn;
          if (producerAnn) {
            const retInfo = extractJavaDiTypeInfo(member.childForFieldName('type'));
            if (retInfo) {
              const producerKind = beanAnn
                ? '@Bean'
                : cdiProducesAnn
                  ? '@Produces'
                  : '@Provides';
              const quals = extractJavaQualifiers(memberAnns, mName);
              diProducers.push({
                producedType: retInfo.targetType,
                producerName: mName,
                producerKind,
                qualifiers: quals,
                isPrimary:
                  memberAnns.some(
                    (a) => a.simpleName === 'Primary' || a.simpleName === 'Default',
                  ) || undefined,
              });
              isDiProvider = true;
            }
            // All parameters of a `@Bean` / `@Produces` / `@Provides` factory method are DI-injected!
            extractJavaParamsInjections(member, stringBindings, recordInjection);
          } else if (
            memberAnns.some((a) => JAVA_DI_INJECT_ANNOTATIONS.has(a.simpleName))
          ) {
            // Setter / method DI injection (`@Autowired void setFoo(Foo foo)` / `@Inject void init(Bar bar)`)
            extractJavaParamsInjections(member, stringBindings, recordInjection);
          }
        }

        // Scan method/constructor body for imperative outbound HTTP calls
        const block = member.childForFieldName('body');
        if (block) {
          scanImperativeJavaHttpCalls(
            block,
            stringBindings,
            propertyHints,
            clientFieldBaseUrl,
            outboundCalls,
          );
        }
      }
    }

    // Resolve constructor DI injections:
    // - Any constructor explicitly annotated `@Autowired` / `@Inject`
    // - Or single-constructor implicit injection on DI-managed classes (Spring 4.3+, Jakarta CDI, Quarkus, Micronaut)
    const explicitInjectCtors = constructors.filter((c) => c.hasExplicitInject);
    if (explicitInjectCtors.length > 0) {
      for (const c of explicitInjectCtors) {
        extractJavaParamsInjections(c.node, stringBindings, recordInjection);
      }
    } else if (
      constructors.length === 1 &&
      !isAbstract &&
      (hasProviderStereotype || typeAnnNames.length > 0)
    ) {
      if (hasProviderStereotype) {
        extractJavaParamsInjections(constructors[0]!.node, stringBindings, recordInjection);
      } else {
        const deferred: RawDiInjection[] = [];
        extractJavaParamsInjections(constructors[0]!.node, stringBindings, (inj) => {
          if (!inj) return;
          if (JAVA_TRIVIAL_SCALAR_TYPES.has(inj.targetType) && !inj.qualifier) return;
          deferred.push(inj);
        });
        const currentDecl = diTypes.find((t) => t.name === typeName);
        if (currentDecl && deferred.length > 0) {
          currentDecl.deferredCtorInjections = deferred;
        }
      }
    }
  };

  for (const child of root.namedChildren) {
    if (
      child.type === 'class_declaration' ||
      child.type === 'interface_declaration' ||
      child.type === 'enum_declaration' ||
      child.type === 'record_declaration' ||
      child.type === 'annotation_type_declaration'
    ) {
      visitTypeDecl(child);
    }
  }

  // Remove self-declared classes from referencedSimpleTypes
  for (const own of exportedClasses) {
    referencedSimpleTypes.delete(own);
  }

  return {
    javaPackage,
    exportedClasses: Array.from(exportedClasses),
    explicitImports: Array.from(explicitImports),
    wildcardPackages: Array.from(wildcardPackages),
    referencedSimpleTypes: Array.from(referencedSimpleTypes),
    isEntrypoint,
    entrypointKind,
    exposedRoutes,
    outboundCalls,
    isDiProvider,
    isDiConsumer,
    definedStereotypes: Array.from(definedStereotypes),
    diTypes,
    diProducers,
    diInjections,
  };
}

/**
 * Deterministic standalone Java import resolver (explicit, static, wildcard `.*`, and same-package references).
 * Works across any directory layout without requiring Maven or Gradle.
 */
export function resolveJavaImportsForFile(params: {
  importerRelPath: string;
  ast: Pick<
    JavaAstSummary,
    'javaPackage' | 'explicitImports' | 'wildcardPackages' | 'referencedSimpleTypes'
  >;
  javaFileByFqcn: ReadonlyMap<string, string>;
}): string[] {
  const { importerRelPath, ast, javaFileByFqcn } = params;
  const targets = new Set<string>();

  // 1. Explicit class / static-class imports
  for (const imp of ast.explicitImports) {
    const hit = javaFileByFqcn.get(imp);
    if (hit && hit !== importerRelPath) {
      targets.add(hit);
    }
  }

  // 2. Same-package implicit type references (Java classes in the same package need no `import`!)
  if (ast.javaPackage) {
    for (const simple of ast.referencedSimpleTypes) {
      const hit = javaFileByFqcn.get(`${ast.javaPackage}.${simple}`);
      if (hit && hit !== importerRelPath) {
        targets.add(hit);
      }
    }
  }

  // 3. Wildcard package imports (`import com.acme.dto.*;`) matched against referenced simple type names
  if (ast.wildcardPackages.length > 0) {
    for (const pkg of ast.wildcardPackages) {
      for (const simple of ast.referencedSimpleTypes) {
        const hit = javaFileByFqcn.get(`${pkg}.${simple}`);
        if (hit && hit !== importerRelPath) {
          targets.add(hit);
        }
      }
    }
  }

  return Array.from(targets);
}

// ============================================================================
// Internal Java AST Helpers
// ============================================================================

function extractJavaSupertypes(typeNode: Parser.SyntaxNode): string[] {
  const out = new Set<string>();

  const collectFromList = (listOwner: Parser.SyntaxNode | null | undefined) => {
    if (!listOwner) return;
    const stack: Parser.SyntaxNode[] = [listOwner];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (cur.type === 'type_arguments') continue;
      if (cur.type === 'generic_type') {
        const base = cur.namedChild(0);
        if (base) {
          const clean = normalizeJavaSimpleOrNestedType(base.text);
          if (clean && clean !== 'Object') out.add(clean);
        }
        continue;
      }
      if (cur.type === 'type_identifier' || cur.type === 'scoped_type_identifier') {
        const clean = normalizeJavaSimpleOrNestedType(cur.text);
        if (clean && clean !== 'Object') out.add(clean);
        continue;
      }
      for (let i = cur.namedChildCount - 1; i >= 0; i--) {
        const c = cur.namedChild(i);
        if (c) stack.push(c);
      }
    }
  };

  collectFromList(typeNode.childForFieldName('superclass'));
  collectFromList(typeNode.childForFieldName('interfaces'));
  for (const child of typeNode.namedChildren) {
    if (
      child.type === 'superclass' ||
      child.type === 'super_interfaces' ||
      child.type === 'extends_interfaces' ||
      child.type === 'permits'
    ) {
      if (child.type !== 'permits') collectFromList(child);
    }
  }

  return Array.from(out);
}

function normalizeJavaSimpleOrNestedType(rawTypeText: string): string {
  const trimmed = rawTypeText.replace(/<.*$/, '').trim();
  if (!trimmed) return '';
  // Strip leading lowercase package segments (e.g. `com.acme.PaymentGateway` -> `PaymentGateway`,
  // while preserving nested uppercase types like `RestClient.Builder`)
  const parts = trimmed.split('.').map((s) => s.trim()).filter(Boolean);
  let startIdx = 0;
  while (startIdx < parts.length - 1 && /^[a-z]/.test(parts[startIdx]!)) {
    startIdx++;
  }
  return parts.slice(startIdx).join('.');
}

function extractJavaDiTypeInfo(
  typeNode: Parser.SyntaxNode | null | undefined,
): { targetType: string; isCollection: boolean } | null {
  if (!typeNode) return null;
  const t = typeNode.type;
  if (
    t === 'void_type' ||
    t === 'integral_type' ||
    t === 'floating_point_type' ||
    t === 'boolean_type'
  ) {
    return null;
  }

  if (t === 'array_type') {
    const elem = typeNode.childForFieldName('element') ?? typeNode.namedChild(0);
    const inner = extractJavaDiTypeInfo(elem);
    return inner ? { targetType: inner.targetType, isCollection: true } : null;
  }

  if (t === 'generic_type') {
    const baseNode = typeNode.namedChild(0);
    const baseName = baseNode ? normalizeJavaSimpleOrNestedType(baseNode.text) : '';
    const typeArgs = typeNode.namedChildren.find((c) => c.type === 'type_arguments');
    if (JAVA_COLLECTION_DI_WRAPPERS.has(baseName) && typeArgs?.namedChild(0)) {
      const inner = extractJavaDiTypeInfo(typeArgs.namedChild(0));
      return inner ? { targetType: inner.targetType, isCollection: true } : null;
    }
    if (JAVA_SINGLE_DI_WRAPPERS.has(baseName) && typeArgs?.namedChild(0)) {
      return extractJavaDiTypeInfo(typeArgs.namedChild(0));
    }
    return baseName ? { targetType: baseName, isCollection: false } : null;
  }

  if (t === 'wildcard') {
    // `? extends PaymentGateway`
    const bound = typeNode.namedChild(0);
    return extractJavaDiTypeInfo(bound);
  }

  const clean = normalizeJavaSimpleOrNestedType(typeNode.text);
  if (!clean) return null;
  return { targetType: clean, isCollection: false };
}

function extractJavaQualifiers(
  anns: ReadonlyArray<ParsedJavaAnnotation>,
  fallbackMemberName?: string,
): string[] {
  const quals = new Set<string>();
  for (const ann of anns) {
    if (
      ann.simpleName === 'Qualifier' ||
      ann.simpleName === 'Named' ||
      ann.simpleName === 'Resource'
    ) {
      for (const v of [
        ...ann.defaultValues,
        ...(ann.namedArgs.get('value') ?? []),
        ...(ann.namedArgs.get('name') ?? []),
      ]) {
        if (v.trim()) quals.add(v.trim());
      }
    } else if (
      ann.simpleName === 'Bean' ||
      ann.simpleName === 'Component' ||
      ann.simpleName === 'Service' ||
      ann.simpleName === 'Repository' ||
      ann.simpleName === 'Controller' ||
      ann.simpleName === 'RestController'
    ) {
      for (const v of [
        ...ann.defaultValues,
        ...(ann.namedArgs.get('value') ?? []),
        ...(ann.namedArgs.get('name') ?? []),
      ]) {
        if (v.trim()) quals.add(v.trim());
      }
    }
  }
  if (fallbackMemberName && quals.size === 0) {
    quals.add(fallbackMemberName);
  }
  return Array.from(quals);
}

function extractJavaSingleQualifier(
  anns: ReadonlyArray<ParsedJavaAnnotation>,
): string | undefined {
  for (const ann of anns) {
    if (
      ann.simpleName === 'Qualifier' ||
      ann.simpleName === 'Named' ||
      ann.simpleName === 'Resource'
    ) {
      const val =
        ann.defaultValues[0] ??
        ann.namedArgs.get('value')?.[0] ??
        ann.namedArgs.get('name')?.[0];
      if (val?.trim()) return val.trim();
    }
  }
  return undefined;
}

function extractJavaParamsInjections(
  callableNode: Parser.SyntaxNode,
  stringBindings: Map<string, string>,
  recordInjection: (inj: RawDiInjection | null) => void,
): void {
  const paramsNode = callableNode.childForFieldName('parameters');
  if (!paramsNode) return;
  for (const param of paramsNode.namedChildren) {
    if (param.type !== 'formal_parameter' && param.type !== 'spread_parameter') continue;
    const paramAnns = extractJavaAnnotations(param, stringBindings);
    // Skip `@Value("${...}")` config property scalars and MVC web binding params (`@PathVariable`, `@RequestBody`, etc.)
    if (
      paramAnns.some((a) =>
        [
          'Value',
          'PathVariable',
          'RequestParam',
          'RequestBody',
          'RequestHeader',
          'CookieValue',
          'PathParam',
          'QueryParam',
          'HeaderParam',
        ].includes(a.simpleName),
      )
    ) {
      continue;
    }
    const typeNode = param.childForFieldName('type') ?? param.namedChild(0);
    const parsedType = extractJavaDiTypeInfo(typeNode);
    if (!parsedType) continue;
    const qual = extractJavaSingleQualifier(paramAnns);
    recordInjection({
      targetType: parsedType.targetType,
      qualifier: qual,
      isCollection: parsedType.isCollection || undefined,
    });
  }
}

function bindSpringValuePlaceholder(
  varName: string,
  rawExpr: string,
  stringBindings: Map<string, string>,
  propertyHints: Map<string, string>,
): void {
  // Handle `@Value("${billing.service.url:http://billing-service:8082}")` or `@Value("${billing.url}/api")`
  const propMatch = rawExpr.match(/\$\{([^}:]+)(?::([^}]*))?\}/);
  if (!propMatch) {
    stringBindings.set(varName, rawExpr);
    return;
  }
  const propKey = propMatch[1]!.trim();
  const defaultVal = propMatch[2]?.trim();
  propertyHints.set(varName, propKey);

  const replaced = rawExpr.replace(/\$\{([^}:]+)(?::([^}]*))?\}/g, (_m, key: string, def?: string) =>
    def && def.trim().length > 0 ? def.trim() : `__PROP:${key.trim()}__`,
  );
  stringBindings.set(varName, replaced);
}

function scanClientBuilderBaseUrls(
  bodyNode: Parser.SyntaxNode,
  stringBindings: Map<string, string>,
  propertyHints: Map<string, string>,
  clientFieldBaseUrl: Map<string, { base: string; hint?: string }>,
): void {
  const stack: Parser.SyntaxNode[] = [bodyNode];
  while (stack.length > 0) {
    const n = stack.pop()!;
    if (n.type === 'assignment_expression' || n.type === 'variable_declarator') {
      const lhs =
        n.type === 'assignment_expression'
          ? n.childForFieldName('left')
          : n.childForFieldName('name');
      const rhs =
        n.type === 'assignment_expression'
          ? n.childForFieldName('right')
          : n.childForFieldName('value');
      if (lhs && rhs) {
        const fieldName = lhs.text.replace(/^this\./, '').trim();
        const baseCall = findMethodInvocationNamed(rhs, ['baseUrl', 'create']);
        if (fieldName && baseCall) {
          const args = baseCall.childForFieldName('arguments');
          const firstArg = args?.namedChild(0);
          if (firstArg) {
            const evaluated = evalJavaUrlArg(firstArg, stringBindings, propertyHints);
            if (evaluated) {
              clientFieldBaseUrl.set(fieldName, {
                base: evaluated.urlOrPath,
                hint: evaluated.hint,
              });
            }
          }
        }
      }
    }
    for (let i = n.namedChildCount - 1; i >= 0; i--) {
      const c = n.namedChild(i);
      if (c) stack.push(c);
    }
  }
}

function findMethodInvocationNamed(
  root: Parser.SyntaxNode,
  names: string[],
): Parser.SyntaxNode | null {
  const stack: Parser.SyntaxNode[] = [root];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur.type === 'method_invocation') {
      const name = cur.childForFieldName('name')?.text;
      if (name && names.includes(name)) return cur;
    }
    for (let i = cur.namedChildCount - 1; i >= 0; i--) {
      const c = cur.namedChild(i);
      if (c) stack.push(c);
    }
  }
  return null;
}

function extractMethodAnnotationsRoutesOrCalls(params: {
  methodAnns: ParsedJavaAnnotation[];
  isDeclarativeClient: boolean;
  isServerController: boolean;
  classBasePaths: string[];
  feignServiceHint?: string;
  exposedRoutes: RawHttpRoute[];
  outboundCalls: RawHttpCall[];
}): void {
  const {
    methodAnns,
    isDeclarativeClient,
    isServerController,
    classBasePaths,
    feignServiceHint,
    exposedRoutes,
    outboundCalls,
  } = params;

  let detectedMethod: string | null = null;
  let subPaths: string[] = [];

  for (const ann of methodAnns) {
    if (SPRING_METHOD_ANNOTATIONS[ann.simpleName]) {
      detectedMethod = SPRING_METHOD_ANNOTATIONS[ann.simpleName]!;
      subPaths = getAnnotationPaths(ann);
      break;
    }
    if (SPRING_EXCHANGE_ANNOTATIONS[ann.simpleName]) {
      detectedMethod = SPRING_EXCHANGE_ANNOTATIONS[ann.simpleName]!;
      subPaths = getAnnotationPaths(ann);
      break;
    }
    if (ann.simpleName === 'RequestMapping') {
      detectedMethod = resolveRequestMappingMethod(ann);
      subPaths = getAnnotationPaths(ann);
      break;
    }
    if (JAXRS_VERB_ANNOTATIONS.has(ann.simpleName)) {
      detectedMethod = ann.simpleName;
    }
    if (ann.simpleName === 'Path') {
      const p = getAnnotationPaths(ann);
      if (p.length > 0) subPaths = p;
    }
  }

  if (!detectedMethod) return;
  const effectiveSubPaths = subPaths.length > 0 ? subPaths : [''];

  for (const base of classBasePaths) {
    for (const sub of effectiveSubPaths) {
      const combined = joinUrlAndPath(base, sub);
      if (!combined) continue;
      if (isDeclarativeClient || methodAnns.some((a) => Boolean(SPRING_EXCHANGE_ANNOTATIONS[a.simpleName]))) {
        outboundCalls.push({
          method: detectedMethod,
          urlOrPath: combined,
          targetHint: cleanPlaceholderHint(feignServiceHint),
        });
      } else if (isServerController || SPRING_METHOD_ANNOTATIONS[methodAnns[0]?.simpleName ?? '']) {
        exposedRoutes.push({
          method: detectedMethod,
          path: combined,
        });
      }
    }
  }
}

function scanImperativeJavaHttpCalls(
  block: Parser.SyntaxNode,
  stringBindings: Map<string, string>,
  propertyHints: Map<string, string>,
  clientFieldBaseUrl: Map<string, { base: string; hint?: string }>,
  outboundCalls: RawHttpCall[],
): void {
  const stack: Parser.SyntaxNode[] = [block];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.type === 'method_invocation') {
      const mName = node.childForFieldName('name')?.text ?? '';
      const argsNode = node.childForFieldName('arguments');
      const objNode = node.childForFieldName('object');

      // 1. Spring RestTemplate calls (getForObject, postForEntity, exchange, ...)
      if (REST_TEMPLATE_METHODS[mName] && argsNode && argsNode.namedChildCount >= 1) {
        const firstArg = argsNode.namedChild(0)!;
        const evaluated = evalJavaUrlArg(firstArg, stringBindings, propertyHints);
        if (evaluated) {
          let method = REST_TEMPLATE_METHODS[mName]!;
          if ((mName === 'exchange' || mName === 'execute') && argsNode.namedChildCount >= 2) {
            const secondText = argsNode.namedChild(1)?.text ?? '';
            const hm = secondText.match(/\b(GET|POST|PUT|DELETE|PATCH)\b/);
            if (hm?.[1]) method = hm[1];
          }
          outboundCalls.push({
            method,
            urlOrPath: evaluated.urlOrPath,
            targetHint: evaluated.hint,
          });
        }
      }

      // 2. Fluent WebClient / RestClient `.uri(...)` chains (e.g. `webClient.get().uri("/api/orders/{id}", id)`)
      if (mName === 'uri' && argsNode && argsNode.namedChildCount >= 1 && objNode) {
        const chainInfo = inspectFluentHttpChain(objNode);
        if (chainInfo.method) {
          const uriArg = argsNode.namedChild(0)!;
          let evaluated = evalJavaUrlArg(uriArg, stringBindings, propertyHints);
          if (!evaluated && uriArg.type === 'lambda_expression') {
            // Handle `uriBuilder -> uriBuilder.path("/api/orders").build()`
            const pathInvoke = findMethodInvocationNamed(uriArg, ['path']);
            const pArg = pathInvoke?.childForFieldName('arguments')?.namedChild(0);
            if (pArg) evaluated = evalJavaUrlArg(pArg, stringBindings, propertyHints);
          }
          if (evaluated) {
            const baseInfo = chainInfo.rootIdent
              ? clientFieldBaseUrl.get(chainInfo.rootIdent)
              : undefined;
            const fullTarget = baseInfo
              ? joinUrlAndPath(baseInfo.base, evaluated.urlOrPath)
              : evaluated.urlOrPath;
            outboundCalls.push({
              method: chainInfo.method,
              urlOrPath: fullTarget,
              targetHint: evaluated.hint ?? baseInfo?.hint,
            });
          }
        }
      }

      // 3. Standard JDK `HttpRequest.newBuilder(URI.create("..."))` or `.uri(URI.create("..."))`
      if (
        (mName === 'newBuilder' && objNode?.text === 'HttpRequest' && argsNode?.namedChildCount) ||
        (mName === 'uri' && argsNode?.namedChildCount && !inspectFluentHttpChain(objNode!).method)
      ) {
        const arg0 = argsNode.namedChild(0)!;
        const evaluated = evalJavaUrlArg(arg0, stringBindings, propertyHints);
        if (evaluated && (evaluated.urlOrPath.includes('/') || evaluated.hint)) {
          // Walk enclosing chain upward if present to detect .GET() / .POST(...) / .PUT(...) / .DELETE()
          let verb = 'ANY';
          let parent: Parser.SyntaxNode | null = node.parent;
          for (let hop = 0; hop < 6 && parent; hop++, parent = parent.parent) {
            if (parent.type === 'method_invocation') {
              const pn = parent.childForFieldName('name')?.text;
              if (pn && JAXRS_VERB_ANNOTATIONS.has(pn)) {
                verb = pn;
                break;
              }
            }
          }
          outboundCalls.push({
            method: verb,
            urlOrPath: evaluated.urlOrPath,
            targetHint: evaluated.hint,
          });
        }
      }
    }

    for (let i = node.namedChildCount - 1; i >= 0; i--) {
      const c = node.namedChild(i);
      if (c) stack.push(c);
    }
  }
}

function inspectFluentHttpChain(objNode: Parser.SyntaxNode): {
  method: string | null;
  rootIdent?: string;
} {
  let method: string | null = null;
  let cur: Parser.SyntaxNode | null = objNode;
  while (cur) {
    if (cur.type === 'method_invocation') {
      const name = cur.childForFieldName('name')?.text ?? '';
      const upper = name.toUpperCase();
      if (JAXRS_VERB_ANNOTATIONS.has(upper)) {
        method = upper;
      }
      cur = cur.childForFieldName('object');
    } else if (cur.type === 'field_access') {
      const field = cur.childForFieldName('field')?.text;
      return { method, rootIdent: field };
    } else if (cur.type === 'identifier') {
      return { method, rootIdent: cur.text };
    } else {
      break;
    }
  }
  return { method };
}

function extractJavaAnnotations(
  declNode: Parser.SyntaxNode,
  stringBindings: Map<string, string>,
): ParsedJavaAnnotation[] {
  const modNode = declNode.namedChildren.find((c) => c.type === 'modifiers');
  if (!modNode) return [];

  const out: ParsedJavaAnnotation[] = [];
  for (const child of modNode.namedChildren) {
    if (child.type !== 'marker_annotation' && child.type !== 'annotation') continue;
    const rawName =
      child.childForFieldName('name')?.text ??
      child.namedChildren.find((c) => c.type === 'identifier' || c.type === 'scoped_identifier')?.text ??
      '';
    const simpleName = rawName.includes('.') ? rawName.slice(rawName.lastIndexOf('.') + 1) : rawName;
    if (!simpleName) continue;

    const defaultValues: string[] = [];
    const namedArgs = new Map<string, string[]>();
    const argsList = child.namedChildren.find((c) => c.type === 'annotation_argument_list') ?? null;

    if (argsList) {
      for (const arg of argsList.namedChildren) {
        if (arg.type === 'element_value_pair') {
          const key = arg.childForFieldName('key')?.text ?? arg.namedChild(0)?.text;
          const valNode = arg.childForFieldName('value') ?? arg.namedChild(1);
          if (key && valNode) {
            const vals = extractJavaAnnotationValues(valNode, stringBindings);
            if (vals.length > 0) namedArgs.set(key, vals);
          }
        } else {
          defaultValues.push(...extractJavaAnnotationValues(arg, stringBindings));
        }
      }
    }

    out.push({ simpleName, defaultValues, namedArgs, rawArgsNode: argsList });
  }
  return out;
}

function extractJavaAnnotationValues(
  valNode: Parser.SyntaxNode,
  stringBindings: Map<string, string>,
): string[] {
  if (valNode.type === 'element_value_array_initializer') {
    const out: string[] = [];
    for (const item of valNode.namedChildren) {
      const s = evalJavaStringExpr(item, stringBindings);
      if (s !== null) out.push(s);
    }
    return out;
  }
  const single = evalJavaStringExpr(valNode, stringBindings);
  return single !== null ? [single] : [];
}

function getAnnotationPaths(ann: ParsedJavaAnnotation): string[] {
  const fromPath = ann.namedArgs.get('path');
  if (fromPath && fromPath.length > 0) return fromPath;
  const fromVal = ann.namedArgs.get('value');
  if (fromVal && fromVal.length > 0) return fromVal;
  return ann.defaultValues;
}

function resolveRequestMappingMethod(ann: ParsedJavaAnnotation): string {
  const raw = ann.rawArgsNode?.text ?? '';
  const m = raw.match(/RequestMethod\.(GET|POST|PUT|DELETE|PATCH)/);
  return m?.[1] ?? 'ANY';
}

function evalJavaUrlArg(
  node: Parser.SyntaxNode,
  stringBindings: Map<string, string>,
  propertyHints: Map<string, string>,
): { urlOrPath: string; hint?: string } | null {
  // Unwrap `URI.create(expr)` or `new URI(expr)`
  if (node.type === 'method_invocation') {
    const name = node.childForFieldName('name')?.text;
    const args = node.childForFieldName('arguments');
    if ((name === 'create' || name === 'valueOf' || name === 'formatted') && args?.namedChildCount) {
      if (name === 'formatted') {
        const obj = node.childForFieldName('object');
        if (obj) return evalJavaUrlArg(obj, stringBindings, propertyHints);
      }
      return evalJavaUrlArg(args.namedChild(0)!, stringBindings, propertyHints);
    }
    if (name === 'format' && args && args.namedChildCount >= 1) {
      return evalJavaUrlArg(args.namedChild(0)!, stringBindings, propertyHints);
    }
  }
  if (node.type === 'object_creation_expression') {
    const args = node.childForFieldName('arguments');
    if (args?.namedChildCount) {
      return evalJavaUrlArg(args.namedChild(0)!, stringBindings, propertyHints);
    }
  }

  let detectedHint: string | undefined;
  const val = evalJavaUrlConcat(node, stringBindings, propertyHints, (h) => {
    if (!detectedHint) detectedHint = h;
  });
  if (!val) return null;
  // Convert `String.format` `%s` / `%d` placeholders into `{}`
  const normalized = val.replace(/%[sd]/g, '{}');
  return { urlOrPath: normalized, hint: detectedHint };
}

function evalJavaUrlConcat(
  node: Parser.SyntaxNode,
  stringBindings: Map<string, string>,
  propertyHints: Map<string, string>,
  onHint: (h: string) => void,
): string | null {
  if (node.type === 'string_literal') {
    return unquoteJavaString(node.text);
  }
  if (node.type === 'parenthesized_expression' && node.namedChildCount > 0) {
    return evalJavaUrlConcat(node.namedChild(0)!, stringBindings, propertyHints, onHint);
  }
  if (node.type === 'identifier' || node.type === 'field_access') {
    const key = node.text.replace(/^this\./, '').trim();
    const pHint = propertyHints.get(key);
    if (pHint) onHint(pHint);
    const bound = stringBindings.get(key);
    if (bound !== undefined) {
      const propToken = bound.match(/^__PROP:([^_].*?)__(.*)$/);
      if (propToken) {
        onHint(propToken[1]!);
        return propToken[2] || '';
      }
      return bound;
    }
    // Runtime parameter or variable inside concatenation -> `{}` wildcard segment!
    return '{}';
  }
  if (node.type === 'binary_expression' && node.text.includes('+')) {
    const left = node.childForFieldName('left') ?? node.namedChild(0);
    const right = node.childForFieldName('right') ?? node.namedChild(1);
    if (!left || !right) return null;
    const l = evalJavaUrlConcat(left, stringBindings, propertyHints, onHint);
    const r = evalJavaUrlConcat(right, stringBindings, propertyHints, onHint);
    if (l === null || r === null) return null;
    return `${l}${r}`;
  }
  // Method calls inside URL concatenation (e.g. `+ order.getId()` or `+ URLEncoder.encode(id)`) -> `{}`
  if (node.type === 'method_invocation') {
    return '{}';
  }
  return null;
}

function evalJavaStringExpr(
  node: Parser.SyntaxNode,
  stringBindings: Map<string, string>,
): string | null {
  if (node.type === 'string_literal') {
    return unquoteJavaString(node.text);
  }
  if (node.type === 'parenthesized_expression' && node.namedChildCount > 0) {
    return evalJavaStringExpr(node.namedChild(0)!, stringBindings);
  }
  if (node.type === 'identifier' || node.type === 'field_access') {
    const key = node.text.replace(/^this\./, '').trim();
    return stringBindings.get(key) ?? null;
  }
  if (node.type === 'binary_expression' && node.text.includes('+')) {
    const left = node.childForFieldName('left') ?? node.namedChild(0);
    const right = node.childForFieldName('right') ?? node.namedChild(1);
    if (!left || !right) return null;
    const l = evalJavaStringExpr(left, stringBindings);
    const r = evalJavaStringExpr(right, stringBindings);
    if (l !== null && r !== null) return `${l}${r}`;
  }
  return null;
}

function unquoteJavaString(raw: string): string {
  const t = raw.trim();
  if (t.startsWith('"""') && t.endsWith('"""') && t.length >= 6) {
    return t.slice(3, -3).trim();
  }
  if (t.startsWith('"') && t.endsWith('"') && t.length >= 2) {
    return t.slice(1, -1);
  }
  return t;
}

function cleanPlaceholderHint(raw?: string): string | undefined {
  if (!raw) return undefined;
  const m = raw.match(/^\$\{([^}:]+)(?::([^}]*))?\}$/);
  if (m) return m[2]?.trim() || m[1]?.trim();
  if (raw.startsWith('__PROP:') && raw.endsWith('__')) {
    return raw.slice(7, -2);
  }
  return raw.trim() || undefined;
}

function joinUrlAndPath(base: string, sub: string): string {
  const b = base.replace(/^__PROP:[^_].*?__/, '').trim();
  const s = sub.replace(/^__PROP:[^_].*?__/, '').trim();
  if (!b) return s;
  if (!s) return b;
  if (b.endsWith('/') && s.startsWith('/')) return `${b}${s.slice(1)}`;
  if (!b.endsWith('/') && !s.startsWith('/')) return `${b}/${s}`;
  return `${b}${s}`;
}
