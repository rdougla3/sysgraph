import { describe, expect, it } from 'vitest';
import {
  GraphNodeSchema,
  SysGraphConfigSchema,
  defaultTierForKind,
  formatMcpNodeReference,
  parseMcpNodeReference,
} from '../src/index.js';

describe('@sysgraph/schema', () => {
  it('assigns expected semantic zoom tiers and formats MCP references', () => {
    expect(defaultTierForKind('deployment_target')).toBe(0);
    expect(defaultTierForKind('service')).toBe(1);
    expect(defaultTierForKind('group')).toBe(2);
    expect(defaultTierForKind('file')).toBe(3);

    const node = GraphNodeSchema.parse({
      id: 'service:cf-ai-research-verifier',
      kind: 'service',
      subkind: 'cloudflare-worker',
      tier: 1,
      label: 'cf-ai-research-verifier',
      sourceLocation: { filePath: 'src/server/index.ts', line: 12 },
    });

    const ref = formatMcpNodeReference(node);
    expect(ref).toContain('sysgraph://node/service:cf-ai-research-verifier');
    expect(ref).toContain('src/server/index.ts:12');
    expect(parseMcpNodeReference('sysgraph://node/service:cf-ai-research-verifier')).toBe(
      'service:cf-ai-research-verifier',
    );
  });

  it('validates .sysgraph.yaml config structures with defaults', () => {
    const parsed = SysGraphConfigSchema.parse({
      system: { name: 'Reactive Apply' },
      groups: [
        {
          id: 'group:auth',
          label: 'Authentication Domain',
          summary: 'BetterAuth adapters and passkey flows',
          members: ['packages/auth/**'],
        },
      ],
      edges: [
        {
          from: 'service:applicant-dashboard-frontend',
          to: 'service:applicant-server',
          kind: 'routes_to',
          label: 'Cloudflare Tunnel -> Nginx',
        },
      ],
    });

    expect(parsed.version).toBe(1);
    expect(parsed.groups).toHaveLength(1);
    expect(parsed.edges[0]?.kind).toBe('routes_to');
  });
});
