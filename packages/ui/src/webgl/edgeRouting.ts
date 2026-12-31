import type { EdgeKind } from '@sysgraph/schema';
import type { SceneEdgeLayout } from '../layout/elkLayout.js';

export interface EdgeRouteNodeBox {
  worldX: number;
  worldY: number;
  width: number;
  height: number;
  isAbsorbingGhost?: boolean;
  layout: {
    id: string;
    parentId?: string;
    projected: {
      isExpandedContainer: boolean;
    };
  };
}

export interface PlannedEdgeLabel {
  text: string;
  cx: number;
  cy: number;
  textW: number;
  pillW: number;
  pillH: number;
  fontSize: number;
}

export interface CubicBezierSegment {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  x3: number;
  y3: number;
  /** Packed `arcOffsetPx * 4 + capMask` for BEZIER_EDGE_VERT `a_style.z` (0 for single-segment edges) */
  capAndArcMeta: number;
}

export interface PlannedEdgeRoute {
  edgeId: string;
  isBackwardLoop: boolean;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  segments: CubicBezierSegment[];
  label?: PlannedEdgeLabel;
}

export interface PlanEdgeRoutesOptions {
  edges: ReadonlyArray<SceneEdgeLayout>;
  nodeById: ReadonlyMap<string, EdgeRouteNodeBox>;
  emphasizedEdgeIds: ReadonlySet<string>;
  dimmedEdgeIds?: ReadonlySet<string>;
  zoom?: number;
  showLabels: boolean;
  measureLabelWidth: (text: string, fontSize: number) => number;
}

const EDGE_KIND_ORDER: Record<EdgeKind, number> = {
  imports: 0,
  injects: 1,
  calls: 2,
  routes_to: 3,
  connects_to: 4,
  deploys_to: 5,
  triggers: 6,
  contains: 7,
};

const LABEL_FONT_SIZE = 9.5;
const LABEL_PILL_PAD_X = 12;
const LABEL_PILL_HEIGHT = 17;
const PILL_GAP_X = 6;
const PILL_GAP_Y = 5;
const CORRIDOR_MARGIN_PX = 5;
/** Minimum vertical diameter (2 * R) on U-turns so bend radius R >= 32px */
const MIN_UTURN_DIAMETER = 64;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function approxSegScreenArcPx(s: Omit<CubicBezierSegment, 'capAndArcMeta'>, zoom: number): number {
  const chord = Math.hypot(s.x3 - s.x0, s.y3 - s.y0);
  const poly =
    Math.hypot(s.x1 - s.x0, s.y1 - s.y0) +
    Math.hypot(s.x2 - s.x1, s.y2 - s.y1) +
    Math.hypot(s.x3 - s.x2, s.y3 - s.y2);
  return 0.5 * (chord + poly) * zoom;
}

function packCapAndArcMeta(capMask: 0 | 1 | 2 | 3, arcOffsetScreenPx: number): number {
  return Math.max(0, Math.round(arcOffsetScreenPx)) * 4 + capMask;
}

interface WorkingEdgeEntry {
  edge: SceneEdgeLayout;
  nFrom: EdgeRouteNodeBox;
  nTo: EdgeRouteNodeBox;
  isBackwardLoop: boolean;
  fwdParallelCount: number;
  fwdLaneSign: number;
  backwardPairRank: number;
  /** Fixed single right-center outgoing port & single left-center incoming port */
  x0: number;
  y0: number;
  x3: number;
  y3: number;
  // Forward single-cubic interior control points
  fx1: number;
  fy1: number;
  fx2: number;
  fy2: number;
  handleSpan: number;
  // Backward 3-segment soft U-turn return channel
  loopY: number;
  loopDir: 1 | -1 | 0;
  corridorStart: number;
  corridorEnd: number;
  hasDirectCorridor: boolean;
}

interface WorkingPill {
  entry: WorkingEdgeEntry;
  edgeId: string;
  text: string;
  textW: number;
  w: number;
  h: number;
  anchorX: number;
  anchorY: number;
  cx: number;
  cy: number;
}

/**
 * Plans edge curves and de-conflicted label pills while keeping EVERY node's connection points
 * strictly fixed at a single right-center outgoing port and a single left-center incoming port.
 */
export function planEdgeRoutesAndLabels(
  opts: PlanEdgeRoutesOptions,
): Map<string, PlannedEdgeRoute> {
  const {
    edges,
    nodeById,
    emphasizedEdgeIds,
    dimmedEdgeIds,
    zoom = 1,
    showLabels,
    measureLabelWidth,
  } = opts;

  const out = new Map<string, PlannedEdgeRoute>();
  if (edges.length === 0) return out;

  const compactCards: EdgeRouteNodeBox[] = [];
  for (const n of nodeById.values()) {
    if (!n.isAbsorbingGhost && !n.layout.projected.isExpandedContainer) {
      compactCards.push(n);
    }
  }

  const entries: WorkingEdgeEntry[] = [];
  const forwardByDirectedPair = new Map<string, WorkingEdgeEntry[]>();
  const backwardByUnorderedPair = new Map<string, WorkingEdgeEntry[]>();

  for (const edge of edges) {
    const nFrom = nodeById.get(edge.from);
    const nTo = nodeById.get(edge.to);
    if (!nFrom || !nTo || edge.from === edge.to) continue;

    const isForeground = emphasizedEdgeIds.has(edge.id);
    const tuckFrom = isForeground ? 0 : Math.min(2.5, nFrom.width * 0.1);
    const tuckTo = isForeground ? 0 : Math.min(2.5, nTo.width * 0.1);

    // Strictly single right-center port -> single left-center port (never moved or split!)
    const x0 = nFrom.worldX + nFrom.width - tuckFrom;
    const y0 = nFrom.worldY + nFrom.height * 0.5;
    const x3 = nTo.worldX + tuckTo;
    const y3 = nTo.worldY + nTo.height * 0.5;
    const isBackwardLoop = x3 <= x0 + 16;

    const entry: WorkingEdgeEntry = {
      edge,
      nFrom,
      nTo,
      isBackwardLoop,
      fwdParallelCount: 1,
      fwdLaneSign: 0,
      backwardPairRank: 0,
      x0,
      y0,
      x3,
      y3,
      fx1: 0,
      fy1: 0,
      fx2: 0,
      fy2: 0,
      handleSpan: 0,
      loopY: 0,
      loopDir: 1,
      corridorStart: 0,
      corridorEnd: 0,
      hasDirectCorridor: false,
    };
    entries.push(entry);

    if (!isBackwardLoop) {
      const dKey = `${edge.from}->${edge.to}`;
      const list = forwardByDirectedPair.get(dKey);
      if (list) list.push(entry);
      else forwardByDirectedPair.set(dKey, [entry]);
    } else {
      const u = edge.from < edge.to ? edge.from : edge.to;
      const v = edge.from < edge.to ? edge.to : edge.from;
      const uKey = `${u}|${v}`;
      const list = backwardByUnorderedPair.get(uKey);
      if (list) list.push(entry);
      else backwardByUnorderedPair.set(uKey, [entry]);
    }
  }

  for (const group of forwardByDirectedPair.values()) {
    if (group.length > 1) {
      group.sort(
        (a, b) =>
          (EDGE_KIND_ORDER[a.edge.kind] ?? 99) - (EDGE_KIND_ORDER[b.edge.kind] ?? 99) ||
          a.edge.id.localeCompare(b.edge.id),
      );
      const k = group.length;
      for (let i = 0; i < k; i++) {
        group[i]!.fwdParallelCount = k;
        group[i]!.fwdLaneSign = i - (k - 1) * 0.5;
      }
    }
  }

  for (const group of backwardByUnorderedPair.values()) {
    group.sort(
      (a, b) =>
        (EDGE_KIND_ORDER[a.edge.kind] ?? 99) - (EDGE_KIND_ORDER[b.edge.kind] ?? 99) ||
        a.edge.id.localeCompare(b.edge.id),
    );
    for (let i = 0; i < group.length; i++) {
      group[i]!.backwardPairRank = i;
    }
  }

  // 1. Compute curve geometry & initial pill anchors
  const pills: WorkingPill[] = [];

  for (const entry of entries) {
    const { edge, nFrom, nTo, x0, y0, x3, y3 } = entry;

    if (!entry.isBackwardLoop) {
      const dx = x3 - x0;
      const handleOffset = Math.max(38, Math.min(dx * 0.48, 220));

      // Keep single forward edge 100% identical to classic Bezier; bow ONLY interior handles if multiple parallel edges share (x0,y0)->(x3,y3)
      let bowY = 0;
      if (entry.fwdParallelCount > 1) {
        const midStep = showLabels ? 24 : 16;
        const bowStep = Math.min((midStep * 4) / 3, handleOffset * 0.45);
        bowY = entry.fwdLaneSign * bowStep;
      }

      entry.fx1 = x0 + handleOffset;
      entry.fy1 = y0 + bowY;
      entry.fx2 = x3 - handleOffset;
      entry.fy2 = y3 + bowY;
      entry.handleSpan = handleOffset;
      entry.corridorStart = nFrom.worldX + nFrom.width;
      entry.corridorEnd = nTo.worldX;
      entry.hasDirectCorridor = entry.corridorEnd > entry.corridorStart;
    } else {
      const fromT = nFrom.worldY;
      const fromB = fromT + nFrom.height;
      const toT = nTo.worldY;
      const toB = toT + nTo.height;

      const gapFromAboveTo = toT - fromB;
      const gapToAboveFrom = fromT - toB;

      if (gapFromAboveTo >= 24) {
        entry.loopDir = 0;
        entry.loopY = 0.5 * (fromB + toT) + entry.backwardPairRank * 22;
      } else if (gapToAboveFrom >= 24) {
        entry.loopDir = 0;
        entry.loopY = 0.5 * (toB + fromT) - entry.backwardPairRank * 22;
      } else {
        const pairTop = Math.min(fromT, toT);
        const pairBottom = Math.max(fromB, toB);
        const minSpanX = Math.min(nTo.worldX, nFrom.worldX) - 20;
        const maxSpanX = Math.max(nFrom.worldX + nFrom.width, nTo.worldX + nTo.width) + 20;

        let nearestBelowTop = Infinity;
        let nearestAboveBottom = -Infinity;
        for (const obs of compactCards) {
          const oid = obs.layout.id;
          if (oid === edge.from || oid === edge.to) continue;
          if (obs.worldX + obs.width < minSpanX || obs.worldX > maxSpanX) continue;
          if (obs.worldY >= pairBottom - 4 && obs.worldY < nearestBelowTop) {
            nearestBelowTop = obs.worldY;
          }
          const obsB = obs.worldY + obs.height;
          if (obsB <= pairTop + 4 && obsB > nearestAboveBottom) {
            nearestAboveBottom = obsB;
          }
        }

        const availBelow = Number.isFinite(nearestBelowTop) ? nearestBelowTop - pairBottom : 140;
        const availAbove = Number.isFinite(nearestAboveBottom) ? pairTop - nearestAboveBottom : 140;

        if (availAbove > availBelow + 32 && availBelow < 24) {
          entry.loopDir = -1;
          const margin =
            Number.isFinite(nearestAboveBottom) && availAbove >= 16
              ? clamp(availAbove * 0.5, 14, 34)
              : 24;
          entry.loopY = Math.min(
            pairTop - margin - entry.backwardPairRank * 22,
            Math.min(y0, y3) - MIN_UTURN_DIAMETER,
          );
        } else {
          entry.loopDir = 1;
          const margin =
            Number.isFinite(nearestBelowTop) && availBelow >= 16
              ? clamp(availBelow * 0.5, 14, 34)
              : 24;
          entry.loopY = Math.max(
            pairBottom + margin + entry.backwardPairRank * 22,
            Math.max(y0, y3) + MIN_UTURN_DIAMETER,
          );
        }
      }

      const toRight = nTo.worldX + nTo.width;
      const fromLeft = nFrom.worldX;
      if (fromLeft > toRight + 16) {
        entry.corridorStart = toRight;
        entry.corridorEnd = fromLeft;
        entry.hasDirectCorridor = true;
      } else {
        entry.corridorStart = Math.min(x3, x0);
        entry.corridorEnd = Math.max(x3, x0);
        entry.hasDirectCorridor = false;
      }
    }

    if (showLabels && edge.label && !dimmedEdgeIds?.has(edge.id)) {
      const textW = measureLabelWidth(edge.label, LABEL_FONT_SIZE);
      const pillW = textW + LABEL_PILL_PAD_X;
      const pillH = LABEL_PILL_HEIGHT;

      let cx: number;
      let cy: number;
      if (!entry.isBackwardLoop) {
        cx = 0.125 * x0 + 0.375 * entry.fx1 + 0.375 * entry.fx2 + 0.125 * x3;
        cy = 0.125 * y0 + 0.375 * entry.fy1 + 0.375 * entry.fy2 + 0.125 * y3;
      } else {
        cx = entry.hasDirectCorridor
          ? 0.5 * (entry.corridorStart + entry.corridorEnd)
          : 0.5 * (x0 + x3);
        cy = entry.loopY;
      }

      if (entry.hasDirectCorridor) {
        const corrW = entry.corridorEnd - entry.corridorStart;
        if (corrW >= pillW + CORRIDOR_MARGIN_PX * 2) {
          cx = clamp(
            cx,
            entry.corridorStart + pillW * 0.5 + CORRIDOR_MARGIN_PX,
            entry.corridorEnd - pillW * 0.5 - CORRIDOR_MARGIN_PX,
          );
        } else {
          cx = 0.5 * (entry.corridorStart + entry.corridorEnd);
        }
      }

      pills.push({
        entry,
        edgeId: edge.id,
        text: edge.label,
        textW,
        w: pillW,
        h: pillH,
        anchorX: cx,
        anchorY: cy,
        cx,
        cy,
      });
    }
  }

  // 2. Deterministic 2D label deconfliction (pill-vs-pill and pill-vs-card)
  if (pills.length > 0) {
    pills.sort((a, b) => {
      const ay = Math.round(a.anchorY * 10);
      const by = Math.round(b.anchorY * 10);
      if (ay !== by) return ay - by;
      const ax = Math.round(a.anchorX * 10);
      const bx = Math.round(b.anchorX * 10);
      if (ax !== bx) return ax - bx;
      return a.edgeId.localeCompare(b.edgeId);
    });

    for (let iter = 0; iter < 10; iter++) {
      let moved = false;

      // 2a. Pill-vs-Pill separation
      for (let i = 0; i < pills.length; i++) {
        const a = pills[i]!;
        for (let j = i + 1; j < pills.length; j++) {
          const b = pills[j]!;
          const dx = b.cx - a.cx;
          const dy = b.cy - a.cy;
          const overlapX = (a.w + b.w) * 0.5 + PILL_GAP_X - Math.abs(dx);
          if (overlapX <= 0) continue;
          const overlapY = (a.h + b.h) * 0.5 + PILL_GAP_Y - Math.abs(dy);
          if (overlapY <= 0) continue;

          moved = true;
          const signY =
            Math.abs(dy) > 0.05
              ? dy > 0
                ? 1
                : -1
              : a.anchorY !== b.anchorY
                ? a.anchorY < b.anchorY
                  ? 1
                  : -1
                : a.edgeId < b.edgeId
                  ? 1
                  : -1;
          const pushY = overlapY * 0.52;
          a.cy -= signY * pushY;
          b.cy += signY * pushY;
        }
      }

      // 2b. Corridor clamp & compact-card vertical clearance
      for (const p of pills) {
        const e = p.entry;
        if (e.hasDirectCorridor) {
          const corrW = e.corridorEnd - e.corridorStart;
          if (corrW >= p.w + CORRIDOR_MARGIN_PX * 2) {
            p.cx = clamp(
              p.cx,
              e.corridorStart + p.w * 0.5 + CORRIDOR_MARGIN_PX,
              e.corridorEnd - p.w * 0.5 - CORRIDOR_MARGIN_PX,
            );
          } else {
            p.cx = 0.5 * (e.corridorStart + e.corridorEnd);
          }
        }

        for (const card of compactCards) {
          const cardCx = card.worldX + card.width * 0.5;
          const cardCy = card.worldY + card.height * 0.5;
          const ox = (p.w + card.width) * 0.5 + 3 - Math.abs(p.cx - cardCx);
          if (ox <= 0) continue;
          const oy = (p.h + card.height) * 0.5 + 3 - Math.abs(p.cy - cardCy);
          if (oy <= 0) continue;

          moved = true;
          const pushAbove = card.worldY - p.h * 0.5 - 3;
          const pushBelow = card.worldY + card.height + p.h * 0.5 + 3;
          p.cy =
            Math.abs(p.cy - pushAbove) <= Math.abs(pushBelow - p.cy)
              ? pushAbove
              : pushBelow;
        }
      }

      if (!moved) break;
    }
  }

  // 3. Thread interior control handles toward de-collided pill centers (keeping (x0,y0) and (x3,y3) strictly untouched!)
  const pillByEdgeId = new Map<string, WorkingPill>();
  for (const p of pills) {
    pillByEdgeId.set(p.edgeId, p);
    const e = p.entry;
    if (!e.isBackwardLoop) {
      const curMidY = 0.125 * e.y0 + 0.375 * e.fy1 + 0.375 * e.fy2 + 0.125 * e.y3;
      const deltaY = p.cy - curMidY;
      if (Math.abs(deltaY) > 0.25) {
        const maxBowShift = Math.max(12, e.handleSpan * 0.5);
        const applied = clamp(deltaY, -maxBowShift, maxBowShift);
        const ctrlShift = (applied * 4) / 3;
        e.fy1 += ctrlShift;
        e.fy2 += ctrlShift;
      }
    } else {
      if (e.loopDir === 1) {
        e.loopY = Math.max(p.cy, Math.max(e.y0, e.y3) + MIN_UTURN_DIAMETER);
        p.cy = e.loopY;
      } else if (e.loopDir === -1) {
        e.loopY = Math.min(p.cy, Math.min(e.y0, e.y3) - MIN_UTURN_DIAMETER);
        p.cy = e.loopY;
      } else {
        e.loopY = p.cy;
      }
    }
  }

  // 4. Emit final single-segment or 3-segment G^1 Bezier curves
  for (const entry of entries) {
    const pill = pillByEdgeId.get(entry.edge.id);

    if (!entry.isBackwardLoop) {
      const seg: CubicBezierSegment = {
        x0: entry.x0,
        y0: entry.y0,
        x1: entry.fx1,
        y1: entry.fy1,
        x2: entry.fx2,
        y2: entry.fy2,
        x3: entry.x3,
        y3: entry.y3,
        capAndArcMeta: 0,
      };
      out.set(entry.edge.id, {
        edgeId: entry.edge.id,
        isBackwardLoop: false,
        minX: Math.min(seg.x0, seg.x1, seg.x2, seg.x3),
        maxX: Math.max(seg.x0, seg.x1, seg.x2, seg.x3),
        minY: Math.min(seg.y0, seg.y1, seg.y2, seg.y3),
        maxY: Math.max(seg.y0, seg.y1, seg.y2, seg.y3),
        segments: [seg],
        label: pill
          ? {
              text: pill.text,
              cx: pill.cx,
              cy: pill.cy,
              textW: pill.textW,
              pillW: pill.w,
              pillH: pill.h,
              fontSize: LABEL_FONT_SIZE,
            }
          : undefined,
      });
    } else {
      const { x0, y0, x3, y3, loopY } = entry;
      const diamRight = Math.max(40, Math.abs(loopY - y0));
      const diamLeft = Math.max(40, Math.abs(loopY - y3));
      const bulgeRight = clamp(diamRight * 0.67, 38, 96);
      const bulgeLeft = clamp(diamLeft * 0.67, 38, 96);

      const turnRightEndX = Math.max(x0, x3);
      const turnLeftStartX = Math.min(x3, x0);
      const spanX = Math.max(0, turnRightEndX - turnLeftStartX);
      const midHandle = Math.max(8, spanX * 0.35);

      const seg0Base = {
        x0,
        y0,
        x1: x0 + bulgeRight,
        y1: y0,
        x2: turnRightEndX + bulgeRight,
        y2: loopY,
        x3: turnRightEndX,
        y3: loopY,
      };
      const seg1Base = {
        x0: turnRightEndX,
        y0: loopY,
        x1: turnRightEndX - midHandle,
        y1: loopY,
        x2: turnLeftStartX + midHandle,
        y2: loopY,
        x3: turnLeftStartX,
        y3: loopY,
      };
      const seg2Base = {
        x0: turnLeftStartX,
        y0: loopY,
        x1: turnLeftStartX - bulgeLeft,
        y1: loopY,
        x2: x3 - bulgeLeft,
        y2: y3,
        x3,
        y3,
      };

      const arc0 = approxSegScreenArcPx(seg0Base, zoom);
      const arc1 = approxSegScreenArcPx(seg1Base, zoom);

      const segments: CubicBezierSegment[] = [
        { ...seg0Base, capAndArcMeta: packCapAndArcMeta(2, 0) },
        { ...seg1Base, capAndArcMeta: packCapAndArcMeta(3, arc0) },
        { ...seg2Base, capAndArcMeta: packCapAndArcMeta(1, arc0 + arc1) },
      ];

      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      for (const s of segments) {
        minX = Math.min(minX, s.x0, s.x1, s.x2, s.x3);
        maxX = Math.max(maxX, s.x0, s.x1, s.x2, s.x3);
        minY = Math.min(minY, s.y0, s.y1, s.y2, s.y3);
        maxY = Math.max(maxY, s.y0, s.y1, s.y2, s.y3);
      }

      out.set(entry.edge.id, {
        edgeId: entry.edge.id,
        isBackwardLoop: true,
        minX,
        maxX,
        minY,
        maxY,
        segments,
        label: pill
          ? {
              text: pill.text,
              cx: pill.cx,
              cy: pill.cy,
              textW: pill.textW,
              pillW: pill.w,
              pillH: pill.h,
              fontSize: LABEL_FONT_SIZE,
            }
          : undefined,
      });
    }
  }

  return out;
}
