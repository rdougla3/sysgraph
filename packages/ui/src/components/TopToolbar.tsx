import { useEffect, useRef } from 'react';
import { GitCompare, Layers, RefreshCw, Search, Sliders } from 'lucide-react';
import type { DiffCounts, DiffMode } from '@sysgraph/schema';

export interface TopToolbarProps {
  breadcrumbs: Array<{ id: string | null; label: string }>;
  onSelectBreadcrumb: (id: string | null) => void;
  baseTier: 1 | 2 | 3;
  focalSplitCount: number;
  onSelectPresetTier: (tier: 1 | 2 | 3) => void;
  diffMode: DiffMode;
  onSetDiffMode: (mode: DiffMode) => void;
  changedOnly: boolean;
  onToggleChangedOnly: () => void;
  diffCounts: DiffCounts;
  readOnly?: boolean;
  connected: boolean;
  glassLabOpen: boolean;
  onToggleGlassLab: () => void;
  onOpenSearch: () => void;
  onRefresh: () => void;
}

export function TopToolbar({
  breadcrumbs,
  onSelectBreadcrumb,
  baseTier,
  focalSplitCount,
  onSelectPresetTier,
  diffMode,
  onSetDiffMode,
  changedOnly,
  onToggleChangedOnly,
  diffCounts,
  readOnly,
  connected,
  glassLabOpen,
  onToggleGlassLab,
  onOpenSearch,
  onRefresh,
}: TopToolbarProps) {
  const toolbarRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const bar = toolbarRef.current;
    if (!bar || 'focusGroup' in HTMLElement.prototype) return;

    const getControls = () =>
      Array.from(bar.querySelectorAll<HTMLButtonElement>('button.sg-btn'));
    const items = getControls();
    items.forEach((b, i) => {
      b.tabIndex = i === 0 ? 0 : -1;
    });

    const onFocusIn = (e: FocusEvent) => {
      const target = e.target as HTMLButtonElement;
      const currentItems = getControls();
      if (currentItems.includes(target)) {
        currentItems.forEach((b) => {
          b.tabIndex = b === target ? 0 : -1;
        });
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      const currentItems = getControls();
      const idx = currentItems.indexOf(document.activeElement as HTMLButtonElement);
      if (idx < 0) return;

      const rtl = getComputedStyle(bar).direction === 'rtl';
      let nextIdx = -1;
      if (e.key === 'ArrowRight') {
        nextIdx = (idx + (rtl ? -1 : 1) + currentItems.length) % currentItems.length;
      } else if (e.key === 'ArrowLeft') {
        nextIdx = (idx + (rtl ? 1 : -1) + currentItems.length) % currentItems.length;
      } else if (e.key === 'Home') {
        nextIdx = 0;
      } else if (e.key === 'End') {
        nextIdx = currentItems.length - 1;
      }

      if (nextIdx >= 0) {
        e.preventDefault();
        currentItems[nextIdx]?.focus();
      }
    };

    bar.addEventListener('focusin', onFocusIn);
    bar.addEventListener('keydown', onKeyDown);
    return () => {
      bar.removeEventListener('focusin', onFocusIn);
      bar.removeEventListener('keydown', onKeyDown);
    };
  }, [breadcrumbs.length]);

  const totalDiff = diffCounts.added + diffCounts.modified + diffCounts.removed;

  return (
    <div
      ref={toolbarRef}
      role="toolbar"
      {...({ focusgroup: 'toolbar wrap' } as Record<string, string>)}
      aria-label="Architecture canvas controls"
      className="sg-toolbar"
    >
      {/* Breadcrumbs */}
      <div role="group" aria-label="Hierarchy breadcrumbs" className="sg-breadcrumbs">
        {breadcrumbs.map((crumb, idx) => {
          const isCurrent = idx === breadcrumbs.length - 1;
          return (
            <span
              key={crumb.id ?? 'root'}
              style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
            >
              {idx > 0 && (
                <span className="sg-crumb-sep" aria-hidden="true">
                  ›
                </span>
              )}
              <button
                type="button"
                className="sg-btn"
                aria-pressed={isCurrent}
                onClick={() => onSelectBreadcrumb(crumb.id)}
              >
                {crumb.label}
              </button>
            </span>
          );
        })}
      </div>

      {/* Global Floor Presets + Focal Mitosis Mixed-State Pill */}
      <div role="group" aria-label="Global depth preset" className="sg-toolbar-group">
        <Layers
          size={14}
          aria-hidden="true"
          style={{ color: 'var(--sg-text-muted)', marginInlineEnd: 2 }}
        />
        <button
          type="button"
          className="sg-btn"
          aria-pressed={baseTier === 1}
          onClick={() => onSelectPresetTier(1)}
          title={
            baseTier === 1 && focalSplitCount > 0
              ? `Reset ${focalSplitCount} focal split(s) back to uniform Infra & Services`
              : 'Set all containers to Infra & Services tier'
          }
        >
          Infra & Services
          {baseTier === 1 && focalSplitCount > 0 && (
            <span className="sg-focal-pill">+{focalSplitCount}</span>
          )}
        </button>
        <button
          type="button"
          className="sg-btn"
          aria-pressed={baseTier === 2}
          onClick={() => onSelectPresetTier(2)}
          title={
            baseTier === 2 && focalSplitCount > 0
              ? `Reset ${focalSplitCount} focal split(s) back to uniform Modules`
              : 'Expand all services globally to Modules tier'
          }
        >
          Modules
          {baseTier === 2 && focalSplitCount > 0 && (
            <span className="sg-focal-pill">+{focalSplitCount}</span>
          )}
        </button>
        <button
          type="button"
          className="sg-btn"
          aria-pressed={baseTier === 3}
          onClick={() => onSelectPresetTier(3)}
          title="Expand visible modules globally to Source Files tier"
        >
          Files
        </button>
      </div>

      {!readOnly && (
        <>
          <span role="separator" aria-orientation="vertical" className="sg-separator" />

          {/* Live Git Architectural Diff Mode */}
          <div role="group" aria-label="Git architectural diff mode" className="sg-toolbar-group">
            <GitCompare
              size={14}
              aria-hidden="true"
              style={{ color: 'var(--sg-text-muted)', marginInlineEnd: 2 }}
            />
            <button
              type="button"
              className="sg-btn"
              aria-pressed={diffMode === 'off'}
              onClick={() => onSetDiffMode('off')}
            >
              Diff Off
            </button>
            <button
              type="button"
              className="sg-btn"
              aria-pressed={diffMode === 'working'}
              onClick={() => onSetDiffMode('working')}
              title="Compare working tree against HEAD"
            >
              vs HEAD
            </button>
            <button
              type="button"
              className="sg-btn"
              aria-pressed={diffMode === 'branch'}
              onClick={() => onSetDiffMode('branch')}
              title="Compare current workspace against main branch"
            >
              vs main
            </button>

            {diffMode !== 'off' && (
              <button
                type="button"
                className="sg-btn"
                aria-pressed={changedOnly}
                onClick={onToggleChangedOnly}
                title="Filter canvas to architecturally changed nodes"
              >
                Changed Only
                {totalDiff > 0 && (
                  <span className="sg-diff-pill">
                    {diffCounts.added > 0 && <span className="sg-diff-added">+{diffCounts.added}</span>}
                    {diffCounts.modified > 0 && (
                      <span className="sg-diff-modified">~{diffCounts.modified}</span>
                    )}
                    {diffCounts.removed > 0 && (
                      <span className="sg-diff-removed">-{diffCounts.removed}</span>
                    )}
                  </span>
                )}
              </button>
            )}
          </div>
        </>
      )}

      <span role="separator" aria-orientation="vertical" className="sg-separator" />

      {/* Actions */}
      <div role="group" aria-label="Search and sync" className="sg-toolbar-group">
        <button
          type="button"
          className="sg-btn"
          aria-pressed={glassLabOpen}
          onClick={onToggleGlassLab}
          title="Tune WebGL2 Liquid Glass optics and Focal Mitosis springs"
        >
          <Sliders size={13} aria-hidden="true" />
          Glass Lab
        </button>
        <button
          type="button"
          className="sg-btn"
          onClick={onOpenSearch}
          aria-label="Search nodes (Ctrl+K)"
          title="Search nodes (Ctrl+K)"
        >
          <Search size={13} aria-hidden="true" />
          Search
        </button>
        {!readOnly && (
          <button
            type="button"
            className="sg-btn"
            onClick={onRefresh}
            aria-label="Refresh system graph"
            title={connected ? 'Connected to SysGraph daemon — click to refresh' : 'Reconnecting...'}
          >
            <RefreshCw size={13} aria-hidden="true" />
          </button>
        )}
      </div>
    </div>
  );
}
