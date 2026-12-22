import type { GraphEdge, GraphNode, WorkspaceRoot } from '@sysgraph/schema';

export interface VirtualFile {
  repoId: string;
  repoName: string;
  repoRoot: string;
  /** POSIX-normalized path relative to repoRoot, e.g. "apps/server/src/index.ts" */
  relPath: string;
  /** Absolute filesystem path */
  absPath: string;
  /** File byte size on disk when known */
  sizeBytes?: number;
  /** True when the file is known binary or exceeds inline UTF-8 parse budget */
  isBinary?: boolean;
  /** Optional pre-known content hash or git blob SHA for instant cache lookup */
  contentHash?: string;
  /** Lazy UTF-8 content loader */
  readText: () => Promise<string>;
}

export interface WranglerClassLink {
  repoId: string;
  serviceNodeId: string;
  bindingNodeId: string;
  className: string;
}

export interface ServiceEntrypointLink {
  repoId: string;
  serviceNodeId: string;
  relPath: string;
}

export interface ExposedHttpRoute {
  repoId: string;
  fileNodeId: string;
  serviceNodeId: string;
  groupNodeId: string;
  method: string; // 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH' | 'ANY'
  /** Normalized route template with '{}' parameter slots, e.g. "/api/orders/{}" */
  normalizedPath: string;
  /** Human-readable route path, e.g. "/api/orders/{id}" */
  displayPath: string;
}

export interface OutboundHttpCall {
  repoId: string;
  fileNodeId: string;
  serviceNodeId: string;
  groupNodeId: string;
  method: string; // 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH' | 'ANY'
  /** Normalized path portion with '{}' parameter slots, e.g. "/api/orders/{}" */
  normalizedPath: string;
  /** Human-readable path or endpoint label */
  displayPath: string;
  /** Optional target host/port/service hint (from URL host, @FeignClient name, property key, or dev proxy) */
  targetHint?: string;
}

export interface ServiceRoutingMetadata {
  serviceNodeId: string;
  repoId: string;
  /** Candidate names/aliases matching URL hosts, Feign client names, or property keys (lowercased) */
  aliases: string[];
  /** Configured server listen ports (e.g. "8080", "8082" from application.yml / .properties) */
  ports: string[];
  /** Optional servlet/API context path prefix (e.g. "/orders-api") */
  contextPath?: string;
}

export interface ProxyRouteRule {
  repoId: string;
  /** Source service or module owning this proxy config (e.g. Angular web module) */
  ownerServiceNodeId: string;
  pathPrefix: string; // e.g. "/api/billing" or "/api"
  targetHostPort: string; // e.g. "localhost:8082" or "billing-service:8082"
  stripPrefix?: string; // e.g. "/api" from pathRewrite {"^/api": ""}
}

export interface RawDiTypeDecl {
  name: string;
  kind: 'class' | 'interface' | 'abstract_class';
  /** Superclasses and implemented interfaces (simple or nested type names, stripped of `<...>`) */
  supertypes: string[];
  /** True if decorated/annotated as a DI-managed component/bean/service */
  isDiProvider: boolean;
  /** Annotation/decorator simple names on this type (supports custom meta-stereotypes) */
  annotations?: string[];
  /** Optional explicit qualifier / bean names (e.g. `@Service("stripe")`, `@Named("fast")`) */
  qualifiers: string[];
  /** True if marked `@Primary` (Spring) or `@Default` (Jakarta CDI) */
  isPrimary?: boolean;
  /** Deferred single-constructor params activated if a custom meta-stereotype promotes this type */
  deferredCtorInjections?: RawDiInjection[];
}

export interface RawDiProducer {
  /** Produced type or DI token name (stripped of generics), e.g. "PaymentGateway", "WebClient", "AUTH_PORT" */
  producedType: string;
  /** Producer method/field/token label, e.g. "paymentGateway" */
  producerName?: string;
  /** Producer construct label, e.g. "@Bean", "@Produces", "@Provides", "useClass", "useFactory", "useExisting", "useValue" */
  producerKind: string;
  /** Optional explicit implementation class (e.g. `{ provide: AuthPort, useClass: JwtAuthAdapter }`) */
  implementationType?: string;
  /** Explicit qualifier / bean names */
  qualifiers: string[];
  /** True if marked `@Primary` / `@Default` */
  isPrimary?: boolean;
}

export interface RawDiInjection {
  /** Injected type or token name (unwrapped from List/Set/Optional/Provider/Instance/ObjectProvider) */
  targetType: string;
  /** Optional qualifier (`@Qualifier("...")`, `@Named("...")`, `@Resource(name="...")`, `@Inject(TOKEN)`) */
  qualifier?: string;
  /** True if injected as a multi-binding collection (`List<T>`, `Set<T>`, `T[]`, `Instance<T>`) */
  isCollection?: boolean;
}

export type SocketTransportProtocol = 'UDP' | 'TCP' | 'UNIX' | 'RAW' | 'SOCKET';

export interface WireCodecDecl {
  /** Name of the serializer or deserializer function/method */
  functionName: string;
  /** Simple name of the structured wire payload type (e.g. "FramePoseHeader") */
  wireType: string;
  direction: 'serialize' | 'deserialize';
  /** Optional enclosing class/struct name if declared as a member method */
  ownerType?: string;
}

export interface SocketWrapperDecl {
  functionName: string;
  direction: 'tx' | 'rx';
  protocol: SocketTransportProtocol;
  ownerType?: string;
  directWireTypes: string[];
}

export interface FileWireDescriptor {
  repoId: string;
  fileNodeId: string;
  serviceNodeId: string;
  groupNodeId: string;
  /** Declared wire-struct serializers/deserializers in this file */
  declaredCodecs: WireCodecDecl[];
  /** Declared socket TX/RX functions/methods (containing sendto/recvfrom/send/recv/etc.) */
  declaredSocketWrappers: SocketWrapperDecl[];
  /** Socket protocols created or bound in this file (`socket(AF_INET, SOCK_DGRAM, ...)`) */
  socketProtocols: SocketTransportProtocol[];
  /** Struct types directly copied/cast into or from socket buffers in this file */
  directSocketTxTypes: string[];
  directSocketRxTypes: string[];
  /** Simple names of functions/methods invoked by executable code in this file */
  calledFunctions: string[];
  /** Resolved intra-repo fileNodeIds imported/included by this file */
  resolvedImportFileIds: string[];
  /** True if this file is a C/C++ header */
  isHeader?: boolean;
}

export interface FileDiDescriptor {
  repoId: string;
  fileNodeId: string;
  serviceNodeId: string;
  groupNodeId: string;
  language: 'java' | 'typescript' | 'python' | 'cpp';
  javaPackage?: string;
  cppNamespace?: string;
  explicitImports: string[];
  wildcardPackages: string[];
  /** Resolved intra-repo fileNodeIds imported by this file (for exact contract disambiguation) */
  resolvedImportFileIds: string[];
  /** Custom DI stereotype annotations declared in this file (e.g. `@Component public @interface UseCase`) */
  definedStereotypes: string[];
  isDiProvider: boolean;
  isDiConsumer: boolean;
  types: RawDiTypeDecl[];
  producers: RawDiProducer[];
  injections: RawDiInjection[];
}

export interface ExtractionContext {
  roots: WorkspaceRoot[];
  files: VirtualFile[];
  filesByRepo: Map<string, VirtualFile[]>;
}

export interface ExtractionResult {
  nodes: GraphNode[];
  edges: GraphEdge[];
  classLinks?: WranglerClassLink[];
  entrypointLinks?: ServiceEntrypointLink[];
  exportedClasses?: Map<string, string>; // key: `${repoId}:${className}` -> fileNodeId
  fileNodeByRelPath?: Map<string, string>; // key: `${repoId}:${relPath}` -> fileNodeId
  exposedHttpRoutes?: ExposedHttpRoute[];
  outboundHttpCalls?: OutboundHttpCall[];
  serviceRoutingMetadata?: ServiceRoutingMetadata[];
  proxyRouteRules?: ProxyRouteRule[];
  fileDiDescriptors?: FileDiDescriptor[];
  fileWireDescriptors?: FileWireDescriptor[];
}

export interface Extractor {
  name: string;
  extract(ctx: ExtractionContext): Promise<ExtractionResult>;
}

export function toPosixPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '');
}
