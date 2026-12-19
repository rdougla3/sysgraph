import path from 'node:path';
import YAML from 'yaml';
import { GraphEdgeSchema, GraphNodeSchema, type GraphEdge, type GraphNode } from '@sysgraph/schema';
import {
  type ExtractionContext,
  type ExtractionResult,
  type Extractor,
  type ServiceEntrypointLink,
} from '../types.js';

const GHA_WORKFLOW_RE = /(?:^|\/)\.github\/workflows\/([^/]+)\.(?:yml|yaml)$/;

interface GhaStepRaw {
  name?: string;
  uses?: string;
  run?: string;
}

interface GhaJobRaw {
  name?: string;
  'runs-on'?: string | string[];
  permissions?: Record<string, string>;
  steps?: GhaStepRaw[];
}

interface GhaWorkflowRaw {
  name?: string;
  on?:
    | string
    | string[]
    | {
        push?: unknown;
        pull_request?: unknown;
        schedule?: unknown;
        workflow_dispatch?: unknown;
        workflow_run?: { workflows?: string[]; types?: string[] };
        [key: string]: unknown;
      };
  permissions?: Record<string, string>;
  jobs?: Record<string, GhaJobRaw>;
}

interface ParsedWorkflowRecord {
  nodeId: string;
  repoId: string;
  workflowName: string;
  fileRelPath: string;
  upstreamWorkflowNames: string[];
  deploysCloudflare: boolean;
  deploysDocker: boolean;
  isDeploymentPipeline: boolean;
  referencedScripts: string[];
}

export class GitHubActionsExtractor implements Extractor {
  readonly name = 'github-actions';

  async extract(ctx: ExtractionContext): Promise<ExtractionResult> {
    const nodes = new Map<string, GraphNode>();
    const edges = new Map<string, GraphEdge>();
    const entrypointLinks: ServiceEntrypointLink[] = [];
    const records: ParsedWorkflowRecord[] = [];

    const wfFiles = ctx.files.filter((f) => GHA_WORKFLOW_RE.test(f.relPath));
    if (wfFiles.length === 0) {
      return { nodes: [], edges: [] };
    }

    for (const file of wfFiles) {
      let wf: GhaWorkflowRaw | null = null;
      try {
        wf = YAML.parse(await file.readText()) as GhaWorkflowRaw;
      } catch {
        continue;
      }
      if (!wf || typeof wf !== 'object') continue;

      const slug = path.posix.basename(file.relPath).replace(/\.(yml|yaml)$/, '');
      const workflowName = wf.name || slug;
      const nodeId = `pipeline:gha:${file.repoId}:${slug}`;

      const triggers = extractTriggerNames(wf.on);
      const upstreamWorkflowNames =
        typeof wf.on === 'object' && !Array.isArray(wf.on) && wf.on?.workflow_run?.workflows
          ? wf.on.workflow_run.workflows
          : [];

      let deploysCloudflare = false;
      let deploysDocker = false;
      let isDeploymentPipeline =
        wf.permissions?.deployments === 'write' || /\b(deploy|release|publish|cd)\b/i.test(workflowName);
      const referencedScripts: string[] = [];
      const jobNames: string[] = [];

      for (const [jobKey, job] of Object.entries(wf.jobs ?? {})) {
        if (!job || typeof job !== 'object') continue;
        jobNames.push(job.name || jobKey);
        if (job.permissions?.deployments === 'write') {
          isDeploymentPipeline = true;
        }
        for (const step of job.steps ?? []) {
          const uses = step.uses ?? '';
          const run = step.run ?? '';
          const combined = `${uses}\n${run}`;

          if (/cloudflare\/wrangler-action|\bwrangler\s+(?:deploy|publish)\b/i.test(combined)) {
            deploysCloudflare = true;
            isDeploymentPipeline = true;
          }
          if (
            /docker\/build-push-action|docker\/login-action|\bdocker\s+(?:build|push|compose)\b|ghcr\.io/i.test(
              combined,
            )
          ) {
            deploysDocker = true;
          }
          if (/appleboy\/ssh-action|\bssh\b.*deploy|\bdeploy/i.test(combined)) {
            isDeploymentPipeline = true;
          }

          // Capture repo script invocations like `python3 tooling/deployment/backend_request.py` or `node scripts/deploy.mjs`
          const scriptMatches = run.matchAll(
            /\b(?:python3?|node|tsx|bash|sh)\s+([a-zA-Z0-9_./-]+\.(?:py|ts|mjs|js|sh))\b/g,
          );
          for (const m of scriptMatches) {
            if (m[1] && !m[1].startsWith('/')) {
              referencedScripts.push(m[1]);
              entrypointLinks.push({
                repoId: file.repoId,
                serviceNodeId: nodeId,
                relPath: m[1],
              });
            }
          }
        }
      }

      nodes.set(
        nodeId,
        GraphNodeSchema.parse({
          id: nodeId,
          kind: 'pipeline',
          subkind: 'github-workflow',
          tier: 0,
          label: `GH Actions: ${workflowName}`,
          summary: [
            triggers.length > 0 ? `on: ${triggers.join(', ')}` : null,
            jobNames.length > 0 ? `${jobNames.length} job(s)` : null,
          ]
            .filter(Boolean)
            .join(' • '),
          repoId: file.repoId,
          sourceLocation: {
            filePath: file.relPath,
            absPath: file.absPath,
            repoId: file.repoId,
            line: 1,
          },
          tags: [
            'github-actions',
            'ci-cd',
            ...(isDeploymentPipeline ? ['deployment'] : []),
            ...(deploysCloudflare ? ['cloudflare'] : []),
            ...(deploysDocker ? ['docker'] : []),
          ],
          metadata: {
            triggers,
            jobs: jobNames,
            deploysCloudflare,
            deploysDocker,
            isDeploymentPipeline,
            referencedScripts,
          },
        }),
      );

      records.push({
        nodeId,
        repoId: file.repoId,
        workflowName,
        fileRelPath: file.relPath,
        upstreamWorkflowNames,
        deploysCloudflare,
        deploysDocker,
        isDeploymentPipeline,
        referencedScripts,
      });
    }

    // Link workflow_run chaining (e.g., CI -> Backend CD)
    for (const rec of records) {
      for (const upstreamName of rec.upstreamWorkflowNames) {
        const upstream = records.find(
          (r) =>
            r.repoId === rec.repoId &&
            r.workflowName.toLowerCase() === upstreamName.toLowerCase(),
        );
        if (upstream) {
          const id = `edge:${upstream.nodeId}->${rec.nodeId}:triggers`;
          edges.set(
            id,
            GraphEdgeSchema.parse({
              id,
              from: upstream.nodeId,
              to: rec.nodeId,
              kind: 'triggers',
              label: 'workflow_run',
            }),
          );
        }
      }
    }

    return {
      nodes: Array.from(nodes.values()),
      edges: Array.from(edges.values()),
      entrypointLinks,
    };
  }
}

function extractTriggerNames(onField: GhaWorkflowRaw['on']): string[] {
  if (!onField) return [];
  if (typeof onField === 'string') return [onField];
  if (Array.isArray(onField)) return onField.map(String);
  if (typeof onField === 'object') return Object.keys(onField);
  return [];
}
