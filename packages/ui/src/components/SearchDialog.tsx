import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { GraphNode } from '@sysgraph/schema';

export interface SearchDialogProps {
  open: boolean;
  nodes: GraphNode[];
  onClose: () => void;
  onSelectNode: (node: GraphNode) => void;
}

export function SearchDialog({ open, nodes, onClose, onSelectNode }: SearchDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const titleId = useId();
  const [query, setQuery] = useState('');

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (open && !dialog.open) {
      setQuery('');
      dialog.showModal();
      inputRef.current?.focus();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  // Modern Web Guidance light-dismiss fallback where native <dialog closedby="any"> is absent
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || 'closedBy' in HTMLDialogElement.prototype) return;

    const isOutside = (e: PointerEvent) => {
      const r = dialog.getBoundingClientRect();
      return (
        e.clientX < r.left ||
        e.clientX > r.right ||
        e.clientY < r.top ||
        e.clientY > r.bottom
      );
    };

    let pressedOutside = false;
    const onDown = (e: PointerEvent) => {
      pressedOutside = isOutside(e);
    };
    const onUp = (e: PointerEvent) => {
      if (pressedOutside && isOutside(e)) {
        dialog.close();
      }
    };

    dialog.addEventListener('pointerdown', onDown);
    dialog.addEventListener('pointerup', onUp);
    return () => {
      dialog.removeEventListener('pointerdown', onDown);
      dialog.removeEventListener('pointerup', onUp);
    };
  }, []);

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    const sorted = [...nodes].sort((a, b) => a.tier - b.tier || a.label.localeCompare(b.label));
    if (!q) return sorted.slice(0, 40);
    return sorted
      .filter(
        (n) =>
          n.label.toLowerCase().includes(q) ||
          n.id.toLowerCase().includes(q) ||
          (n.summary?.toLowerCase().includes(q) ?? false) ||
          (n.sourceLocation?.filePath.toLowerCase().includes(q) ?? false),
      )
      .slice(0, 50);
  }, [nodes, query]);

  return (
    <dialog
      ref={dialogRef}
      className="sg-search-dialog"
      aria-labelledby={titleId}
      {...({ closedby: 'any' } as Record<string, string>)}
      onClose={() => {
        if (dialogRef.current) dialogRef.current.returnValue = '';
        onClose();
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '10px 14px 6px',
        }}
      >
        <h1 id={titleId} style={{ margin: 0, fontSize: 13, fontWeight: 650 }}>
          Jump to Infrastructure, Service, Module, or File
        </h1>
        <form method="dialog">
          <button type="submit" value="cancel" className="sg-btn">
            Esc
          </button>
        </form>
      </div>

      <input
        ref={inputRef}
        type="search"
        className="sg-search-input"
        placeholder="Search by service, worker, database, package, or file path..."
        aria-label="Search architecture nodes"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing && matches[0]) {
            e.preventDefault();
            onSelectNode(matches[0]);
            dialogRef.current?.close();
          }
        }}
      />

      <ul className="sg-search-results">
        {matches.map((n) => (
          <li key={n.id}>
            <button
              type="button"
              className="sg-context-item"
              style={{ justifyContent: 'space-between' }}
              onClick={() => {
                onSelectNode(n);
                dialogRef.current?.close();
              }}
            >
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                <strong>{n.label}</strong>
                {n.sourceLocation?.filePath && (
                  <span style={{ color: 'var(--sg-text-muted)', marginInlineStart: 8, fontSize: 11 }}>
                    {n.sourceLocation.filePath}
                  </span>
                )}
              </span>
              <span className="sg-badge">{n.subkind ?? n.kind}</span>
            </button>
          </li>
        ))}
        {matches.length === 0 && (
          <li style={{ padding: 16, textAlign: 'center', color: 'var(--sg-text-muted)', fontSize: 12 }}>
            No matching nodes found
          </li>
        )}
      </ul>
    </dialog>
  );
}
