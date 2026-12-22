import path from 'node:path';
import { parse as parseJsonc } from 'jsonc-parser';
import { parse as parseYaml } from 'yaml';
import { GraphEdgeSchema, GraphNodeSchema, type GraphEdge, type GraphNode } from '@sysgraph/schema';
import {
  toPosixPath,
  type ProxyRouteRule,
  type ServiceRoutingMetadata,
  type VirtualFile,
} from '../types.js';
import { discoverCMakeTopology, type DiscoveredCMakeTopology } from './cmake.js';

export interface WorkspacePackageInfo {
  pkgName: string;
  dirRelPath: string;
  groupNodeId: string;
  parentServiceId: string;
  entryFileRelPath?: string;
}

export interface BuildModuleDescriptor {
  dirRelPath: string; // "" for repo root, else POSIX dir path
  groupNodeId: string;
  parentServiceId: string;
  label: string;
  subkind: string;
  mavenCoords?: string; // `${groupId}:${artifactId}`
}

export interface RepoTopology {
  defaultServiceId: string;
  hasDefaultServicePlaceholder: boolean;
  /** Map from service dirRelPath (sorted longest-prefix first during lookup) -> Tier 1 service nodeId */
  appServicesByDir: Map<string, string>;
  /** Map from npm package name -> Tier 2 workspace package info */
  workspacePackages: Map<string, WorkspacePackageInfo>;
  /** Map from build module dirRelPath -> Tier 2 build module / workspace package info */
  moduleByDir: Map<string, BuildModuleDescriptor>;
  /** Resolved key-value configuration properties per service/module dir (from application.yml/.properties) */
  configPropsByServiceId: Map<string, Map<string, string>>;
  serviceRoutingMetadata: ServiceRoutingMetadata[];
  proxyRouteRules: ProxyRouteRule[];
  /** Parsed CMake targets, transitive include directories, and custom-command static resources */
  cmake?: DiscoveredCMakeTopology;
}

export interface ParsedMavenPom {
  relPath: string;
  dirRelPath: string;
  groupId: string;
  artifactId: string;
  packaging: string;
  name?: string;
  description?: string;
  modules: string[]; // resolved repo-relative POSIX dir paths
  dependencies: Array<{ groupId: string; artifactId: string; scope?: string }>;
  properties: Map<string, string>;
}

/**
 * Lightweight, zero-dependency structural XML parser for Maven `pom.xml` files.
 * Strips XML comments and extracts coordinates, `<parent>`, `<modules>`, `<properties>`, and `<dependencies>`.
 */
export function parseMavenPomXml(xmlRaw: string, pomRelPath: string): ParsedMavenPom | null {
  const cleaned = xmlRaw.replace(/<!--[\s\S]*?-->/g, '');
  if (!/<project[\s>]/i.test(cleaned)) return null;

  const dirRelPath = normalizeDirRelPath(path.posix.dirname(pomRelPath));

  // Extract <parent> block first for groupId inheritance, then strip nested blocks to read top-level tags accurately
  const parentBlock = extractFirstTagBlock(cleaned, 'parent') ?? '';
  const parentGroupId = extractSimpleTagText(parentBlock, 'groupId') ?? '';

  const propertiesBlock = extractFirstTagBlock(cleaned, 'properties') ?? '';
  const properties = new Map<string, string>();
  const propRe = /<([a-zA-Z0-9_.-]+)>([^<]*)<\/\1>/g;
  let pm: RegExpExecArray | null;
  while ((pm = propRe.exec(propertiesBlock)) !== null) {
    if (pm[1] && pm[2] !== undefined) {
      properties.set(pm[1].trim(), pm[2].trim());
    }
  }

  // Strip nested blocks that also contain <groupId>/<artifactId>/<name>/<packaging>
  const topLevelOnly = cleaned
    .replace(/<parent[\s>][\s\S]*?<\/parent>/gi, '')
    .replace(/<dependencyManagement[\s>][\s\S]*?<\/dependencyManagement>/gi, '')
    .replace(/<dependencies[\s>][\s\S]*?<\/dependencies>/gi, '')
    .replace(/<build[\s>][\s\S]*?<\/build>/gi, '')
    .replace(/<profiles[\s>][\s\S]*?<\/profiles>/gi, '')
    .replace(/<reporting[\s>][\s\S]*?<\/reporting>/gi, '');

  const artifactId = extractSimpleTagText(topLevelOnly, 'artifactId');
  if (!artifactId) return null;

  const rawGroupId = extractSimpleTagText(topLevelOnly, 'groupId') || parentGroupId || 'default';
  const groupId = interpolatePomProps(rawGroupId, properties, parentGroupId, artifactId);
  const packaging = (extractSimpleTagText(topLevelOnly, 'packaging') || 'jar').toLowerCase();
  const name = extractSimpleTagText(topLevelOnly, 'name');
  const description = extractSimpleTagText(topLevelOnly, 'description');

  // Extract <modules><module>...</module></modules> (outside profiles, or including default modules)
  const modules: string[] = [];
  const modulesBlocks = extractAllTagBlocks(
    cleaned.replace(/<build[\s>][\s\S]*?<\/build>/gi, ''),
    'modules',
  );
  for (const mb of modulesBlocks) {
    const modRe = /<module>([^<]+)<\/module>/gi;
    let mm: RegExpExecArray | null;
    while ((mm = modRe.exec(mb)) !== null) {
      const rawMod = mm[1]?.trim();
      if (!rawMod) continue;
      const joined = normalizeDirRelPath(
        dirRelPath ? path.posix.join(dirRelPath, rawMod) : rawMod,
      );
      if (!modules.includes(joined)) {
        modules.push(joined);
      }
    }
  }

  // Extract direct <dependencies> (excluding <dependencyManagement> and test-scoped dependencies)
  const withoutDepMgmt = cleaned.replace(
    /<dependencyManagement[\s>][\s\S]*?<\/dependencyManagement>/gi,
    '',
  );
  const dependencies: Array<{ groupId: string; artifactId: string; scope?: string }> = [];
  for (const depBlock of extractAllTagBlocks(withoutDepMgmt, 'dependency')) {
    const dGroupRaw = extractSimpleTagText(depBlock, 'groupId') ?? '';
    const dArtRaw = extractSimpleTagText(depBlock, 'artifactId') ?? '';
    const scope = extractSimpleTagText(depBlock, 'scope')?.toLowerCase();
    if (!dArtRaw || scope === 'test') continue;
    const dGroup = interpolatePomProps(dGroupRaw, properties, groupId, artifactId);
    const dArt = interpolatePomProps(dArtRaw, properties, groupId, artifactId);
    dependencies.push({ groupId: dGroup, artifactId: dArt, scope });
  }

  return {
    relPath: pomRelPath,
    dirRelPath,
    groupId,
    artifactId,
    packaging,
    name: name ? interpolatePomProps(name, properties, groupId, artifactId) : undefined,
    description,
    modules,
    dependencies,
    properties,
  };
}

/**
 * Discovers unified Tier 1 Service & Tier 2 Module topology across:
 * - Maven single-POM, multi-module (e.g. root + web + rest), and multi-microservice compositions
 * - Gradle multi-project builds (`settings.gradle` / `settings.gradle.kts`)
 * - npm / pnpm / Angular workspaces (`package.json`, `angular.json`)
 * - Python / polyglot `services/*` and manifest-free plain code directories
 */
export async function discoverRepoTopology(params: {
  repoId: string;
  repoName: string;
  repoFiles: VirtualFile[];
  fileLookup: Map<string, VirtualFile>;
  nodes: Map<string, GraphNode>;
  edges: Map<string, GraphEdge>;
}): Promise<RepoTopology> {
  const { repoId, repoName, repoFiles, fileLookup, nodes, edges } = params;

  const appServicesByDir = new Map<string, string>();
  const workspacePackages = new Map<string, WorkspacePackageInfo>();
  const moduleByDir = new Map<string, BuildModuleDescriptor>();

  // -------------------------------------------------------------------------
  // 1. Parse Maven `pom.xml` files & Gradle `settings.gradle(.kts)` if present
  // -------------------------------------------------------------------------
  const pomFiles = repoFiles.filter((f) => /(?:^|\/)pom\.xml$/.test(f.relPath));
  const pomsByDir = new Map<string, ParsedMavenPom>();
  for (const pf of pomFiles) {
    try {
      const parsed = parseMavenPomXml(await pf.readText(), pf.relPath);
      if (parsed) {
        pomsByDir.set(parsed.dirRelPath, parsed);
      }
    } catch {
      // Ignore malformed XML
    }
  }

  // Also check Angular workspace manifests (`angular.json`) for co-located or standalone web modules
  const angularProjectDirs = new Map<string, { projectName: string; manifestFile: VirtualFile }>();
  for (const af of repoFiles.filter((f) => /(?:^|\/)angular\.json$/.test(f.relPath))) {
    try {
      const cfg = parseJsonc(await af.readText(), [], { allowTrailingComma: true }) as {
        projects?: Record<string, { root?: string; projectType?: string }>;
      };
      const baseDir = normalizeDirRelPath(path.posix.dirname(af.relPath));
      if (cfg?.projects && typeof cfg.projects === 'object') {
        const entries = Object.entries(cfg.projects);
        for (const [projName, projCfg] of entries) {
          const projRoot = normalizeDirRelPath(
            path.posix.join(baseDir, projCfg?.root ?? ''),
          );
          // Only register sub-project dirs or mark the angular.json directory itself
          angularProjectDirs.set(projRoot, { projectName: projName, manifestFile: af });
        }
      } else {
        angularProjectDirs.set(baseDir, {
          projectName: path.posix.basename(baseDir) || repoName,
          manifestFile: af,
        });
      }
    } catch {
      // Ignore invalid angular.json
    }
  }

  // Parse all non-node_modules package.json files for co-located frontend/Angular info & monorepo packages
  const pkgJsonByDir = new Map<
    string,
    {
      file: VirtualFile;
      name?: string;
      description?: string;
      isAngular: boolean;
    }
  >();
  for (const pf of repoFiles.filter((f) => /(?:^|\/)package\.json$/.test(f.relPath))) {
    try {
      const raw = JSON.parse(await pf.readText()) as {
        name?: string;
        description?: string;
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const dir = normalizeDirRelPath(path.posix.dirname(pf.relPath));
      const isAngular =
        Boolean(raw.dependencies?.['@angular/core']) ||
        Boolean(raw.devDependencies?.['@angular/cli']) ||
        angularProjectDirs.has(dir);
      pkgJsonByDir.set(dir, {
        file: pf,
        name: raw.name,
        description: raw.description,
        isAngular,
      });
    } catch {
      // Ignore malformed package.json
    }
  }

  // Build Maven parent -> child module tree if POMs exist
  const mavenNodeIdByCoords = new Map<string, string>();
  let createdExplicitRootCoverage = false;

  if (pomsByDir.size > 0) {
    const childToParentPomDir = new Map<string, string>();
    for (const pom of pomsByDir.values()) {
      for (const modDir of pom.modules) {
        if (pomsByDir.has(modDir)) {
          childToParentPomDir.set(modDir, pom.dirRelPath);
        }
      }
    }
    // Fallback directory nesting link if parent POM used profile-gated `<modules>`
    const sortedPomDirs = Array.from(pomsByDir.keys()).sort((a, b) => a.length - b.length);
    for (const dir of sortedPomDirs) {
      if (childToParentPomDir.has(dir)) continue;
      let bestAncestor: string | null = null;
      for (const cand of sortedPomDirs) {
        if (cand === dir) continue;
        if (cand === '' || dir.startsWith(`${cand}/`)) {
          if (bestAncestor === null || cand.length > bestAncestor.length) {
            bestAncestor = cand;
          }
        }
      }
      if (bestAncestor !== null && (pomsByDir.get(bestAncestor)!.packaging === 'pom' || pomsByDir.get(bestAncestor)!.modules.length > 0)) {
        childToParentPomDir.set(dir, bestAncestor);
      }
    }

    const childrenByPomDir = new Map<string, string[]>();
    for (const [childDir, parentDir] of childToParentPomDir.entries()) {
      const list = childrenByPomDir.get(parentDir) ?? [];
      list.push(childDir);
      childrenByPomDir.set(parentDir, list);
    }

    const topPomDirs = sortedPomDirs.filter((d) => !childToParentPomDir.has(d));

    const registerMavenService = (pom: ParsedMavenPom): string => {
      const slug = pom.dirRelPath
        ? pom.dirRelPath.replace(/\//g, ':')
        : pom.artifactId;
      const svcId =
        pom.dirRelPath === '' && topPomDirs.length === 1
          ? `service:repo:${repoId}`
          : `service:app:${repoId}:${slug}`;
      const pkgInfo = pkgJsonByDir.get(pom.dirRelPath);
      const label =
        pom.dirRelPath === ''
          ? pom.artifactId || repoName
          : pom.artifactId || path.posix.basename(pom.dirRelPath);

      appServicesByDir.set(pom.dirRelPath, svcId);
      if (pom.dirRelPath === '') createdExplicitRootCoverage = true;

      nodes.set(
        svcId,
        GraphNodeSchema.parse({
          id: svcId,
          kind: 'service',
          subkind: pkgInfo?.isAngular ? 'web-application' : 'microservice',
          tier: 1,
          repoId,
          label,
          summary:
            pom.description ||
            pom.name ||
            `Service (${pom.groupId}:${pom.artifactId})`,
          sourceLocation: {
            filePath: pom.relPath,
            absPath: fileLookup.get(pom.relPath)?.absPath,
            repoId,
          },
          tags: [
            'maven',
            ...(pkgInfo?.isAngular ? ['angular'] : []),
          ],
          metadata: {
            dirRelPath: pom.dirRelPath,
            groupId: pom.groupId,
            artifactId: pom.artifactId,
            packaging: pom.packaging,
          },
        }),
      );
      mavenNodeIdByCoords.set(`${pom.groupId}:${pom.artifactId}`, svcId);
      return svcId;
    };

    const registerMavenSubmodule = (pom: ParsedMavenPom, parentServiceId: string): string => {
      const folderName = path.posix.basename(pom.dirRelPath) || pom.artifactId;
      const slug = pom.dirRelPath.replace(/\//g, ':') || pom.artifactId;
      const groupNodeId = `group:mod:${parentServiceId}:${slug}`;
      const coPkg = findColocatedFrontendPkg(pom.dirRelPath, pkgJsonByDir, angularProjectDirs);
      const subkind = coPkg?.isAngular
        ? 'angular-module'
        : coPkg
          ? 'web-module'
          : 'maven-module';

      nodes.set(
        groupNodeId,
        GraphNodeSchema.parse({
          id: groupNodeId,
          kind: 'group',
          subkind,
          tier: 2,
          parentId: parentServiceId,
          repoId,
          label: folderName,
          summary:
            pom.description ||
            pom.name ||
            `${coPkg?.isAngular ? 'Angular / ' : ''}Maven module (${pom.groupId}:${pom.artifactId})`,
          sourceLocation: {
            filePath: pom.relPath,
            absPath: fileLookup.get(pom.relPath)?.absPath,
            repoId,
          },
          tags: [
            'maven-module',
            ...(coPkg?.isAngular ? ['angular'] : []),
          ],
          metadata: {
            dirRelPath: pom.dirRelPath,
            groupId: pom.groupId,
            artifactId: pom.artifactId,
            packaging: pom.packaging,
          },
        }),
      );
      addTopologyEdge(edges, { from: parentServiceId, to: groupNodeId, kind: 'contains' });

      const desc: BuildModuleDescriptor = {
        dirRelPath: pom.dirRelPath,
        groupNodeId,
        parentServiceId,
        label: folderName,
        subkind,
        mavenCoords: `${pom.groupId}:${pom.artifactId}`,
      };
      moduleByDir.set(pom.dirRelPath, desc);
      mavenNodeIdByCoords.set(`${pom.groupId}:${pom.artifactId}`, groupNodeId);

      if (coPkg?.pkgName) {
        workspacePackages.set(coPkg.pkgName, {
          pkgName: coPkg.pkgName,
          dirRelPath: coPkg.dirRelPath,
          groupNodeId,
          parentServiceId,
          entryFileRelPath: findPackageEntryFile(coPkg.dirRelPath, fileLookup),
        });
      }
      return groupNodeId;
    };

    for (const topDir of topPomDirs) {
      const topPom = pomsByDir.get(topDir)!;
      const directKids = childrenByPomDir.get(topDir) ?? [];

      // Check if this is a 3-level umbrella reactor (root POM -> sub-aggregator microservice POMs -> leaf POMs)
      const subAggregators = directKids.filter(
        (kd) => (childrenByPomDir.get(kd)?.length ?? 0) > 0,
      );

      if (subAggregators.length > 0) {
        // Each sub-aggregator POM is a Tier 1 microservice; its child POMs are Tier 2 modules
        for (const kd of directKids) {
          const childPom = pomsByDir.get(kd)!;
          const grandKids = childrenByPomDir.get(kd) ?? [];
          if (grandKids.length > 0) {
            const svcId = registerMavenService(childPom);
            const visitLeaves = (pDir: string) => {
              for (const gDir of childrenByPomDir.get(pDir) ?? []) {
                const subKids = childrenByPomDir.get(gDir) ?? [];
                if (subKids.length > 0) {
                  visitLeaves(gDir);
                } else {
                  registerMavenSubmodule(pomsByDir.get(gDir)!, svcId);
                }
              }
            };
            visitLeaves(kd);
          } else {
            // Direct leaf module under umbrella reactor (e.g. standalone service or shared library)
            registerMavenService(childPom);
          }
        }
      } else if (directKids.length > 0) {
        // 2-level Maven project (e.g. microservice root POM + web & rest child POMs!)
        const svcId = registerMavenService(topPom);
        for (const kd of directKids) {
          registerMavenSubmodule(pomsByDir.get(kd)!, svcId);
        }
      } else {
        // Single-POM microservice
        registerMavenService(topPom);
      }
    }

    // Wire deterministic Maven `<dependency>` edges between internal workspace artifacts
    for (const pom of pomsByDir.values()) {
      const fromNodeId = mavenNodeIdByCoords.get(`${pom.groupId}:${pom.artifactId}`);
      if (!fromNodeId) continue;
      for (const dep of pom.dependencies) {
        const toNodeId = mavenNodeIdByCoords.get(`${dep.groupId}:${dep.artifactId}`);
        if (!toNodeId || toNodeId === fromNodeId) continue;
        // Skip parent -> own child containment or child -> own aggregator parent POM
        const fromNode = nodes.get(fromNodeId);
        const toNode = nodes.get(toNodeId);
        if (fromNode?.parentId === toNodeId || toNode?.parentId === fromNodeId) continue;
        addTopologyEdge(edges, {
          from: fromNodeId,
          to: toNodeId,
          kind: 'imports',
          label: 'maven dep',
        });
      }
    }
  }

  // -------------------------------------------------------------------------
  // 2. Gradle `settings.gradle` / `settings.gradle.kts` multi-project support
  // -------------------------------------------------------------------------
  if (pomsByDir.size === 0) {
    for (const sf of repoFiles.filter((f) => /(?:^|\/)settings\.gradle(?:\.kts)?$/.test(f.relPath))) {
      try {
        const raw = await sf.readText();
        const baseDir = normalizeDirRelPath(path.posix.dirname(sf.relPath));
        const rootNameMatch = raw.match(/rootProject\.name\s*=\s*['"]([^'"]+)['"]/);
        const svcLabel = rootNameMatch?.[1] || path.posix.basename(baseDir) || repoName;
        const svcId =
          baseDir === ''
            ? `service:repo:${repoId}`
            : `service:app:${repoId}:${baseDir.replace(/\//g, ':')}`;
        if (baseDir === '') createdExplicitRootCoverage = true;

        appServicesByDir.set(baseDir, svcId);
        nodes.set(
          svcId,
          GraphNodeSchema.parse({
            id: svcId,
            kind: 'service',
            subkind: 'microservice',
            tier: 1,
            repoId,
            label: svcLabel,
            summary: `Gradle project (${svcLabel})`,
            sourceLocation: { filePath: sf.relPath, absPath: sf.absPath, repoId },
            tags: ['gradle'],
            metadata: { dirRelPath: baseDir },
          }),
        );

        const includeMatches = raw.matchAll(/include\s*\(?([^\n\r)]+)\)?/g);
        for (const im of includeMatches) {
          const quoted = im[1]?.matchAll(/['"]([^'"]+)['"]/g) ?? [];
          for (const q of quoted) {
            const modPath = q[1]!.replace(/^:+/, '').replace(/:/g, '/').trim();
            if (!modPath) continue;
            const modDir = normalizeDirRelPath(baseDir ? `${baseDir}/${modPath}` : modPath);
            const modLabel = path.posix.basename(modDir);
            const groupNodeId = `group:mod:${svcId}:${modDir.replace(/\//g, ':')}`;
            const buildFile =
              fileLookup.get(`${modDir}/build.gradle.kts`) ??
              fileLookup.get(`${modDir}/build.gradle`);
            nodes.set(
              groupNodeId,
              GraphNodeSchema.parse({
                id: groupNodeId,
                kind: 'group',
                subkind: 'gradle-module',
                tier: 2,
                parentId: svcId,
                repoId,
                label: modLabel,
                summary: `Gradle subproject (${modDir})`,
                sourceLocation: buildFile
                  ? { filePath: buildFile.relPath, absPath: buildFile.absPath, repoId }
                  : { filePath: modDir, repoId },
                tags: ['gradle-module'],
                metadata: { dirRelPath: modDir },
              }),
            );
            addTopologyEdge(edges, { from: svcId, to: groupNodeId, kind: 'contains' });
            moduleByDir.set(modDir, {
              dirRelPath: modDir,
              groupNodeId,
              parentServiceId: svcId,
              label: modLabel,
              subkind: 'gradle-module',
            });
          }
        }
      } catch {
        // Ignore unreadable settings.gradle
      }
    }
  }

  // -------------------------------------------------------------------------
  // 3. npm / pnpm monorepo (`apps/*`, `services/*`, `packages/*`, `tooling/*`)
  //    & standalone sibling Angular / Node / Python service folders
  // -------------------------------------------------------------------------
  const subPackageJsons = repoFiles.filter((f) =>
    /^(?:apps|packages|services|tooling)\/[^/]+\/package\.json$/.test(f.relPath),
  );

  const serviceDirNames = new Set<string>();
  for (const f of repoFiles) {
    const m = f.relPath.match(/^services\/([^/]+)\//);
    if (m?.[1]) serviceDirNames.add(`services/${m[1]}`);
  }

  // Also detect standalone top-level Angular/Node sibling apps alongside Maven/Java microservices
  // (e.g. `my-platform/portal-ui/angular.json` next to `my-platform/orders-service/pom.xml`)
  for (const [angDir, angInfo] of angularProjectDirs.entries()) {
    if (!angDir) continue;
    const alreadyCovered =
      isUnderAnyDir(angDir, appServicesByDir.keys()) ||
      isUnderAnyDir(angDir, moduleByDir.keys());
    if (!alreadyCovered) {
      const svcId = `service:app:${repoId}:${angDir.replace(/\//g, ':')}`;
      const pkg = pkgJsonByDir.get(angDir);
      appServicesByDir.set(angDir, svcId);
      nodes.set(
        svcId,
        GraphNodeSchema.parse({
          id: svcId,
          kind: 'service',
          subkind: 'angular-app',
          tier: 1,
          repoId,
          label: pkg?.name || angInfo.projectName || path.posix.basename(angDir),
          summary: pkg?.description || `Angular frontend application at ${angDir}`,
          sourceLocation: {
            filePath: angInfo.manifestFile.relPath,
            absPath: angInfo.manifestFile.absPath,
            repoId,
          },
          tags: ['angular', 'frontend'],
          metadata: { dirRelPath: angDir },
        }),
      );
    }
  }

  const defaultServiceId = `service:repo:${repoId}`;

  // -------------------------------------------------------------------------
  // 2b. CMake `CMakeLists.txt` C/C++ project & multi-target support
  // -------------------------------------------------------------------------
  const cmake =
    (await discoverCMakeTopology({
      repoId,
      repoName,
      repoFiles,
      fileLookup,
      defaultServiceId,
      appServicesByDir,
      moduleByDir,
      nodes,
      edges,
    })) ?? undefined;
  if (cmake && nodes.has(defaultServiceId)) {
    createdExplicitRootCoverage = true;
  }

  const isNpmMonorepo = subPackageJsons.length > 0 || serviceDirNames.size > 0;

  // Check if there are any code files NOT covered by already-discovered explicit sub-services
  const hasUncoveredRootCode = repoFiles.some(
    (f) =>
      /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|py|java|c|cc|cpp|cxx|h|hh|hpp|hxx|ipp|inl)$/.test(
        f.relPath,
      ) &&
      !isUnderNonRootService(f.relPath, appServicesByDir) &&
      !cmake?.targetBySourceRelPath.has(f.relPath),
  );

  let hasDefaultServicePlaceholder = false;
  if (!nodes.has(defaultServiceId) && (isNpmMonorepo || appServicesByDir.size === 0 || hasUncoveredRootCode)) {
    const rootManifest =
      fileLookup.get('package.json') ??
      fileLookup.get('CMakeLists.txt') ??
      fileLookup.get('pom.xml') ??
      fileLookup.get('build.gradle') ??
      fileLookup.get('build.gradle.kts') ??
      fileLookup.get('angular.json') ??
      fileLookup.get('pyproject.toml') ??
      repoFiles[0];
    const rootIsAngular = pkgJsonByDir.get('')?.isAngular ?? false;
    hasDefaultServicePlaceholder = true;
    nodes.set(
      defaultServiceId,
      GraphNodeSchema.parse({
        id: defaultServiceId,
        kind: 'service',
        subkind: isNpmMonorepo
          ? 'monorepo-packages'
          : rootIsAngular
            ? 'angular-app'
            : 'application',
        tier: 1,
        repoId,
        label: isNpmMonorepo ? `${repoName} (Shared Packages)` : repoName,
        summary: isNpmMonorepo
          ? `Shared libraries and tooling in ${repoName}`
          : `Application repository (${repoName})`,
        sourceLocation: rootManifest
          ? { filePath: rootManifest.relPath, absPath: rootManifest.absPath, repoId }
          : undefined,
        tags: [
          isNpmMonorepo ? 'monorepo' : 'app',
          ...(rootIsAngular ? ['angular'] : []),
        ],
      }),
    );
  } else if (createdExplicitRootCoverage) {
    hasDefaultServicePlaceholder = true;
  }

  for (const pkgFile of subPackageJsons) {
    const dirRelPath = normalizeDirRelPath(path.posix.dirname(pkgFile.relPath));
    if (appServicesByDir.has(dirRelPath) || moduleByDir.has(dirRelPath)) continue;

    const pkgMeta = pkgJsonByDir.get(dirRelPath);
    const folderName = path.posix.basename(dirRelPath);
    const pkgName = pkgMeta?.name || folderName;
    const isAppOrService = dirRelPath.startsWith('apps/') || dirRelPath.startsWith('services/');

    if (isAppOrService) {
      const svcId = `service:app:${repoId}:${folderName}`;
      appServicesByDir.set(dirRelPath, svcId);
      nodes.set(
        svcId,
        GraphNodeSchema.parse({
          id: svcId,
          kind: 'service',
          subkind: pkgMeta?.isAngular
            ? 'angular-app'
            : dirRelPath.startsWith('apps/')
              ? 'monorepo-app'
              : 'monorepo-service',
          tier: 1,
          repoId,
          label: `${folderName} (${pkgName})`,
          summary: pkgMeta?.description || `Monorepo application at ${dirRelPath}`,
          sourceLocation: { filePath: pkgFile.relPath, absPath: pkgFile.absPath, repoId },
          tags: ['app', folderName, ...(pkgMeta?.isAngular ? ['angular'] : [])],
          metadata: { dirRelPath, packageName: pkgName },
        }),
      );
    } else {
      const groupNodeId = `group:pkg:${repoId}:${folderName}`;
      const entryFileRelPath = findPackageEntryFile(dirRelPath, fileLookup);
      const info: WorkspacePackageInfo = {
        pkgName,
        dirRelPath,
        groupNodeId,
        parentServiceId: defaultServiceId,
        entryFileRelPath,
      };
      workspacePackages.set(pkgName, info);
      moduleByDir.set(dirRelPath, {
        dirRelPath,
        groupNodeId,
        parentServiceId: defaultServiceId,
        label: pkgName,
        subkind: 'workspace-package',
      });

      nodes.set(
        groupNodeId,
        GraphNodeSchema.parse({
          id: groupNodeId,
          kind: 'group',
          subkind: 'workspace-package',
          tier: 2,
          parentId: defaultServiceId,
          repoId,
          label: pkgName,
          summary: pkgMeta?.description || `Workspace package (${dirRelPath})`,
          sourceLocation: { filePath: pkgFile.relPath, absPath: pkgFile.absPath, repoId },
          tags: ['package', folderName],
          metadata: { dirRelPath, packageName: pkgName },
        }),
      );
      addTopologyEdge(edges, { from: defaultServiceId, to: groupNodeId, kind: 'contains' });
    }
  }

  for (const svcDir of serviceDirNames) {
    if (appServicesByDir.has(svcDir) || moduleByDir.has(svcDir)) continue;
    const folderName = path.posix.basename(svcDir);
    const svcId = `service:app:${repoId}:${folderName}`;
    appServicesByDir.set(svcDir, svcId);
    nodes.set(
      svcId,
      GraphNodeSchema.parse({
        id: svcId,
        kind: 'service',
        subkind: 'monorepo-service',
        tier: 1,
        repoId,
        label: folderName,
        summary: `Service directory (${svcDir})`,
        sourceLocation: { filePath: svcDir, repoId },
        tags: ['service', folderName],
        metadata: { dirRelPath: svcDir },
      }),
    );
  }

  // -------------------------------------------------------------------------
  // 4. Parse Spring/Java `application.properties` / `application.yml` &
  //    Angular/Webpack `proxy.conf.json` for port, context-path, and URL resolution
  // -------------------------------------------------------------------------
  const { configPropsByServiceId, serviceRoutingMetadata } = await extractServiceRoutingAndProps({
    repoId,
    repoName,
    repoFiles,
    appServicesByDir,
    defaultServiceId,
    nodes,
  });

  const proxyRouteRules = await extractProxyConfRules({
    repoId,
    repoFiles,
    appServicesByDir,
    defaultServiceId,
  });

  return {
    defaultServiceId,
    hasDefaultServicePlaceholder,
    appServicesByDir,
    workspacePackages,
    moduleByDir,
    configPropsByServiceId,
    serviceRoutingMetadata,
    proxyRouteRules,
    cmake,
  };
}

/**
 * Resolves the parent Tier 1 Service and Tier 2 Group for any source file in a general,
 * language-aware manner (supporting nested build modules, CMake targets, Java package hierarchies, and Angular/TS features).
 */
export function resolveFileServiceAndGroup(params: {
  repoId: string;
  file: VirtualFile;
  javaPackage?: string;
  commonJavaBasePkgByContainer: ReadonlyMap<string, string>;
  fileCountByModuleDir: ReadonlyMap<string, number>;
  topology: RepoTopology;
  nodes: Map<string, GraphNode>;
  edges: Map<string, GraphEdge>;
}): { parentServiceId: string; parentGroupId: string } {
  const {
    repoId,
    file,
    javaPackage,
    commonJavaBasePkgByContainer,
    fileCountByModuleDir,
    topology,
    nodes,
    edges,
  } = params;

  // 0. Check explicit CMake target source membership (disambiguates multiple targets in the same directory)
  const explicitCmakeTgt = topology.cmake?.targetBySourceRelPath.get(file.relPath);
  if (explicitCmakeTgt) {
    return {
      parentServiceId: explicitCmakeTgt.parentServiceId,
      parentGroupId: explicitCmakeTgt.groupNodeId,
    };
  }

  // 1. Check deepest matching Tier 2 build module (`pom.xml` submodule, Gradle subproject, CMake library, workspace package)
  const matchedMod = findDeepestByPrefix(file.relPath, topology.moduleByDir);
  if (matchedMod) {
    // Keep small/medium build modules (<= 14 files, or npm workspace packages) flat inside the Tier 2 module;
    // for larger build modules (> 14 files), create clean nested sub-package / feature groups inside it!
    const totalInMod = fileCountByModuleDir.get(matchedMod.dirRelPath) ?? 0;
    if (matchedMod.subkind === 'workspace-package' || totalInMod <= 14) {
      return {
        parentServiceId: matchedMod.parentServiceId,
        parentGroupId: matchedMod.groupNodeId,
      };
    }

    const relInsideMod = matchedMod.dirRelPath
      ? file.relPath.slice(matchedMod.dirRelPath.length + 1)
      : file.relPath;
    const subKey = deriveLogicalModuleKey(
      relInsideMod,
      javaPackage,
      commonJavaBasePkgByContainer.get(matchedMod.groupNodeId),
    );
    const subGroupId = `group:sub:${matchedMod.groupNodeId}:${subKey}`;
    if (!nodes.has(subGroupId)) {
      nodes.set(
        subGroupId,
        GraphNodeSchema.parse({
          id: subGroupId,
          kind: 'group',
          subkind: 'directory-module',
          tier: 2,
          parentId: matchedMod.groupNodeId,
          repoId,
          label: subKey,
          summary: `Submodule (${subKey})`,
          sourceLocation: { filePath: path.posix.dirname(file.relPath), repoId },
          tags: ['module'],
        }),
      );
      addTopologyEdge(edges, { from: matchedMod.groupNodeId, to: subGroupId, kind: 'contains' });
    }
    return {
      parentServiceId: matchedMod.parentServiceId,
      parentGroupId: subGroupId,
    };
  }

  // 2. Check deepest matching Tier 1 Service directory
  let parentServiceId = topology.defaultServiceId;
  let relInsideService = file.relPath;
  let bestSvcDirLen = -1;
  for (const [svcDir, svcId] of topology.appServicesByDir.entries()) {
    if (svcDir === '') {
      if (bestSvcDirLen < 0) {
        parentServiceId = svcId;
        relInsideService = file.relPath;
        bestSvcDirLen = 0;
      }
    } else if (file.relPath.startsWith(`${svcDir}/`) && svcDir.length > bestSvcDirLen) {
      parentServiceId = svcId;
      relInsideService = file.relPath.slice(svcDir.length + 1);
      bestSvcDirLen = svcDir.length;
    }
  }

  // Ensure fallback parent service exists if needed
  if (!nodes.has(parentServiceId)) {
    nodes.set(
      parentServiceId,
      GraphNodeSchema.parse({
        id: parentServiceId,
        kind: 'service',
        subkind: 'application',
        tier: 1,
        repoId,
        label: repoId,
        summary: `Application repository (${repoId})`,
        tags: ['app'],
      }),
    );
  }

  const moduleKey = deriveLogicalModuleKey(
    relInsideService,
    javaPackage,
    commonJavaBasePkgByContainer.get(parentServiceId),
  );

  const groupNodeId = `group:mod:${parentServiceId}:${moduleKey}`;
  if (!nodes.has(groupNodeId)) {
    nodes.set(
      groupNodeId,
      GraphNodeSchema.parse({
        id: groupNodeId,
        kind: 'group',
        subkind: 'directory-module',
        tier: 2,
        parentId: parentServiceId,
        repoId,
        label: moduleKey,
        summary: `Module (${moduleKey})`,
        sourceLocation: {
          filePath: path.posix.dirname(file.relPath),
          repoId,
        },
        tags: ['module'],
      }),
    );
    addTopologyEdge(edges, { from: parentServiceId, to: groupNodeId, kind: 'contains' });
  }

  return { parentServiceId, parentGroupId: groupNodeId };
}

/**
 * Computes the common base Java package per enclosing container (e.g. `com.acme.orders`)
 * so sub-packages label cleanly as `controller`, `service`, `repository` instead of `src/main`.
 */
export function computeCommonJavaBasePackages(
  entries: ReadonlyArray<{ containerId: string; javaPackage?: string }>,
): Map<string, string> {
  const byContainer = new Map<string, string[][]>();
  for (const e of entries) {
    if (!e.javaPackage) continue;
    const segs = e.javaPackage.split('.').filter(Boolean);
    if (segs.length === 0) continue;
    const arr = byContainer.get(e.containerId) ?? [];
    arr.push(segs);
    byContainer.set(e.containerId, arr);
  }

  const out = new Map<string, string>();
  for (const [cid, lists] of byContainer.entries()) {
    if (lists.length === 0) continue;
    let prefix = [...lists[0]!];
    for (let i = 1; i < lists.length; i++) {
      const cur = lists[i]!;
      let j = 0;
      while (j < prefix.length && j < cur.length && prefix[j] === cur[j]) j++;
      prefix = prefix.slice(0, j);
    }
    // If all files live in the exact same single leaf package (e.g. `com.acme.orders`), keep the last segment for label clarity
    if (lists.every((l) => l.length === prefix.length) && prefix.length > 1) {
      prefix = prefix.slice(0, -1);
    }
    if (prefix.length > 0) {
      out.set(cid, prefix.join('.'));
    }
  }
  return out;
}

// ============================================================================
// Internal Helpers
// ============================================================================

function deriveLogicalModuleKey(
  relPath: string,
  javaPackage?: string,
  commonBasePkg?: string,
): string {
  // 1. Java package-based grouping (works for `src/main/java/...`, `src/...`, or flat `.java` folders!)
  if (relPath.endsWith('.java')) {
    if (javaPackage) {
      let rem = javaPackage;
      if (commonBasePkg && rem === commonBasePkg) {
        const last = commonBasePkg.split('.').pop();
        return last || 'root';
      }
      if (commonBasePkg && rem.startsWith(`${commonBasePkg}.`)) {
        rem = rem.slice(commonBasePkg.length + 1);
      }
      const segs = rem.split('.').filter(Boolean);
      if (segs.length >= 2 && (segs[0] === 'com' || segs[0] === 'org' || segs[0] === 'io' || segs[0] === 'net')) {
        return segs.slice(Math.min(2, segs.length - 1)).slice(0, 2).join('.');
      }
      return segs[0] || 'root';
    }
    // Default package `.java` files: strip standard `src/main/java/` prefix if present
    const stripped = relPath.replace(/^src\/(?:main\/)?java\//, '');
    const parts = stripped.split('/');
    return parts.length <= 1 ? 'root' : parts[0]!;
  }

  // 2. Angular / deep `src/app/<feature>/...` grouping so features don't all collapse into one `src/app` blob
  const parts = relPath.split('/');
  if (parts.length <= 1) {
    return 'root';
  }
  if (parts[0] === 'src' && parts[1] === 'app') {
    if (parts.length >= 4) {
      return `app/${parts[2]}`;
    }
    return 'src/app';
  }
  if ((parts[0] === 'src' || parts[0] === 'app') && parts.length >= 3) {
    return `${parts[0]}/${parts[1]}`;
  }
  if (parts.length >= 3 && (parts[0] === 'agent' || parts[0] === 'server')) {
    return `${parts[0]}/${parts[1]}`;
  }
  return parts[0]!;
}

async function extractServiceRoutingAndProps(params: {
  repoId: string;
  repoName: string;
  repoFiles: VirtualFile[];
  appServicesByDir: Map<string, string>;
  defaultServiceId: string;
  nodes: Map<string, GraphNode>;
}): Promise<{
  configPropsByServiceId: Map<string, Map<string, string>>;
  serviceRoutingMetadata: ServiceRoutingMetadata[];
}> {
  const { repoId, repoFiles, appServicesByDir, defaultServiceId, nodes } = params;
  const configPropsByServiceId = new Map<string, Map<string, string>>();

  const appConfigFiles = repoFiles.filter((f) =>
    /(?:^|\/)(?:application|bootstrap)(?:-[a-zA-Z0-9_-]+)?\.(?:properties|ya?ml)$/.test(f.relPath),
  );

  for (const cf of appConfigFiles) {
    const svcId = resolveOwningServiceId(cf.relPath, appServicesByDir, defaultServiceId);
    let propMap = configPropsByServiceId.get(svcId);
    if (!propMap) {
      propMap = new Map<string, string>();
      configPropsByServiceId.set(svcId, propMap);
    }

    try {
      const raw = await cf.readText();
      // Base `application.yml`/`.properties` takes precedence over profile overrides unless unset
      const isProfileSpecific = /(?:application|bootstrap)-/.test(path.posix.basename(cf.relPath));
      const flat = cf.relPath.endsWith('.properties')
        ? parseJavaPropertiesText(raw)
        : flattenYamlConfig(parseYaml(raw));
      for (const [k, v] of flat.entries()) {
        if (!isProfileSpecific || !propMap.has(k)) {
          propMap.set(k, v);
        }
      }
    } catch {
      // Ignore malformed config file
    }
  }

  const serviceRoutingMetadata: ServiceRoutingMetadata[] = [];
  for (const n of nodes.values()) {
    if (n.kind !== 'service' || n.repoId !== repoId) continue;
    const props = configPropsByServiceId.get(n.id);
    const aliases = new Set<string>();

    const addAlias = (raw?: string) => {
      if (!raw) return;
      const clean = raw.trim().toLowerCase();
      if (!clean) return;
      aliases.add(clean);
      // Also add base name stripped of `-service` / `-rest` / `-api` / `-backend` suffix for fuzzy host/property matching
      const stripped = clean.replace(/-(?:service|svc|rest|api|backend|server|app)$/, '');
      if (stripped.length >= 3) aliases.add(stripped);
    };

    addAlias(n.label);
    addAlias(n.metadata.artifactId as string | undefined);
    const dirRel = n.metadata.dirRelPath as string | undefined;
    if (dirRel) addAlias(path.posix.basename(dirRel));
    addAlias(props?.get('spring.application.name'));
    addAlias(props?.get('micronaut.application.name'));
    addAlias(props?.get('quarkus.application.name'));

    const ports: string[] = [];
    const rawPort =
      props?.get('server.port') ??
      props?.get('quarkus.http.port') ??
      props?.get('micronaut.server.port');
    if (rawPort) {
      const portNum = resolvePropertyPlaceholderValue(rawPort, props);
      if (/^\d{2,5}$/.test(portNum)) ports.push(portNum);
    }

    const rawCtx =
      props?.get('server.servlet.context-path') ??
      props?.get('spring.mvc.servlet.path') ??
      props?.get('spring.webflux.base-path') ??
      props?.get('quarkus.http.root-path');
    const contextPath = rawCtx ? resolvePropertyPlaceholderValue(rawCtx, props) : undefined;

    serviceRoutingMetadata.push({
      serviceNodeId: n.id,
      repoId,
      aliases: Array.from(aliases),
      ports,
      contextPath: contextPath && contextPath !== '/' ? contextPath : undefined,
    });
  }

  return { configPropsByServiceId, serviceRoutingMetadata };
}

async function extractProxyConfRules(params: {
  repoId: string;
  repoFiles: VirtualFile[];
  appServicesByDir: Map<string, string>;
  defaultServiceId: string;
}): Promise<ProxyRouteRule[]> {
  const { repoId, repoFiles, appServicesByDir, defaultServiceId } = params;
  const rules: ProxyRouteRule[] = [];

  for (const pf of repoFiles.filter((f) => /(?:^|\/)proxy\.conf\.json$/.test(f.relPath))) {
    try {
      const parsed = parseJsonc(await pf.readText(), [], { allowTrailingComma: true }) as Record<
        string,
        { target?: string; pathRewrite?: Record<string, string> }
      >;
      if (!parsed || typeof parsed !== 'object') continue;
      const ownerServiceNodeId = resolveOwningServiceId(
        pf.relPath,
        appServicesByDir,
        defaultServiceId,
      );

      for (const [rawPrefix, entry] of Object.entries(parsed)) {
        if (!entry?.target || typeof entry.target !== 'string') continue;
        const cleanPrefix = rawPrefix.replace(/\/\*+$/, '') || '/';
        let targetHostPort = entry.target;
        try {
          const u = new URL(entry.target);
          targetHostPort = u.host;
        } catch {
          // Keep raw target string
        }

        let stripPrefix: string | undefined;
        if (entry.pathRewrite) {
          for (const [pat, repl] of Object.entries(entry.pathRewrite)) {
            if (repl === '' || repl === '/') {
              stripPrefix = pat.replace(/^\^/, '').replace(/\/+$/, '');
            }
          }
        }

        rules.push({
          repoId,
          ownerServiceNodeId,
          pathPrefix: cleanPrefix,
          targetHostPort: targetHostPort.toLowerCase(),
          stripPrefix,
        });
      }
    } catch {
      // Ignore malformed proxy.conf.json
    }
  }

  return rules;
}

export function parseJavaPropertiesText(raw: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('!')) continue;
    const sepMatch = line.match(/^([a-zA-Z0-9_.-]+)\s*[=:]\s*(.*)$/);
    if (!sepMatch?.[1]) continue;
    map.set(sepMatch[1].trim(), (sepMatch[2] ?? '').trim());
  }
  return map;
}

export function flattenYamlConfig(obj: unknown, prefix = '', out = new Map<string, string>()): Map<string, string> {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const nextKey = prefix ? `${prefix}.${k}` : k;
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      flattenYamlConfig(v, nextKey, out);
    } else if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      out.set(nextKey, String(v));
    }
  }
  return out;
}

export function resolvePropertyPlaceholderValue(
  raw: string,
  props?: ReadonlyMap<string, string>,
): string {
  return raw.replace(/\$\{([^}:]+)(?::([^}]*))?\}/g, (_m, key: string, def?: string) => {
    const k = key.trim();
    const hit = props?.get(k);
    if (hit !== undefined && !hit.includes(`\${${k}`)) return hit;
    return def !== undefined ? def.trim() : '';
  });
}

export function resolveOwningServiceId(
  relPath: string,
  appServicesByDir: ReadonlyMap<string, string>,
  defaultServiceId: string,
): string {
  let bestId = defaultServiceId;
  let bestLen = -1;
  for (const [dir, svcId] of appServicesByDir.entries()) {
    if (dir === '') {
      if (bestLen < 0) {
        bestId = svcId;
        bestLen = 0;
      }
    } else if ((relPath === dir || relPath.startsWith(`${dir}/`)) && dir.length > bestLen) {
      bestId = svcId;
      bestLen = dir.length;
    }
  }
  return bestId;
}

function findDeepestByPrefix<T extends { dirRelPath: string }>(
  fileRelPath: string,
  byDir: ReadonlyMap<string, T>,
): T | null {
  let best: T | null = null;
  let bestLen = -1;
  for (const [dir, val] of byDir.entries()) {
    if (!dir) continue;
    if ((fileRelPath === dir || fileRelPath.startsWith(`${dir}/`)) && dir.length > bestLen) {
      best = val;
      bestLen = dir.length;
    }
  }
  return best;
}

function findColocatedFrontendPkg(
  modDir: string,
  pkgJsonByDir: ReadonlyMap<
    string,
    { file: VirtualFile; name?: string; description?: string; isAngular: boolean }
  >,
  angularProjectDirs: ReadonlyMap<string, { projectName: string; manifestFile: VirtualFile }>,
): { dirRelPath: string; pkgName?: string; isAngular: boolean } | null {
  for (const [dir, info] of pkgJsonByDir.entries()) {
    if (dir === modDir || (modDir && dir.startsWith(`${modDir}/`))) {
      return {
        dirRelPath: dir,
        pkgName: info.name,
        isAngular: info.isAngular || angularProjectDirs.has(dir) || angularProjectDirs.has(modDir),
      };
    }
  }
  if (angularProjectDirs.has(modDir)) {
    return {
      dirRelPath: modDir,
      pkgName: angularProjectDirs.get(modDir)?.projectName,
      isAngular: true,
    };
  }
  return null;
}

function findPackageEntryFile(
  dirRelPath: string,
  fileLookup: Map<string, VirtualFile>,
): string | undefined {
  const prefix = dirRelPath ? `${dirRelPath}/` : '';
  const candidates = [
    `${prefix}src/index.ts`,
    `${prefix}src/index.tsx`,
    `${prefix}index.ts`,
    `${prefix}src/main.ts`,
    `${prefix}src/public-api.ts`,
    `${prefix}src/index.js`,
  ];
  return candidates.find((c) => fileLookup.has(c));
}

function isUnderAnyDir(targetDir: string, candidateDirs: Iterable<string>): boolean {
  for (const d of candidateDirs) {
    if (!d) continue;
    if (targetDir === d || targetDir.startsWith(`${d}/`)) return true;
  }
  return false;
}

function isUnderNonRootService(
  fileRelPath: string,
  appServicesByDir: ReadonlyMap<string, string>,
): boolean {
  for (const dir of appServicesByDir.keys()) {
    if (!dir) continue;
    if (fileRelPath.startsWith(`${dir}/`)) return true;
  }
  return false;
}

function normalizeDirRelPath(raw: string): string {
  const p = toPosixPath(raw).replace(/\/+$/, '');
  return p === '.' ? '' : p;
}

function extractFirstTagBlock(xml: string, tagName: string): string | null {
  const re = new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tagName}>`, 'i');
  return re.exec(xml)?.[1] ?? null;
}

function extractAllTagBlocks(xml: string, tagName: string): string[] {
  const re = new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tagName}>`, 'gi');
  const out: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    if (m[1] !== undefined) out.push(m[1]);
  }
  return out;
}

function extractSimpleTagText(xml: string, tagName: string): string | undefined {
  const re = new RegExp(`<${tagName}(?:\\s[^>]*)?>([^<]*)<\\/${tagName}>`, 'i');
  const val = re.exec(xml)?.[1]?.trim();
  return val || undefined;
}

function interpolatePomProps(
  raw: string,
  props: ReadonlyMap<string, string>,
  groupId: string,
  artifactId: string,
): string {
  return raw.replace(/\$\{([^}]+)\}/g, (full, key: string) => {
    const k = key.trim();
    if (k === 'project.groupId' || k === 'pom.groupId') return groupId;
    if (k === 'project.artifactId' || k === 'pom.artifactId') return artifactId;
    return props.get(k) ?? full;
  });
}

function addTopologyEdge(
  edges: Map<string, GraphEdge>,
  input: { from: string; to: string; kind: GraphEdge['kind']; label?: string },
): void {
  const id = `edge:${input.from}->${input.to}:${input.kind}`;
  if (!edges.has(id)) {
    edges.set(id, GraphEdgeSchema.parse({ id, ...input }));
  }
}
