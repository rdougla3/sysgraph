import {
  ArrowLeftRight,
  Copy,
  ExternalLink,
  Maximize2,
  Radar,
  X,
  ZoomIn,
} from 'lucide-react';
import { formatMcpNodeReference, type GraphNode, type SystemGraph } from '@sysgraph/schema';

export interface InspectorDrawerProps {
  graph: SystemGraph;
  node: GraphNode | null;
  hasChildren: boolean;
  isExpandedInPlace: boolean;
  onClose: () => void;
  onSelectNode: (nodeId: string) => void;
  onDrillDown: (nodeId: string) => void;
  onToggleExpandInPlace: (nodeId: string) => void;
  onCopyMcpRef: (node: GraphNode) => void;
  onOpenFile: (node: GraphNode) => void;
  onShowBlastRadius: (nodeId: string) => void;
}

export function InspectorDrawer({
  graph,
  node,
  hasChildren,
  isExpandedInPlace,
  onClose,
  onSelectNode,
  onDrillDown,
  onToggleExpandInPlace,
  onCopyMcpRef,
  onOpenFile,
  onShowBlastRadius,
}: InspectorDrawerProps) {
  if (!node) return null;

  const nodeMap = new Map(graph.nodes.map((n) => [n.id, n]));
  const incoming = graph.edges
    .filter((e) => e.to === node.id && e.kind !== 'contains' && (!e.lifted || node.tier < 3))
    .slice(0, 20);
  const outgoing = graph.edges
    .filter((e) => e.from === node.id && e.kind !== 'contains' && (!e.lifted || node.tier < 3))
    .slice(0, 20);
  const children = graph.nodes.filter((n) => n.parentId === node.id).slice(0, 25);

  const mcpSnippet = formatMcpNodeReference(node);

  return (
    <aside className="sg-inspector" aria-label={`Inspector for ${node.label}`}>
      <div className="sg-inspector-header">
        <div style={{ minWidth: 0 }}>
          <div className="sg-node-subkind">
            {node.subkind ?? node.kind} • Tier {node.tier}
          </div>
          <h2 style={{ margin: '4px 0 0', fontSize: 15, wordBreak: 'break-word' }}>
            {node.label}
          </h2>
          <div style={{ fontSize: 11, color: 'var(--sg-text-muted)', marginTop: 2 }}>
            <code>{node.id}</code>
          </div>
        </div>
        <button
          type="button"
          className="sg-btn sg-btn-ghost"
          onClick={onClose}
          aria-label="Close inspector"
        >
          <X size={15} aria-hidden="true" />
        </button>
      </div>

      {/* Primary Agent & Code Actions */}
      <div className="sg-inspector-section">
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
          <button
            type="button"
            className="sg-btn sg-btn-primary"
            onClick={() => onCopyMcpRef(node)}
            title={mcpSnippet}
          >
            <Copy size={13} aria-hidden="true" />
            Copy MCP Reference
          </button>

          {node.sourceLocation?.filePath && (
            <button type="button" className="sg-btn" onClick={() => onOpenFile(node)}>
              <ExternalLink size={13} aria-hidden="true" />
              Open File
            </button>
          )}

          {hasChildren && (
            <>
              <button type="button" className="sg-btn" onClick={() => onDrillDown(node.id)}>
                <ZoomIn size={13} aria-hidden="true" />
                Drill Down
              </button>
              <button
                type="button"
                className="sg-btn"
                onClick={() => onToggleExpandInPlace(node.id)}
              >
                <Maximize2 size={13} aria-hidden="true" />
                {isExpandedInPlace ? 'Collapse' : 'Expand In-Place'}
              </button>
            </>
          )}

          <button type="button" className="sg-btn" onClick={() => onShowBlastRadius(node.id)}>
            <Radar size={13} aria-hidden="true" />
            Blast Radius
          </button>
        </div>

        {node.sourceLocation?.filePath && (
          <div style={{ fontSize: 11.5, color: 'var(--sg-text-muted)', wordBreak: 'break-all' }}>
            Source: <code>{node.sourceLocation.filePath}</code>
            {node.sourceLocation.line ? `:${node.sourceLocation.line}` : ''}
          </div>
        )}
      </div>

      {/* Summary & Diff */}
      <div className="sg-inspector-section">
        <div className="sg-inspector-label">Architectural Summary</div>
        <div style={{ fontSize: 12.5, lineHeight: 1.45 }}>
          {node.summary || (
            <span style={{ color: 'var(--sg-text-muted)' }}>
              No summary yet. Paste the MCP reference into your coding agent to annotate this node in{' '}
              <code>.sysgraph.yaml</code>.
            </span>
          )}
        </div>

        {node.diffStatus !== 'unchanged' && (
          <div className="sg-diff-pill" style={{ alignSelf: 'flex-start' }}>
            <span className={`sg-diff-${node.diffStatus}`}>
              {node.diffStatus.toUpperCase()}
            </span>
            {node.diffSummary && <span>— {node.diffSummary}</span>}
          </div>
        )}

        {node.tags.length > 0 && (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 2 }}>
            {node.tags.map((t) => (
              <span key={t} className="sg-badge">
                {t}
              </span>
            ))}
          </div>
        )}
      </div>

      {/* Direct Children */}
      {children.length > 0 && (
        <div className="sg-inspector-section">
          <div className="sg-inspector-label">Contained Items ({children.length})</div>
          <ul className="sg-neighbor-list">
            {children.map((child) => (
              <li key={child.id}>
                <button
                  type="button"
                  className="sg-neighbor-btn"
                  onClick={() => onSelectNode(child.id)}
                >
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {child.label}
                  </span>
                  <span className="sg-badge">{child.kind}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Incoming Dependents */}
      {incoming.length > 0 && (
        <div className="sg-inspector-section">
          <div className="sg-inspector-label">
            <ArrowLeftRight size={11} aria-hidden="true" style={{ marginInlineEnd: 4 }} />
            Upstream Dependents ({incoming.length})
          </div>
          <ul className="sg-neighbor-list">
            {incoming.map((edge) => {
              const peer = nodeMap.get(edge.from);
              return (
                <li key={edge.id}>
                  <button
                    type="button"
                    className="sg-neighbor-btn"
                    onClick={() => onSelectNode(edge.from)}
                  >
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                      {peer?.label ?? edge.from}
                    </span>
                    <span className="sg-badge">{edge.label ?? edge.kind}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {/* Outgoing Dependencies */}
      {outgoing.length > 0 && (
        <div className="sg-inspector-section">
          <div className="sg-inspector-label">Downstream Dependencies ({outgoing.length})</div>
          <ul className="sg-neighbor-list">
            {outgoing.map((edge) => {
              const peer = nodeMap.get(edge.to);
              return (
                <li key={edge.id}>
                  <button
                    type="button"
                    className="sg-neighbor-btn"
                    onClick={() => onSelectNode(edge.to)}
                  >
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                      {peer?.label ?? edge.to}
                    </span>
                    <span className="sg-badge">{edge.label ?? edge.kind}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </aside>
  );
}
