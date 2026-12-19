import { useEffect, useRef } from 'react';
import {
  Copy,
  ExternalLink,
  Maximize2,
  Minimize2,
  Radar,
  ZoomIn,
} from 'lucide-react';
import type { GraphNode } from '@sysgraph/schema';

export interface ContextMenuState {
  node: GraphNode;
  hasChildren: boolean;
  isExpandedInPlace: boolean;
  x: number;
  y: number;
}

export interface ContextMenuProps {
  menu: ContextMenuState | null;
  onClose: () => void;
  onDrillDown: (nodeId: string) => void;
  onToggleExpandInPlace: (nodeId: string) => void;
  onCopyMcpRef: (node: GraphNode) => void;
  onShowBlastRadius: (nodeId: string) => void;
  onOpenFile: (node: GraphNode) => void;
}

export function ContextMenu({
  menu,
  onClose,
  onDrillDown,
  onToggleExpandInPlace,
  onCopyMcpRef,
  onShowBlastRadius,
  onOpenFile,
}: ContextMenuProps) {
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!menu) return;
    const firstBtn = menuRef.current?.querySelector<HTMLButtonElement>('button');
    firstBtn?.focus();

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    const onPointerDown = (e: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('pointerdown', onPointerDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('pointerdown', onPointerDown);
    };
  }, [menu, onClose]);

  if (!menu) return null;

  const clampedX =
    typeof window !== 'undefined' ? Math.min(menu.x, window.innerWidth - 235) : menu.x;
  const clampedY =
    typeof window !== 'undefined' ? Math.min(menu.y, window.innerHeight - 220) : menu.y;

  return (
    <div
      ref={menuRef}
      className="sg-context-menu"
      role="menu"
      aria-label={`Actions for ${menu.node.label}`}
      style={{ left: Math.max(8, clampedX), top: Math.max(8, clampedY) }}
    >
      {menu.hasChildren && (
        <>
          <button
            type="button"
            role="menuitem"
            className="sg-context-item"
            onClick={() => {
              onDrillDown(menu.node.id);
              onClose();
            }}
          >
            <ZoomIn size={14} aria-hidden="true" />
            Drill down into {menu.node.label}
          </button>

          <button
            type="button"
            role="menuitem"
            className="sg-context-item"
            onClick={() => {
              onToggleExpandInPlace(menu.node.id);
              onClose();
            }}
          >
            {menu.isExpandedInPlace ? (
              <>
                <Minimize2 size={14} aria-hidden="true" />
                Collapse in-place
              </>
            ) : (
              <>
                <Maximize2 size={14} aria-hidden="true" />
                Expand in-place
              </>
            )}
          </button>
        </>
      )}

      <button
        type="button"
        role="menuitem"
        className="sg-context-item"
        onClick={() => {
          onCopyMcpRef(menu.node);
          onClose();
        }}
      >
        <Copy size={14} aria-hidden="true" />
        Copy MCP Reference
      </button>

      <button
        type="button"
        role="menuitem"
        className="sg-context-item"
        onClick={() => {
          onShowBlastRadius(menu.node.id);
          onClose();
        }}
      >
        <Radar size={14} aria-hidden="true" />
        Spotlight 2-Hop Blast Radius
      </button>

      {menu.node.sourceLocation?.filePath && (
        <button
          type="button"
          role="menuitem"
          className="sg-context-item"
          onClick={() => {
            onOpenFile(menu.node);
            onClose();
          }}
        >
          <ExternalLink size={14} aria-hidden="true" />
          Open Source File
        </button>
      )}
    </div>
  );
}
