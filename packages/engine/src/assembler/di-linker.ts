import { GraphEdgeSchema, GraphNodeSchema, type GraphEdge, type GraphNode } from '@sysgraph/schema';
import type { FileDiDescriptor, RawDiInjection, RawDiProducer, RawDiTypeDecl } from '../types.js';

const SCALAR_BEAN_TYPES = new Set([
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
  'Number',
  'Map',
  'List',
  'Set',
  'Collection',
  'Properties',
  'Optional',
  'string',
  'number',
  'boolean',
  'object',
]);

interface IndexedTypeEntry {
  desc: FileDiDescriptor;
  decl: RawDiTypeDecl;
  fqcn?: string;
}

interface IndexedProducerEntry {
  desc: FileDiDescriptor;
  producer: RawDiProducer;
  resolvedContractKey?: string;
}

/**
 * Main-thread Dependency Injection (DI) linker & node tagger.
 *
 * Framework-general across:
 * - Java: Spring (`@Component`/`@Service`/`@Repository`/`@Configuration`/`@Bean`/`@Autowired`/`@Qualifier`/`@Primary`),
 *   Jakarta EE / CDI / Quarkus (`@ApplicationScoped`/`@RequestScoped`/`@Produces`/`@Inject`/`@Named`/`@Default`),
 *   JSR-330 / Micronaut / Guice (`@Singleton`/`@Factory`/`@Provides`), and Lombok (`@RequiredArgsConstructor`).
 * - TypeScript: Angular (`@Injectable`/`@Component`/`inject()`/`InjectionToken`/`{ provide, useClass, useFactory }`),
 *   NestJS (`@Controller`/`@Injectable`/`@Module`), TSyringe / Inversify.
 * - Python: FastAPI / Litestar (`Depends`/`Security`/`Provide`).
 *
 * Performs three responsibilities on the main thread:
 * 1. Tags DI provider (`di-provider`) and DI consumer (`di-consumer`) file nodes and attaches structured DI metadata.
 * 2. Resolves producer methods & factory bindings (`@Bean`, `@Produces`, `@Provides`, `useFactory`, `useClass`, `useExisting`)
 *    from consumer files to producer files (and `useClass` implementation files).
 * 3. Resolves interface-to-implementation & abstract-class-to-implementation IoC wiring (`kind: 'injects'`).
 */
export function linkDependencyInjection(params: {
  descriptors: ReadonlyArray<FileDiDescriptor>;
  nodes: Map<string, GraphNode>;
  edges: Map<string, GraphEdge>;
}): void {
  const { descriptors, nodes, edges } = params;
  if (descriptors.length === 0) return;

  // 1. Collect custom meta-annotated DI stereotypes per repo (e.g. `@Component public @interface UseCase`)
  const customStereotypesByRepo = new Map<string, Set<string>>();
  for (const d of descriptors) {
    if (d.definedStereotypes.length === 0) continue;
    let set = customStereotypesByRepo.get(d.repoId);
    if (!set) {
      set = new Set<string>();
      customStereotypesByRepo.set(d.repoId, set);
    }
    for (const st of d.definedStereotypes) {
      set.add(st);
    }
  }

  // Promote classes annotated with custom repo stereotypes to `isDiProvider = true`
  const workingDescs: FileDiDescriptor[] = descriptors.map((d) => {
    const customSet = customStereotypesByRepo.get(d.repoId);
    if (!customSet || customSet.size === 0) return d;
    let becameProvider = d.isDiProvider;
    let becameConsumer = d.isDiConsumer;
    const extraInjections: RawDiInjection[] = [];
    const updatedTypes = d.types.map((t) => {
      if (!t.isDiProvider && t.annotations?.some((a) => customSet.has(a))) {
        becameProvider = true;
        if (t.deferredCtorInjections && t.deferredCtorInjections.length > 0) {
          extraInjections.push(...t.deferredCtorInjections);
          becameConsumer = true;
        }
        return { ...t, isDiProvider: true };
      }
      return t;
    });
    return becameProvider !== d.isDiProvider ||
      becameConsumer !== d.isDiConsumer ||
      extraInjections.length > 0
      ? {
          ...d,
          isDiProvider: becameProvider,
          isDiConsumer: becameConsumer,
          types: updatedTypes,
          injections:
            extraInjections.length > 0
              ? [...d.injections, ...extraInjections]
              : d.injections,
        }
      : d;
  });

  // 2. Tag DI providers & consumers on GraphNodes and enrich metadata
  //    (For C++, defer tagging until contract resolution so plain inheritance/pointer fields
  //     that don't target workspace pure-virtual contracts never add noisy DI tags.)
  for (const desc of workingDescs) {
    if (desc.language === 'cpp') continue;
    if (!desc.isDiProvider && !desc.isDiConsumer) continue;
    const existing = nodes.get(desc.fileNodeId);
    if (!existing) continue;

    const nextTags = new Set(existing.tags);
    if (desc.isDiProvider) nextTags.add('di-provider');
    if (desc.isDiConsumer) nextTags.add('di-consumer');

    const providedTypes = desc.types
      .filter((t) => t.isDiProvider)
      .map((t) => t.name);
    const producedTypes = desc.producers.map(
      (p) => `${p.producerKind} ${p.producedType}`,
    );
    const injectedTypes = Array.from(
      new Set(
        desc.injections.map((inj) =>
          inj.qualifier && inj.qualifier !== inj.targetType
            ? `${inj.targetType} (@${inj.qualifier})`
            : inj.targetType,
        ),
      ),
    );

    const extraMeta: Record<string, unknown> = {};
    if (providedTypes.length > 0) extraMeta.diProvidedTypes = providedTypes;
    if (producedTypes.length > 0) extraMeta.diProducedTypes = producedTypes;
    if (injectedTypes.length > 0) extraMeta.diInjectedTypes = injectedTypes;

    nodes.set(
      desc.fileNodeId,
      GraphNodeSchema.parse({
        ...existing,
        tags: Array.from(nextTags),
        metadata: {
          ...existing.metadata,
          ...extraMeta,
        },
      }),
    );
  }

  // 3. Index all declared types (interfaces, abstract classes, tokens, concrete classes)
  const typesBySimpleName = new Map<string, IndexedTypeEntry[]>();
  const typeByJavaFqcn = new Map<string, IndexedTypeEntry>();
  const typesByFileAndName = new Map<string, IndexedTypeEntry>();

  for (const desc of workingDescs) {
    if (!nodes.has(desc.fileNodeId)) continue;
    for (const decl of desc.types) {
      const fqcn =
        desc.language === 'java'
          ? desc.javaPackage
            ? `${desc.javaPackage}.${decl.name}`
            : decl.name
          : undefined;
      const entry: IndexedTypeEntry = { desc, decl, fqcn };

      const list = typesBySimpleName.get(decl.name) ?? [];
      list.push(entry);
      typesBySimpleName.set(decl.name, list);

      if (fqcn) {
        typeByJavaFqcn.set(fqcn, entry);
      }
      typesByFileAndName.set(`${desc.fileNodeId}::${decl.name}`, entry);
    }
  }

  /**
   * Resolves a simple type/token identifier referenced inside `contextDesc` to an exact
   * workspace `IndexedTypeEntry` when that type is declared in the workspace, or returns `null`
   * if it is an external framework/JDK type (like `WebClient`, `RestTemplate`, `PasswordEncoder`, `Clock`).
   */
  const resolveWorkspaceTypeFromContext = (
    contextDesc: FileDiDescriptor,
    simpleTypeName: string,
  ): IndexedTypeEntry | null => {
    // Same-file declaration
    const inSelf = typesByFileAndName.get(`${contextDesc.fileNodeId}::${simpleTypeName}`);
    if (inSelf) return inSelf;

    if (contextDesc.language === 'java') {
      // Explicit Java import `import com.acme.port.PaymentGateway;`
      for (const imp of contextDesc.explicitImports) {
        if (imp === simpleTypeName || imp.endsWith(`.${simpleTypeName}`)) {
          const hit = typeByJavaFqcn.get(imp);
          if (hit && hit.desc.repoId === contextDesc.repoId) return hit;
        }
      }
      // Same Java package
      if (contextDesc.javaPackage) {
        const samePkg = typeByJavaFqcn.get(`${contextDesc.javaPackage}.${simpleTypeName}`);
        if (samePkg && samePkg.desc.repoId === contextDesc.repoId) return samePkg;
      }
      // Wildcard Java package imports
      for (const pkg of contextDesc.wildcardPackages) {
        const wildHit = typeByJavaFqcn.get(`${pkg}.${simpleTypeName}`);
        if (wildHit && wildHit.desc.repoId === contextDesc.repoId) return wildHit;
      }
    } else {
      // TS/JS: check files directly imported by `contextDesc` first!
      for (const impFileId of contextDesc.resolvedImportFileIds) {
        const hit = typesByFileAndName.get(`${impFileId}::${simpleTypeName}`);
        if (hit) return hit;
      }
    }

    // Fallback: unique type with that name inside the exact same microservice (`serviceNodeId`)
    const sameServiceHits = (typesBySimpleName.get(simpleTypeName) ?? []).filter(
      (e) =>
        e.desc.serviceNodeId === contextDesc.serviceNodeId &&
        e.desc.language === contextDesc.language,
    );
    if (sameServiceHits.length === 1) return sameServiceHits[0]!;

    // C++ cross-target fallback within the same repository (e.g. executable target -> shared CMake interface library via transitive #include)
    if (contextDesc.language === 'cpp') {
      const sameRepoCpp = (typesBySimpleName.get(simpleTypeName) ?? []).filter(
        (e) => e.desc.repoId === contextDesc.repoId && e.desc.language === 'cpp',
      );
      if (sameRepoCpp.length === 1) return sameRepoCpp[0]!;
      if (sameRepoCpp.length > 1 && contextDesc.cppNamespace) {
        const sameNs = sameRepoCpp.filter((e) => e.desc.cppNamespace === contextDesc.cppNamespace);
        if (sameNs.length === 1) return sameNs[0]!;
      }
    }

    return null;
  };

  /**
   * Computes a canonical contract key for matching producers & consumers of type `simpleTypeName`
   * inside `contextDesc` (works for both workspace-defined types and external library types like `WebClient`!).
   */
  const computeContractKey = (
    contextDesc: FileDiDescriptor,
    simpleTypeName: string,
  ): { key: string; workspaceType: IndexedTypeEntry | null } => {
    const wsType = resolveWorkspaceTypeFromContext(contextDesc, simpleTypeName);
    if (wsType) {
      return {
        key: `ws:${wsType.desc.fileNodeId}::${wsType.decl.name}`,
        workspaceType: wsType,
      };
    }

    if (contextDesc.language === 'java') {
      for (const imp of contextDesc.explicitImports) {
        if (imp === simpleTypeName || imp.endsWith(`.${simpleTypeName}`)) {
          return { key: `ext:java:${imp}`, workspaceType: null };
        }
      }
    }

    return {
      key: `ext:${contextDesc.language}:${simpleTypeName}`,
      workspaceType: null,
    };
  };

  // 4. Build interface/abstract-class -> concrete DI provider implementation index (supporting 2-hop inheritance!)
  const implementationsByContractKey = new Map<string, IndexedTypeEntry[]>();

  const resolveDirectSupertypeEntries = (entry: IndexedTypeEntry): IndexedTypeEntry[] => {
    const out: IndexedTypeEntry[] = [];
    for (const supName of entry.decl.supertypes) {
      const resolved = resolveWorkspaceTypeFromContext(entry.desc, supName);
      if (resolved) out.push(resolved);
    }
    return out;
  };

  for (const desc of workingDescs) {
    for (const decl of desc.types) {
      // Only concrete DI-managed provider classes can satisfy interface/abstract-class IoC injections
      if (decl.kind !== 'class' || !decl.isDiProvider) continue;
      const implEntry = typesByFileAndName.get(`${desc.fileNodeId}::${decl.name}`);
      if (!implEntry) continue;

      // Traverse up to 3 supertype hops (e.g. `StripeGateway extends BaseGateway implements PaymentGateway`,
      // and `AUTH_PORT = new InjectionToken<AuthPort>()` whose supertype is `AuthPort`)
      const visitedContracts = new Set<string>();
      const queue: IndexedTypeEntry[] = resolveDirectSupertypeEntries(implEntry);
      let depth = 0;
      while (queue.length > 0 && depth < 3) {
        const levelSize = queue.length;
        for (let i = 0; i < levelSize; i++) {
          const supEntry = queue.shift()!;
          const contractKey = `ws:${supEntry.desc.fileNodeId}::${supEntry.decl.name}`;
          if (visitedContracts.has(contractKey)) continue;
          visitedContracts.add(contractKey);

          if (supEntry.decl.kind === 'interface' || supEntry.decl.kind === 'abstract_class') {
            const arr = implementationsByContractKey.get(contractKey) ?? [];
            arr.push(implEntry);
            implementationsByContractKey.set(contractKey, arr);
          }
          for (const parentSup of resolveDirectSupertypeEntries(supEntry)) {
            queue.push(parentSup);
          }
        }
        depth++;
      }
    }
  }

  // Also link `InjectionToken<Interface>` contracts to implementations of `Interface`!
  for (const desc of workingDescs) {
    for (const decl of desc.types) {
      if (decl.kind !== 'interface' || decl.supertypes.length === 0) continue;
      const tokenEntry = typesByFileAndName.get(`${desc.fileNodeId}::${decl.name}`);
      if (!tokenEntry) continue;
      const tokenKey = `ws:${desc.fileNodeId}::${decl.name}`;
      for (const supName of decl.supertypes) {
        const supEntry = resolveWorkspaceTypeFromContext(desc, supName);
        if (!supEntry) continue;
        const supKey = `ws:${supEntry.desc.fileNodeId}::${supEntry.decl.name}`;
        const impls = implementationsByContractKey.get(supKey);
        if (impls && impls.length > 0) {
          const existing = implementationsByContractKey.get(tokenKey) ?? [];
          for (const im of impls) {
            if (!existing.includes(im)) existing.push(im);
          }
          implementationsByContractKey.set(tokenKey, existing);
        }
      }
    }
  }

  // 5. Index all `@Bean` / `@Produces` / `@Provides` / `{ provide, useClass / useFactory }` producers
  const producersByContractKey = new Map<string, IndexedProducerEntry[]>();
  const producersBySimpleName = new Map<string, IndexedProducerEntry[]>();

  for (const desc of workingDescs) {
    if (!nodes.has(desc.fileNodeId)) continue;
    for (const producer of desc.producers) {
      const { key } = computeContractKey(desc, producer.producedType);
      const entry: IndexedProducerEntry = {
        desc,
        producer,
        resolvedContractKey: key,
      };
      const byKey = producersByContractKey.get(key) ?? [];
      byKey.push(entry);
      producersByContractKey.set(key, byKey);

      const bySimple = producersBySimpleName.get(producer.producedType) ?? [];
      bySimple.push(entry);
      producersBySimpleName.set(producer.producedType, bySimple);
    }
  }

  // 6. Match every consumer's DI injection points against producers & interface implementations!
  const diBindingsByFilePair = new Map<
    string,
    { fromFileId: string; toFileId: string; labels: Set<string> }
  >();
  const verifiedCppProviderTypesByFile = new Map<string, Set<string>>();
  const verifiedCppInjectedTypesByFile = new Map<string, Set<string>>();

  for (const implList of implementationsByContractKey.values()) {
    for (const impl of implList) {
      if (impl.desc.language === 'cpp') {
        const set = verifiedCppProviderTypesByFile.get(impl.desc.fileNodeId) ?? new Set<string>();
        set.add(impl.decl.name);
        verifiedCppProviderTypesByFile.set(impl.desc.fileNodeId, set);
      }
    }
  }

  const addDiBinding = (fromFileId: string, toFileId: string, label: string) => {
    if (fromFileId === toFileId) return;
    if (!nodes.has(fromFileId) || !nodes.has(toFileId)) return;
    const pairKey = `${fromFileId}->${toFileId}`;
    let bucket = diBindingsByFilePair.get(pairKey);
    if (!bucket) {
      bucket = { fromFileId, toFileId, labels: new Set<string>() };
      diBindingsByFilePair.set(pairKey, bucket);
    }
    bucket.labels.add(label);
  };

  for (const consumer of workingDescs) {
    if (consumer.injections.length === 0 || !nodes.has(consumer.fileNodeId)) continue;

    for (const inj of consumer.injections) {
      const isScalar = SCALAR_BEAN_TYPES.has(inj.targetType);
      if (isScalar && !inj.qualifier) continue;

      const { key: contractKey, workspaceType } = computeContractKey(consumer, inj.targetType);
      const contractOwnerServiceId = workspaceType?.desc.serviceNodeId;

      // A. Match `@Bean` / `@Produces` / `@Provides` / `useFactory` / `useClass` producer methods & bindings
      let candidateProducers = producersByContractKey.get(contractKey) ?? [];
      if (candidateProducers.length === 0 && !isScalar) {
        // Fallback when consumer or producer used wildcard import for external library bean type
        candidateProducers = (producersBySimpleName.get(inj.targetType) ?? []).filter(
          (p) =>
            p.desc.language === consumer.language &&
            p.desc.serviceNodeId === consumer.serviceNodeId,
        );
      }

      const scopedProducers = scopeDiCandidates(
        consumer,
        contractOwnerServiceId,
        candidateProducers,
        (p) => p.desc,
      );
      const matchedProducers = disambiguateProducers(inj, scopedProducers);

      for (const mp of matchedProducers) {
        addDiBinding(
          consumer.fileNodeId,
          mp.desc.fileNodeId,
          `${mp.producer.producerKind} ${mp.producer.producedType}`,
        );

        // If `{ provide: AuthPort, useClass: JwtAuthAdapter }`, ALSO wire consumer directly to `JwtAuthAdapter`'s file!
        if (mp.producer.implementationType) {
          const implTypeEntry =
            resolveWorkspaceTypeFromContext(mp.desc, mp.producer.implementationType) ??
            resolveWorkspaceTypeFromContext(consumer, mp.producer.implementationType);
          if (implTypeEntry) {
            addDiBinding(
              consumer.fileNodeId,
              implTypeEntry.desc.fileNodeId,
              `DI: ${mp.producer.producedType}`,
            );
          }
        }
      }

      // B. Match Interface / Abstract-Class / InjectionToken -> Concrete DI Provider Implementation(s)
      if (
        workspaceType &&
        (workspaceType.decl.kind === 'interface' || workspaceType.decl.kind === 'abstract_class')
      ) {
        const rawImpls = implementationsByContractKey.get(contractKey) ?? [];
        const scopedImpls = scopeDiCandidates(
          consumer,
          contractOwnerServiceId,
          rawImpls,
          (im) => im.desc,
        );
        const matchedImpls = disambiguateImplementations(inj, scopedImpls);

        for (const impl of matchedImpls) {
          addDiBinding(
            consumer.fileNodeId,
            impl.desc.fileNodeId,
            `DI: ${inj.targetType}`,
          );
          if (consumer.language === 'cpp') {
            const set =
              verifiedCppInjectedTypesByFile.get(consumer.fileNodeId) ?? new Set<string>();
            set.add(inj.targetType);
            verifiedCppInjectedTypesByFile.set(consumer.fileNodeId, set);
          }
        }
      }
    }
  }

  // Apply verified C++ pure-virtual interface provider & consumer tags/metadata cleanly
  const cppTouchedFiles = new Set<string>([
    ...verifiedCppProviderTypesByFile.keys(),
    ...verifiedCppInjectedTypesByFile.keys(),
  ]);
  for (const fileId of cppTouchedFiles) {
    const existing = nodes.get(fileId);
    if (!existing) continue;
    const provided = Array.from(verifiedCppProviderTypesByFile.get(fileId) ?? []);
    const injected = Array.from(verifiedCppInjectedTypesByFile.get(fileId) ?? []);
    const nextTags = new Set(existing.tags);
    const extraMeta: Record<string, unknown> = {};
    if (provided.length > 0) {
      nextTags.add('di-provider');
      extraMeta.diProvidedTypes = provided;
    }
    if (injected.length > 0) {
      nextTags.add('di-consumer');
      extraMeta.diInjectedTypes = injected;
    }
    nodes.set(
      fileId,
      GraphNodeSchema.parse({
        ...existing,
        tags: Array.from(nextTags),
        metadata: {
          ...existing.metadata,
          ...extraMeta,
        },
      }),
    );
  }

  // 7. Emit canonical `kind: 'injects'` edges into the graph
  for (const pair of diBindingsByFilePair.values()) {
    const labelArr = Array.from(pair.labels).sort();
    const label =
      labelArr.length === 1
        ? labelArr[0]!
        : `${labelArr.length} DI bindings (${labelArr[0]})`;
    const id = `edge:${pair.fromFileId}->${pair.toFileId}:injects`;
    if (!edges.has(id)) {
      edges.set(
        id,
        GraphEdgeSchema.parse({
          id,
          from: pair.fromFileId,
          to: pair.toFileId,
          kind: 'injects',
          label,
          weight: labelArr.length,
          metadata: {
            bindings: labelArr,
          },
        }),
      );
    }
  }
}

/**
 * Scopes DI candidates in-process:
 * 1. Always prefer providers/producers inside the exact same Tier 1 microservice (`serviceNodeId`).
 * 2. Fallback to shared library modules in the same repo ONLY when the provider lives in the contract's
 *    owning module/service (never cross-wiring sibling microservice A to sibling microservice B!).
 */
function scopeDiCandidates<T>(
  consumer: FileDiDescriptor,
  contractOwnerServiceId: string | undefined,
  candidates: ReadonlyArray<T>,
  getDesc: (item: T) => FileDiDescriptor,
): T[] {
  const langMatched = candidates.filter((c) => getDesc(c).language === consumer.language);
  const sameService = langMatched.filter(
    (c) => getDesc(c).serviceNodeId === consumer.serviceNodeId,
  );
  if (sameService.length > 0) return sameService;

  if (contractOwnerServiceId && contractOwnerServiceId !== consumer.serviceNodeId) {
    return langMatched.filter(
      (c) =>
        getDesc(c).repoId === consumer.repoId &&
        getDesc(c).serviceNodeId === contractOwnerServiceId,
    );
  }
  return [];
}

function disambiguateProducers(
  inj: RawDiInjection,
  candidates: IndexedProducerEntry[],
): IndexedProducerEntry[] {
  if (candidates.length === 0) return [];

  if (inj.qualifier) {
    const qLower = inj.qualifier.toLowerCase();
    const byQual = candidates.filter(
      (c) =>
        c.producer.qualifiers.some((q) => q.toLowerCase() === qLower) ||
        c.producer.producerName?.toLowerCase() === qLower,
    );
    if (byQual.length > 0) return deduplicateByFileId(byQual, (x) => x.desc.fileNodeId);
    // If an explicit qualifier was requested on a scalar type (`String`) and didn't match, reject!
    if (SCALAR_BEAN_TYPES.has(inj.targetType)) return [];
  }

  if (!inj.isCollection && candidates.length > 1) {
    const primaries = candidates.filter((c) => c.producer.isPrimary);
    if (primaries.length > 0) {
      return deduplicateByFileId(primaries, (x) => x.desc.fileNodeId);
    }
  }

  return deduplicateByFileId(candidates, (x) => x.desc.fileNodeId);
}

function disambiguateImplementations(
  inj: RawDiInjection,
  candidates: IndexedTypeEntry[],
): IndexedTypeEntry[] {
  if (candidates.length === 0) return [];

  if (inj.qualifier) {
    const qLower = inj.qualifier.toLowerCase();
    const byQual = candidates.filter((c) => {
      if (c.decl.qualifiers.some((q) => q.toLowerCase() === qLower)) return true;
      const decap = c.decl.name.charAt(0).toLowerCase() + c.decl.name.slice(1);
      return decap.toLowerCase() === qLower || c.decl.name.toLowerCase() === qLower;
    });
    if (byQual.length > 0) return deduplicateByFileId(byQual, (x) => x.desc.fileNodeId);
  }

  if (!inj.isCollection && candidates.length > 1) {
    const primaries = candidates.filter((c) => c.decl.isPrimary);
    if (primaries.length > 0) {
      return deduplicateByFileId(primaries, (x) => x.desc.fileNodeId);
    }
  }

  return deduplicateByFileId(candidates, (x) => x.desc.fileNodeId);
}

function deduplicateByFileId<T>(items: T[], getFileId: (item: T) => string): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    const id = getFileId(item);
    if (!seen.has(id)) {
      seen.add(id);
      out.push(item);
    }
  }
  return out;
}
