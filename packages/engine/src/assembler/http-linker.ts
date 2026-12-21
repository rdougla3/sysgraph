import { GraphEdgeSchema, type GraphEdge, type GraphNode } from '@sysgraph/schema';
import type {
  ExposedHttpRoute,
  OutboundHttpCall,
  ProxyRouteRule,
  ServiceRoutingMetadata,
} from '../types.js';

const STATIC_ASSET_EXT_RE = /\.(?:css|js|mjs|png|jpe?g|gif|svg|ico|webp|woff2?|ttf|map|html)$/i;

export interface ParsedEndpointTarget {
  normalizedPath: string;
  displayPath: string;
  hostPortHint?: string;
}

/**
 * Normalizes a raw URL or route path template into a canonical `{}`-parameterized path
 * and optional host:port hint, rejecting bare `/` or static asset paths.
 */
export function normalizeHttpEndpoint(rawUrlOrPath: string): ParsedEndpointTarget | null {
  let raw = rawUrlOrPath.trim();
  if (!raw) return null;

  let hostPortHint: string | undefined;

  // Extract host:port if full HTTP(S) URL or leading `{}/...` from unresolved base URL variable
  const urlSchemeMatch = raw.match(/^https?:\/\/([^/?#]+)(\/[^?#]*)?/i);
  if (urlSchemeMatch) {
    const hostPart = urlSchemeMatch[1]!.trim().toLowerCase();
    if (hostPart && !hostPart.includes('{}')) {
      hostPortHint = hostPart;
    }
    raw = urlSchemeMatch[2] || '/';
  } else if (raw.startsWith('{}/')) {
    raw = raw.slice(2);
  } else if (raw.startsWith('{}') && raw.includes('/')) {
    raw = raw.slice(raw.indexOf('/'));
  }

  // Strip query string and hash fragment
  const qIdx = raw.indexOf('?');
  if (qIdx >= 0) raw = raw.slice(0, qIdx);
  const hIdx = raw.indexOf('#');
  if (hIdx >= 0) raw = raw.slice(0, hIdx);

  raw = raw.trim();
  if (!raw) return null;
  if (!raw.startsWith('/')) {
    // Reject non-path strings that don't look like API paths
    if (!raw.includes('/')) return null;
    raw = `/${raw}`;
  }

  if (STATIC_ASSET_EXT_RE.test(raw)) return null;

  // Collapse duplicate slashes & trim trailing slash
  const displayClean = raw.replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/';
  if (displayClean === '/') return null;

  const segments = displayClean
    .split('/')
    .filter(Boolean)
    .map((seg) => {
      // Spring/JAX-RS `{id}` or `{id:.+}`, Express/Nest `:id`, template `{}` -> `{}`
      if (
        seg === '{}' ||
        /^\{[^}]*\}$/.test(seg) ||
        /^:[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(seg) ||
        seg.includes('{}')
      ) {
        return '{}';
      }
      return seg;
    });

  // Require at least one concrete static segment (not just `/{}` or `/{}/{}`)
  const hasConcreteSegment = segments.some((s) => s !== '{}' && s.length >= 2);
  if (!hasConcreteSegment) return null;

  return {
    normalizedPath: `/${segments.join('/')}`,
    displayPath: displayClean,
    hostPortHint,
  };
}

/**
 * Deterministically links outbound HTTP/REST client calls (Angular `HttpClient`, `fetch`, `axios`,
 * Spring `RestTemplate` / `WebClient` / `RestClient` / `@FeignClient`, JDK `HttpClient`, Python `httpx`/`requests`)
 * to inbound HTTP/REST server routes across sibling modules (`web -> rest`) and across microservices (`service A -> service B`).
 */
export function linkHttpCallsToRoutes(params: {
  exposedRoutes: ReadonlyArray<ExposedHttpRoute>;
  outboundCalls: ReadonlyArray<OutboundHttpCall>;
  serviceRouting: ReadonlyArray<ServiceRoutingMetadata>;
  proxyRules: ReadonlyArray<ProxyRouteRule>;
  nodes: ReadonlyMap<string, GraphNode>;
  edges: Map<string, GraphEdge>;
}): void {
  const { exposedRoutes, outboundCalls, serviceRouting, proxyRules, nodes, edges } = params;
  if (exposedRoutes.length === 0 || outboundCalls.length === 0) return;

  const routingByServiceId = new Map<string, ServiceRoutingMetadata>();
  for (const sr of serviceRouting) {
    routingByServiceId.set(sr.serviceNodeId, sr);
  }

  // Index exposed routes by normalizedPath (including contextPath-prefixed variant when configured!)
  const routesByPath = new Map<string, ExposedHttpRoute[]>();
  const registerRoutePath = (normPath: string, route: ExposedHttpRoute) => {
    const arr = routesByPath.get(normPath) ?? [];
    arr.push(route);
    routesByPath.set(normPath, arr);
  };

  for (const route of exposedRoutes) {
    if (!nodes.has(route.fileNodeId)) continue;
    registerRoutePath(route.normalizedPath, route);

    const svcMeta = routingByServiceId.get(route.serviceNodeId);
    if (svcMeta?.contextPath) {
      const prefixed = normalizeHttpEndpoint(
        `${svcMeta.contextPath.replace(/\/+$/, '')}${route.normalizedPath}`,
      );
      if (prefixed && prefixed.normalizedPath !== route.normalizedPath) {
        registerRoutePath(prefixed.normalizedPath, route);
      }
    }
  }

  // Sort proxy rules longest-prefix first
  const sortedProxies = [...proxyRules].sort((a, b) => b.pathPrefix.length - a.pathPrefix.length);

  // Track aggregated file -> file HTTP call labels so multiple endpoints between two files collapse cleanly
  const callsByFilePair = new Map<
    string,
    { fromFileId: string; toFileId: string; labels: Set<string> }
  >();

  for (const call of outboundCalls) {
    if (!nodes.has(call.fileNodeId)) continue;

    let effectiveHint = call.targetHint?.toLowerCase();
    const candidatePaths = [call.normalizedPath];

    // Check if an Angular/Webpack `proxy.conf.json` rule applies to this caller's path
    for (const pr of sortedProxies) {
      if (
        (pr.ownerServiceNodeId === call.serviceNodeId || pr.repoId === call.repoId) &&
        (call.normalizedPath === pr.pathPrefix ||
          call.normalizedPath.startsWith(`${pr.pathPrefix}/`))
      ) {
        if (!effectiveHint) effectiveHint = pr.targetHostPort;
        if (pr.stripPrefix && call.normalizedPath.startsWith(pr.stripPrefix)) {
          const rewritten = call.normalizedPath.slice(pr.stripPrefix.length) || '/';
          if (rewritten !== '/' && !candidatePaths.includes(rewritten)) {
            candidatePaths.push(rewritten);
          }
        }
        break;
      }
    }

    // Fallback gateway prefix stripping (`/api/orders/{}` -> `/orders/{}`) ONLY if exact path has no match
    const apiStripped = call.normalizedPath.replace(/^\/api(?:\/v\d+)?(?=\/)/, '');
    if (apiStripped && apiStripped !== call.normalizedPath) {
      const normStripped = normalizeHttpEndpoint(apiStripped);
      if (normStripped && !candidatePaths.includes(normStripped.normalizedPath)) {
        candidatePaths.push(normStripped.normalizedPath);
      }
    }

    let matchedCandidates: ExposedHttpRoute[] = [];
    for (const candPath of candidatePaths) {
      const hits = (routesByPath.get(candPath) ?? []).filter(
        (r) =>
          r.fileNodeId !== call.fileNodeId &&
          areHttpMethodsCompatible(call.method, r.method),
      );
      if (hits.length > 0) {
        matchedCandidates = hits;
        break;
      }
    }

    if (matchedCandidates.length === 0) continue;

    const chosen = selectBestTargetRoutes(
      call,
      effectiveHint,
      matchedCandidates,
      routingByServiceId,
    );

    const routeLabel =
      call.method === 'ANY'
        ? `REST ${call.normalizedPath}`
        : `${call.method} ${call.normalizedPath}`;

    for (const target of chosen) {
      const pairKey = `${call.fileNodeId}->${target.fileNodeId}`;
      let entry = callsByFilePair.get(pairKey);
      if (!entry) {
        entry = {
          fromFileId: call.fileNodeId,
          toFileId: target.fileNodeId,
          labels: new Set<string>(),
        };
        callsByFilePair.set(pairKey, entry);
      }
      entry.labels.add(routeLabel);
    }
  }

  for (const pair of callsByFilePair.values()) {
    const labelArr = Array.from(pair.labels).sort();
    const label =
      labelArr.length === 1
        ? labelArr[0]!
        : `${labelArr.length} REST calls (${labelArr[0]})`;
    const id = `edge:${pair.fromFileId}->${pair.toFileId}:calls`;
    if (!edges.has(id)) {
      edges.set(
        id,
        GraphEdgeSchema.parse({
          id,
          from: pair.fromFileId,
          to: pair.toFileId,
          kind: 'calls',
          label,
          weight: labelArr.length,
          metadata: {
            endpoints: labelArr,
          },
        }),
      );
    }
  }
}

function areHttpMethodsCompatible(callMethod: string, routeMethod: string): boolean {
  if (callMethod === 'ANY' || routeMethod === 'ANY') return true;
  return callMethod.toUpperCase() === routeMethod.toUpperCase();
}

function selectBestTargetRoutes(
  call: OutboundHttpCall,
  hint: string | undefined,
  candidates: ExposedHttpRoute[],
  routingByServiceId: ReadonlyMap<string, ServiceRoutingMetadata>,
): ExposedHttpRoute[] {
  if (candidates.length <= 1) return candidates;

  // 1. If an explicit host, port, or property/Feign service hint exists, match against ServiceRoutingMetadata
  if (hint) {
    const portMatch = hint.match(/:(\d{2,5})(?:$|\/)/)?.[1];
    const byHint = candidates.filter((cand) => {
      const meta = routingByServiceId.get(cand.serviceNodeId);
      if (!meta) return false;
      if (portMatch && meta.ports.includes(portMatch)) return true;
      return meta.aliases.some(
        (alias) =>
          hint === alias ||
          hint.startsWith(`${alias}:`) ||
          hint.includes(alias),
      );
    });
    if (byHint.length > 0) return deduplicateByFile(byHint);
  }

  // 2. When no external service hint is specified (e.g. relative `/api/orders` from a `web` module),
  //    prefer sibling modules inside the SAME microservice (`orders-service/web` -> `orders-service/rest`)!
  const sameServiceSibling = candidates.filter(
    (c) => c.serviceNodeId === call.serviceNodeId && c.groupNodeId !== call.groupNodeId,
  );
  if (sameServiceSibling.length > 0) {
    return deduplicateByFile(sameServiceSibling);
  }

  // 3. Otherwise prefer cross-service targets over self-module targets
  const crossService = candidates.filter((c) => c.serviceNodeId !== call.serviceNodeId);
  if (crossService.length > 0) {
    return deduplicateByFile(crossService);
  }

  return deduplicateByFile(candidates);
}

function deduplicateByFile(routes: ExposedHttpRoute[]): ExposedHttpRoute[] {
  const seen = new Set<string>();
  const out: ExposedHttpRoute[] = [];
  for (const r of routes) {
    if (!seen.has(r.fileNodeId)) {
      seen.add(r.fileNodeId);
      out.push(r);
    }
  }
  return out;
}
