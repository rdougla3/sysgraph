import { Sparkles, X } from 'lucide-react';
import type { ActiveHighlight } from '@sysgraph/schema';

export interface HighlightBannerProps {
  highlight: ActiveHighlight | null;
  blastRadiusLabel?: string | null;
  onFocusNode: (nodeId: string) => void;
  onClear: () => void;
}

export function HighlightBanner({
  highlight,
  blastRadiusLabel,
  onFocusNode,
  onClear,
}: HighlightBannerProps) {
  if (!highlight && !blastRadiusLabel) return null;

  return (
    <div className="sg-highlight-banner" role="region" aria-label="Active graph spotlight">
      <Sparkles size={15} aria-hidden="true" style={{ color: 'var(--sg-highlight)' }} />

      {highlight ? (
        <>
          <div style={{ fontSize: 12.5, fontWeight: 650 }}>
            {highlight.title}
            {highlight.summary && (
              <span style={{ fontWeight: 400, color: 'var(--sg-text-muted)', marginInlineStart: 8 }}>
                {highlight.summary}
              </span>
            )}
          </div>

          <div className="sg-highlight-steps">
            {highlight.steps.map((step, idx) => (
              <button
                key={`${step.nodeId}-${idx}`}
                type="button"
                className="sg-step-pill"
                onClick={() => onFocusNode(step.nodeId)}
                title={step.description ?? step.nodeId}
              >
                <span>#{idx + 1}</span>
                <span>{step.label ?? step.nodeId.split(':').pop()}</span>
              </button>
            ))}
          </div>
        </>
      ) : (
        <div style={{ fontSize: 12.5, fontWeight: 600, flex: 1 }}>
          2-Hop Blast Radius Spotlight: {blastRadiusLabel}
        </div>
      )}

      <button
        type="button"
        className="sg-btn"
        onClick={onClear}
        aria-label="Clear spotlight highlight"
      >
        <X size={13} aria-hidden="true" />
        Clear
      </button>
    </div>
  );
}
