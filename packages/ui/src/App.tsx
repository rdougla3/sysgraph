import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  formatMcpNodeReference,
  type ActiveHighlight,
  type DiffMode,
  type FocusCommand,
  type GraphNode,
  type SystemGraph,
} from '@sysgraph/schema';
import {
  DaemonSocketClient,
  copyTextToClipboard,
  openExternalUrl,
  openSourceFileInEditor,
  resolveStandaloneBrowserUrl,
  resolveWsUrl,
  subscribeHostMessages,
} from './bridge.js';
import {
  CanvasNoticeBanner,
  type CanvasNoticeKind,
} from './components/CanvasNoticeBanner.js';
import { ContextMenu, type ContextMenuState } from './components/ContextMenu.js';
import { GlassLabPanel } from './components/GlassLabPanel.js';
import { HighlightBanner } from './components/HighlightBanner.js';
import { InspectorDrawer } from './components/InspectorDrawer.js';
import { SearchDialog } from './components/SearchDialog.js';
import { TopToolbar } from './components/TopToolbar.js';
import { ElkWorkerClient } from './layout/elkWorkerClient.js';
import {
  DEFAULT_FOCAL_PHYSICS_CONFIG,
  FOCAL_PHYSICS_CONFIG,
  type FocalPhysicsSettings,
  type FocalTransitionAnchor,
} from './layout/focalPhysics.js';
import {
  computePresetExpandedIds,
  computeVisibleSubgraph,
  deriveToolbarTierSummary,
} from './layout/semanticZoom.js';
import {
  DEFAULT_LIQUID_GLASS_SETTINGS,
  type LiquidGlassSettings,
} from './webgl/glassConfig.js';
import {
  WebGlCanvasView,
  type LayoutTransitionRequest,
} from './webgl/WebGlCanvasView.js';

export function App({ snapshot, showTour }: { snapshot?: SystemGraph; showTour?: boolean }) {
  const socketRef = useRef<DaemonSocketClient | null>(null);
  const elkClientRef = useRef<ElkWorkerClient | null>(null);
  const layoutSeqRef = useRef<number>(0);

  const pendingFitTargetId = useRef<string | 'ALL' | null>('ALL');
  const pendingFocalAnchorRef = useRef<FocalTransitionAnchor | null>(null);
  const anchorResolverRef = useRef<
    ((nodeId: string, type: 'split' | 'absorb') => FocalTransitionAnchor | null) | null
  >(null);

  const [graph, setGraph] = useState<SystemGraph | null>(snapshot ?? null);
  const [connected, setConnected] = useState(false);
  const [highlight, setHighlight] = useState<ActiveHighlight | null>(null);

  // Unified single source of truth for which containers are currently divided
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() =>
    snapshot ? computePresetExpandedIds(snapshot, 1, null) : new Set(),
  );
  const expandedIdsRef = useRef<Set<string>>(expandedIds);
  expandedIdsRef.current = expandedIds;

  const [transitionRequest, setTransitionRequest] =
    useState<LayoutTransitionRequest | null>(null);

  const [viewportZoomPct, setViewportZoomPct] = useState<number>(65);
  const [drillRootId, setDrillRootId] = useState<string | null>(null);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [changedOnly, setChangedOnly] = useState(false);
  const [blastRadiusRootId, setBlastRadiusRootId] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [glassLabOpen, setGlassLabOpen] = useState(false);
  const [liveStatusAnnouncement, setLiveStatusAnnouncement] = useState('');
  const [hudTensionHint, setHudTensionHint] = useState<string | null>(null);
  const [isLayingOut, setIsLayingOut] = useState(false);
  const [webglError, setWebglError] = useState<string | null>(null);
  const standaloneBrowserUrl = useMemo(() => resolveStandaloneBrowserUrl(), []);

  const [glassSettings, setGlassSettings] = useState<LiquidGlassSettings>(
    DEFAULT_LIQUID_GLASS_SETTINGS,
  );
  const [physicsSettings, setPhysicsSettings] = useState<FocalPhysicsSettings>(() => ({
    ...FOCAL_PHYSICS_CONFIG,
  }));

  // Initialize off-thread ELK Web Worker client
  useEffect(() => {
    const client = new ElkWorkerClient();
    elkClientRef.current = client;
    return () => {
      client.dispose();
      elkClientRef.current = null;
    };
  }, []);

  const childrenCountByNode = useMemo(() => {
    const counts = new Map<string, number>();
    if (!graph) return counts;
    for (const n of graph.nodes) {
      if (n.parentId) {
        counts.set(n.parentId, (counts.get(n.parentId) ?? 0) + 1);
      }
    }
    return counts;
  }, [graph]);
  const childrenCountRef = useRef(childrenCountByNode);
  childrenCountRef.current = childrenCountByNode;

  const focusAndRevealNode = useCallback(
    (cmd: FocusCommand, currentGraph: SystemGraph | null) => {
      if (!currentGraph) return;
      const target = currentGraph.nodes.find((n) => n.id === cmd.nodeId);
      if (!target) return;

      setSelectedNodeId(target.id);
      setExpandedIds((prev) => {
        const next = new Set(prev);
        if (cmd.expandInPlace) {
          next.add(target.id);
        }
        // Expand all ancestors so nested modules/files are guaranteed visible
        const map = new Map(currentGraph.nodes.map((n) => [n.id, n]));
        let cur: GraphNode | undefined = target;
        while (cur?.parentId) {
          next.add(cur.parentId);
          cur = map.get(cur.parentId);
        }
        return next;
      });
      pendingFocalAnchorRef.current = null;
      pendingFitTargetId.current = target.id;
    },
    [],
  );

  // Connect to SysGraph Daemon over WebSocket
  useEffect(() => {
    if (snapshot) return;
    const wsUrl = resolveWsUrl();
    if (!wsUrl) return;

    const client = new DaemonSocketClient(
      wsUrl,
      (msg) => {
        if (msg.type === 'graph_snapshot') {
          setGraph((prev) => {
            if (!prev) {
              // Always open at the high-level Infra & Services overview (Tier 1)
              setExpandedIds(computePresetExpandedIds(msg.graph, 1, null));
              pendingFitTargetId.current = 'ALL';
            }
            return msg.graph;
          });
          setHighlight(msg.highlight);
        } else if (msg.type === 'highlight_update') {
          setHighlight(msg.highlight);
          if (msg.highlight?.nodeIds[0]) {
            pendingFitTargetId.current = msg.highlight.nodeIds[0];
          }
        } else if (msg.type === 'focus_command') {
          setGraph((current) => {
            focusAndRevealNode(msg.command, current);
            return current;
          });
        }
      },
      setConnected,
    );

    socketRef.current = client;
    client.connect();
    return () => {
      client.disconnect();
      socketRef.current = null;
    };
  }, [focusAndRevealNode, snapshot]);

  // Listen for VS Code host "Reveal Active File in Graph" messages
  useEffect(() => {
    return subscribeHostMessages((msg) => {
      if (msg.type === 'reveal_file' && graph) {
        const hit = graph.nodes.find(
          (n) =>
            n.sourceLocation?.absPath === msg.absPath ||
            (msg.filePath && n.sourceLocation?.filePath === msg.filePath),
        );
        if (hit) {
          focusAndRevealNode({ nodeId: hit.id, timestamp: Date.now() }, graph);
        }
      }
    });
  }, [graph, focusAndRevealNode]);

  // Global Cmd/Ctrl+K shortcut for quick search dialog
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSearchOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // Project visible subgraph strictly from unified `expandedIds`
  const projected = useMemo(() => {
    if (!graph) return null;
    return computeVisibleSubgraph({
      graph,
      expandedIds,
      drillRootId,
      changedOnly,
      blastRadiusRootId,
    });
  }, [graph, expandedIds, drillRootId, changedOnly, blastRadiusRootId]);

  const toolbarSummary = useMemo(() => {
    if (!graph) return { baseTier: 1 as const, focalSplitCount: 0 };
    return deriveToolbarTierSummary(graph, expandedIds, drillRootId);
  }, [graph, expandedIds, drillRootId]);

  // Derive the spotlight from the real canvas state so gestures and tour buttons
  // follow the same path, including scrolling back out of a split.
  const [tourOpen, setTourOpen] = useState(!!showTour);
  const tour = useMemo(() => {
    if (!tourOpen || !snapshot || blastRadiusRootId) return null;
    const root = snapshot.nodes.find(n => n.id.startsWith('service:repo:'));
    if (!root) return null;
    // Prefer a module with enough files to illustrate drill-down at a readable scale.
    const modules = snapshot.nodes.filter(n => n.parentId === root.id && childrenCountByNode.has(n.id));
    const child = modules.find(n => {
      const count = childrenCountByNode.get(n.id) ?? 0;
      return count >= 4 && count <= 10;
    }) ?? modules[0];
    if (!child) return null;
    const step = drillRootId ? 3 : expandedIds.has(root.id) ? 2 : 1;
    const target = step === 1 ? root : child;
    const spotlight: ActiveHighlight = {
      id: 'snapshot-tour',
      createdAt: snapshot.generatedAt,
      title: step === 1 ? '1/3 · Focal mitosis' : step === 2 ? '2/3 · Drill down' : '3/3 · Breadcrumbs',
      summary: step === 1
        ? `Hover over ${root.label} and scroll in to split it into modules. Scroll out to merge them.`
        : step === 2
          ? `Double-click ${child.label} to explore its contents.`
          : `Choose ${snapshot.systemName} at the top left to return to the full graph.`,
      nodeIds: drillRootId ? [drillRootId] : [target.id],
      edgeIds: [],
      steps: [],
    };
    return { step, root, child, spotlight };
  }, [tourOpen, snapshot, blastRadiusRootId, childrenCountByNode, drillRootId, expandedIds]);

  const tourFocus = tour && tour.step < 3 ? tour.spotlight.nodeIds[0] : null;
  useEffect(() => {
    if (tourFocus) pendingFitTargetId.current = tourFocus;
  }, [tourFocus]);

  // Structural layout signature
  const layoutSignature = useMemo(() => {
    if (!projected) return '';
    return projected.nodes
      .map((p) => `${p.node.id}:${p.isExpandedContainer ? 1 : 0}`)
      .join('|');
  }, [projected]);

  // Run off-thread ELK Web Worker layout & push transition into WebGlSceneAnimator
  useEffect(() => {
    if (!projected || !graph) return;
    const reqSeq = ++layoutSeqRef.current;
    if (projected.nodes.length > 200) {
      setIsLayingOut(true);
    }

    const client = elkClientRef.current ?? new ElkWorkerClient();
    void client.layout(projected, graph.positions).then(
      (layout) => {
        if (reqSeq !== layoutSeqRef.current) return;
        setIsLayingOut(false);

        const anchor = pendingFocalAnchorRef.current;
        pendingFocalAnchorRef.current = null;
        const fitTarget = pendingFitTargetId.current;
        pendingFitTargetId.current = null;

        setTransitionRequest({
          layout,
          anchor: fitTarget ? null : anchor,
          fitTarget,
          seq: reqSeq,
        });
      },
      () => {
        if (reqSeq === layoutSeqRef.current) {
          setIsLayingOut(false);
        }
      },
    );
    // Intentionally keyed to structural layoutSignature so selection clicks don't re-run ELK
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layoutSignature, graph, tourFocus]);

  const handleTelemetryChange = useCallback((zoom: number, hint: string | null) => {
    const pct = Math.round(zoom * 100);
    setViewportZoomPct((prev) => (prev !== pct ? pct : prev));
    setHudTensionHint((prev) => (prev !== hint ? hint : prev));
  }, []);

  const handleOpenContextMenu = useCallback(
    (nodeId: string, x: number, y: number) => {
      if (!graph) return;
      const node = graph.nodes.find((n) => n.id === nodeId);
      if (!node) return;
      const hasChildren = (childrenCountRef.current.get(node.id) ?? 0) > 0;
      const isExpandedInPlace = expandedIdsRef.current.has(node.id);
      setContextMenu({ node, hasChildren, isExpandedInPlace, x, y });
    },
    [graph],
  );

  const handleSelectPresetTier = useCallback(
    (presetTier: 1 | 2 | 3) => {
      if (!graph) return;
      let nextDrillRoot = drillRootId;
      if (presetTier === 1 && drillRootId) {
        const rootNode = graph.nodes.find((n) => n.id === drillRootId);
        if (rootNode && rootNode.tier >= 2) {
          nextDrillRoot = null;
          setDrillRootId(null);
        }
      }
      pendingFocalAnchorRef.current = null;
      pendingFitTargetId.current = 'ALL';
      setExpandedIds(computePresetExpandedIds(graph, presetTier, nextDrillRoot));
    },
    [graph, drillRootId],
  );

  const handleDrillDown = useCallback((nodeId: string | null) => {
    if (nodeId) {
      setExpandedIds((prev) => {
        if (prev.has(nodeId)) return prev;
        const next = new Set(prev);
        next.add(nodeId);
        return next;
      });
    }
    setDrillRootId(nodeId);
    setSelectedNodeId(nodeId);
    pendingFocalAnchorRef.current = null;
    pendingFitTargetId.current = 'ALL';
  }, []);

  const handleToggleExpandInPlace = useCallback((nodeId: string) => {
    const isCurrentlyExpanded = expandedIdsRef.current.has(nodeId);
    const resolvedAnchor = anchorResolverRef.current?.(
      nodeId,
      isCurrentlyExpanded ? 'absorb' : 'split',
    );
    if (resolvedAnchor) {
      pendingFocalAnchorRef.current = resolvedAnchor;
      pendingFitTargetId.current = null;
    }

    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (isCurrentlyExpanded) next.delete(nodeId);
      else next.add(nodeId);
      return next;
    });
  }, []);

  const handleFocalSplitOrAbsorb = useCallback(
    (
      action: 'split' | 'absorb',
      nodeIds: string | ReadonlyArray<string>,
      anchor: FocalTransitionAnchor,
    ) => {
      const ids = typeof nodeIds === 'string' ? [nodeIds] : nodeIds;
      pendingFitTargetId.current = null;
      pendingFocalAnchorRef.current = anchor;
      setExpandedIds((prev) => {
        const next = new Set(prev);
        for (const id of ids) {
          if (action === 'split') next.add(id);
          else next.delete(id);
        }
        return next;
      });
    },
    [],
  );

  const handleOpenFile = useCallback((node: GraphNode) => {
    if (!node.sourceLocation?.filePath) return;
    openSourceFileInEditor(
      {
        filePath: node.sourceLocation.filePath,
        absPath: node.sourceLocation.absPath,
        repoId: node.sourceLocation.repoId ?? node.repoId,
        line: node.sourceLocation.line,
      },
      socketRef.current,
    );
  }, []);

  const handleDoubleClickNode = useCallback(
    (nodeId: string) => {
      setContextMenu(null);
      const hasKids = (childrenCountRef.current.get(nodeId) ?? 0) > 0;
      if (hasKids) {
        handleDrillDown(nodeId);
      } else if (graph) {
        const target = graph.nodes.find((n) => n.id === nodeId);
        if (target) handleOpenFile(target);
      }
    },
    [graph, handleDrillDown, handleOpenFile],
  );

  const handleSaveTopLevelPosition = useCallback((nodeId: string, x: number, y: number) => {
    socketRef.current?.send({
      type: 'save_position',
      nodeId,
      x,
      y,
    });
  }, []);

  const handleCopyMcpRef = useCallback(async (node: GraphNode) => {
    const snippet = formatMcpNodeReference(node);
    const ok = await copyTextToClipboard(
      snippet,
      `Copied SysGraph MCP reference for "${node.label}"`,
    );
    setLiveStatusAnnouncement(
      ok ? `MCP reference copied for ${node.label}` : 'Failed to copy MCP reference',
    );
  }, []);

  const handleSetDiffMode = useCallback((mode: DiffMode) => {
    socketRef.current?.send({ type: 'set_diff_mode', mode });
    if (mode === 'off') setChangedOnly(false);
  }, []);

  const handleChangeGlass = useCallback((patch: Partial<LiquidGlassSettings>) => {
    setGlassSettings((prev) => ({ ...prev, ...patch }));
  }, []);

  const handleChangePhysics = useCallback((patch: Partial<FocalPhysicsSettings>) => {
    Object.assign(FOCAL_PHYSICS_CONFIG, patch);
    setPhysicsSettings((prev) => ({ ...prev, ...patch }));
  }, []);

  const handleResetLabDefaults = useCallback(() => {
    setGlassSettings(DEFAULT_LIQUID_GLASS_SETTINGS);
    Object.assign(FOCAL_PHYSICS_CONFIG, DEFAULT_FOCAL_PHYSICS_CONFIG);
    setPhysicsSettings({ ...DEFAULT_FOCAL_PHYSICS_CONFIG });
  }, []);

  const handleCopyLabJson = useCallback(async () => {
    const payload = JSON.stringify(
      {
        liquidGlass: glassSettings,
        focalPhysics: {
          splitTriggerPx: physicsSettings.splitTriggerPx,
          splitTensionDamping: physicsSettings.splitTensionDamping,
          nodeSpringDamping: physicsSettings.nodeSpringDamping,
          absorbNodeSpringDamping: physicsSettings.absorbNodeSpringDamping,
        },
      },
      null,
      2,
    );
    const ok = await copyTextToClipboard(
      payload,
      'Copied SysGraph Liquid Glass & Physics configuration JSON',
    );
    setLiveStatusAnnouncement(
      ok ? 'Copied Glass Lab configuration JSON' : 'Failed to copy Glass Lab JSON',
    );
    return ok;
  }, [glassSettings, physicsSettings]);

  const selectedNode = useMemo(
    () =>
      graph && selectedNodeId
        ? (graph.nodes.find((n) => n.id === selectedNodeId) ?? null)
        : null,
    [graph, selectedNodeId],
  );

  const blastRadiusLabel = useMemo(
    () =>
      graph && blastRadiusRootId
        ? (graph.nodes.find((n) => n.id === blastRadiusRootId)?.label ?? blastRadiusRootId)
        : null,
    [graph, blastRadiusRootId],
  );

  const activeCanvasNotice: CanvasNoticeKind | null = useMemo(() => {
    if (webglError) return 'webgl_unavailable';
    if (!graph) return null;
    if (graph.stats.totalNodes === 0) {
      return (graph.stats.scannedFiles ?? 0) > 0 ? 'no_parsable_content' : 'empty_workspace';
    }
    return null;
  }, [webglError, graph]);

  if (!graph || !projected) {
    return (
      <div
        className="sg-app"
        style={{ alignItems: 'center', justifyContent: 'center', gap: 10 }}
      >
        <div style={{ fontSize: 14, fontWeight: 600 }}>
          Connecting to SysGraph local architecture engine...
        </div>
        <div style={{ fontSize: 12, color: 'var(--sg-text-muted)' }}>
          Parsing ASTs, infrastructure manifests, and Git architectural diffs
        </div>
      </div>
    );
  }

  function returnToOverview() {
    setTourOpen(false);
    handleDrillDown(null);
    handleSelectPresetTier(1);
  }

  const tourControls = tour && {
    last: tour.step === 3,
    onBack: tour.step === 1 ? undefined : () => {
      handleDrillDown(null);
      setExpandedIds(tour.step === 2
        ? computePresetExpandedIds(graph, 1, null)
        : new Set([tour.root.id]));
    },
    onNext: () => {
      if (tour.step === 1) handleToggleExpandInPlace(tour.root.id);
      else if (tour.step === 2) handleDrillDown(tour.child.id);
      else returnToOverview();
    },
  };

  return (
    <div className="sg-app" data-tour-step={tour?.step}>
      <p role="status" className="sr-only">
        {liveStatusAnnouncement}
      </p>

      <TopToolbar
        breadcrumbs={projected.breadcrumbs}
        onSelectBreadcrumb={id => {
          if (tour?.step === 3 && !id) returnToOverview();
          else handleDrillDown(id);
        }}
        baseTier={toolbarSummary.baseTier}
        focalSplitCount={toolbarSummary.focalSplitCount}
        onSelectPresetTier={handleSelectPresetTier}
        diffMode={graph.diffMode}
        onSetDiffMode={handleSetDiffMode}
        changedOnly={changedOnly}
        onToggleChangedOnly={() => setChangedOnly((v) => !v)}
        diffCounts={graph.stats.diffCounts}
        readOnly={!!snapshot}
        connected={connected}
        glassLabOpen={glassLabOpen}
        onToggleGlassLab={() => setGlassLabOpen((v) => !v)}
        onOpenSearch={() => setSearchOpen(true)}
        onRefresh={() => socketRef.current?.send({ type: 'refresh' })}
      />

      <HighlightBanner
        tour={tourControls ?? undefined}
        highlight={tour?.spotlight ?? highlight}
        blastRadiusLabel={blastRadiusLabel}
        onFocusNode={(nodeId) =>
          focusAndRevealNode({ nodeId, timestamp: Date.now() }, graph)
        }
        onClear={() => {
          if (tour) returnToOverview();
          if (highlight) socketRef.current?.send({ type: 'clear_highlights' });
          setHighlight(null);
          setBlastRadiusRootId(null);
        }}
      />

      <div className="sg-workspace">
        <div className="sg-canvas-stage">
          <WebGlCanvasView
            transitionRequest={transitionRequest}
            selectedNodeId={selectedNodeId}
            highlight={tour?.step === 3 ? null : tour?.spotlight ?? highlight}
            glassSettings={glassSettings}
            childrenCountByNode={childrenCountByNode}
            expandedIds={expandedIds}
            drillRootId={drillRootId}
            onSelectNode={(nodeId) => {
              setSelectedNodeId(nodeId);
              setContextMenu(null);
            }}
            onDoubleClickNode={handleDoubleClickNode}
            onOpenContextMenu={handleOpenContextMenu}
            onFocalSplitOrAbsorb={handleFocalSplitOrAbsorb}
            onSaveTopLevelPosition={handleSaveTopLevelPosition}
            onTelemetryChange={handleTelemetryChange}
            onRegisterAnchorResolver={(fn) => {
              anchorResolverRef.current = fn;
            }}
            onWebGlStatusChange={setWebglError}
          />

          {activeCanvasNotice && (
            <CanvasNoticeBanner
              kind={activeCanvasNotice}
              scannedFiles={graph.stats.scannedFiles ?? 0}
              standaloneBrowserUrl={standaloneBrowserUrl}
              onOpenExternalUrl={openExternalUrl}
            />
          )}

          <GlassLabPanel
            open={glassLabOpen}
            glassSettings={glassSettings}
            physicsSettings={physicsSettings}
            onChangeGlass={handleChangeGlass}
            onChangePhysics={handleChangePhysics}
            onResetDefaults={handleResetLabDefaults}
            onCopyConfigJson={handleCopyLabJson}
            onClose={() => setGlassLabOpen(false)}
          />

          {!webglError && (
            <div className="sg-zoom-hud">
              <span>
                Zoom {viewportZoomPct}% • Tier {projected.effectiveMaxTier}
              </span>
              <span>•</span>
              <span>
                {projected.nodes.length} / {graph.stats.totalNodes} nodes visible
              </span>
              {isLayingOut && (
                <>
                  <span>•</span>
                  <span style={{ color: 'var(--sg-accent)', fontWeight: 600 }}>
                    Laying out {projected.nodes.length} nodes...
                  </span>
                </>
              )}
              {hudTensionHint && (
                <>
                  <span>•</span>
                  <span style={{ color: 'var(--sg-accent)', fontWeight: 600 }}>
                    {hudTensionHint}
                  </span>
                </>
              )}
            </div>
          )}
        </div>

        <InspectorDrawer
          graph={graph}
          node={tour ? null : selectedNode}
          hasChildren={
            selectedNode ? (childrenCountByNode.get(selectedNode.id) ?? 0) > 0 : false
          }
          isExpandedInPlace={selectedNode ? expandedIds.has(selectedNode.id) : false}
          onClose={() => setSelectedNodeId(null)}
          onSelectNode={(nodeId) =>
            focusAndRevealNode({ nodeId, timestamp: Date.now() }, graph)
          }
          onDrillDown={handleDrillDown}
          onToggleExpandInPlace={handleToggleExpandInPlace}
          onCopyMcpRef={(node) => void handleCopyMcpRef(node)}
          onOpenFile={handleOpenFile}
          onShowBlastRadius={(nodeId) => setBlastRadiusRootId(nodeId)}
        />
      </div>

      <ContextMenu
        menu={contextMenu}
        onClose={() => setContextMenu(null)}
        onDrillDown={handleDrillDown}
        onToggleExpandInPlace={handleToggleExpandInPlace}
        onCopyMcpRef={(node) => void handleCopyMcpRef(node)}
        onShowBlastRadius={(nodeId) => setBlastRadiusRootId(nodeId)}
        onOpenFile={handleOpenFile}
      />

      <SearchDialog
        open={searchOpen}
        nodes={graph.nodes}
        onClose={() => setSearchOpen(false)}
        onSelectNode={(node) =>
          focusAndRevealNode({ nodeId: node.id, timestamp: Date.now() }, graph)
        }
      />
    </div>
  );
}
