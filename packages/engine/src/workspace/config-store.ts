import fs from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';
import {
  EMPTY_SYSGRAPH_CONFIG,
  SysGraphConfigSchema,
  type ConfigNodeOverride,
  type CustomEdgeConfig,
  type SemanticGroupConfig,
  type SysGraphConfig,
} from '@sysgraph/schema';

export const SYSGRAPH_CONFIG_FILENAMES = ['.sysgraph.yaml', '.sysgraph.yml'] as const;

export class ConfigStore {
  private readonly configPath: string;

  constructor(primaryWorkspaceRoot: string, explicitConfigPath?: string) {
    this.configPath =
      explicitConfigPath ?? path.join(primaryWorkspaceRoot, SYSGRAPH_CONFIG_FILENAMES[0]);
  }

  getPath(): string {
    return this.configPath;
  }

  async exists(): Promise<boolean> {
    try {
      await fs.access(this.configPath);
      return true;
    } catch {
      return false;
    }
  }

  async load(): Promise<SysGraphConfig> {
    for (const candidate of this.candidatePaths()) {
      try {
        const raw = await fs.readFile(candidate, 'utf8');
        const parsedYaml = YAML.parse(raw) ?? {};
        return SysGraphConfigSchema.parse(parsedYaml);
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
          continue;
        }
        throw err;
      }
    }
    return structuredClone(EMPTY_SYSGRAPH_CONFIG);
  }

  async save(config: SysGraphConfig): Promise<void> {
    const validated = SysGraphConfigSchema.parse(config);
    const doc = YAML.stringify(validated, {
      indent: 2,
      lineWidth: 100,
    });
    await fs.writeFile(this.configPath, doc, 'utf8');
  }

  async upsertSemanticGroup(group: SemanticGroupConfig): Promise<SysGraphConfig> {
    const cfg = await this.load();
    const idx = cfg.groups.findIndex((g) => g.id === group.id);
    if (idx >= 0) {
      cfg.groups[idx] = group;
    } else {
      cfg.groups.push(group);
    }
    await this.save(cfg);
    return cfg;
  }

  async annotateNode(override: ConfigNodeOverride): Promise<SysGraphConfig> {
    const cfg = await this.load();
    const idx = cfg.nodes.findIndex((n) => n.id === override.id);
    if (idx >= 0) {
      cfg.nodes[idx] = {
        ...cfg.nodes[idx],
        ...override,
        metadata: {
          ...(cfg.nodes[idx]?.metadata ?? {}),
          ...(override.metadata ?? {}),
        },
      };
    } else {
      cfg.nodes.push(override);
    }
    await this.save(cfg);
    return cfg;
  }

  async upsertCustomEdge(edge: CustomEdgeConfig): Promise<SysGraphConfig> {
    const cfg = await this.load();
    const edgeId = edge.id ?? `edge:custom:${edge.from}->${edge.to}:${edge.kind}`;
    const normalized: CustomEdgeConfig = { ...edge, id: edgeId };
    const idx = cfg.edges.findIndex(
      (e) =>
        (e.id && e.id === edgeId) ||
        (e.from === normalized.from && e.to === normalized.to && e.kind === normalized.kind),
    );
    if (idx >= 0) {
      cfg.edges[idx] = normalized;
    } else {
      cfg.edges.push(normalized);
    }
    await this.save(cfg);
    return cfg;
  }

  async removeOverride(targetId: string): Promise<{ removed: boolean; config: SysGraphConfig }> {
    const cfg = await this.load();
    const beforeCount = cfg.nodes.length + cfg.groups.length + cfg.edges.length;
    cfg.nodes = cfg.nodes.filter((n) => n.id !== targetId);
    cfg.groups = cfg.groups.filter((g) => g.id !== targetId);
    cfg.edges = cfg.edges.filter((e) => e.id !== targetId);
    delete cfg.positions[targetId];
    const afterCount = cfg.nodes.length + cfg.groups.length + cfg.edges.length;
    const removed = afterCount < beforeCount;
    if (removed) {
      await this.save(cfg);
    }
    return { removed, config: cfg };
  }

  async savePosition(nodeId: string, x: number, y: number): Promise<SysGraphConfig> {
    const cfg = await this.load();
    cfg.positions[nodeId] = { x: Math.round(x), y: Math.round(y) };
    await this.save(cfg);
    return cfg;
  }

  private candidatePaths(): string[] {
    const dir = path.dirname(this.configPath);
    return Array.from(
      new Set([
        this.configPath,
        ...SYSGRAPH_CONFIG_FILENAMES.map((name) => path.join(dir, name)),
      ]),
    );
  }
}
