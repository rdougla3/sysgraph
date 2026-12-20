export interface IndexedNodeBox {
  id: string;
  parentId?: string;
  depth: number;
  tier?: number;
  /** Effective Z-elevation plane (incorporating ancestor lift so child cards stay clickable above parent glass) */
  effectiveZ: number;
  isExpanded: boolean;
  hasChildren: boolean;
  worldX: number;
  worldY: number;
  width: number;
  height: number;
}

export interface SpatialHitResult {
  nodeId: string;
  box: IndexedNodeBox;
  hitArea: 'body' | 'menu_button';
}

const CELL_SIZE = 320;

export class SpatialHitIndex {
  private cells = new Map<string, IndexedNodeBox[]>();
  private byId = new Map<string, IndexedNodeBox>();

  rebuild(boxes: ReadonlyArray<IndexedNodeBox>): void {
    this.cells.clear();
    this.byId.clear();

    for (const box of boxes) {
      this.byId.set(box.id, box);
      const minCX = Math.floor(box.worldX / CELL_SIZE);
      const maxCX = Math.floor((box.worldX + box.width) / CELL_SIZE);
      const minCY = Math.floor(box.worldY / CELL_SIZE);
      const maxCY = Math.floor((box.worldY + box.height) / CELL_SIZE);

      for (let cx = minCX; cx <= maxCX; cx++) {
        for (let cy = minCY; cy <= maxCY; cy++) {
          const key = `${cx},${cy}`;
          const bucket = this.cells.get(key);
          if (bucket) bucket.push(box);
          else this.cells.set(key, [box]);
        }
      }
    }
  }

  getBox(id: string): IndexedNodeBox | undefined {
    return this.byId.get(id);
  }

  getAllBoxes(): IterableIterator<IndexedNodeBox> {
    return this.byId.values();
  }

  hitTestPoint(worldX: number, worldY: number, zoom: number): SpatialHitResult | null {
    const cx = Math.floor(worldX / CELL_SIZE);
    const cy = Math.floor(worldY / CELL_SIZE);
    const bucket = this.cells.get(`${cx},${cy}`);
    if (!bucket || bucket.length === 0) return null;

    let best: IndexedNodeBox | null = null;
    for (const box of bucket) {
      if (
        worldX >= box.worldX &&
        worldX <= box.worldX + box.width &&
        worldY >= box.worldY &&
        worldY <= box.worldY + box.height
      ) {
        if (!best) {
          best = box;
          continue;
        }
        // Higher effective Z wins first; within the same Z family, deeper nested children win over parent containers!
        if (Math.abs(box.effectiveZ - best.effectiveZ) > 0.08) {
          if (box.effectiveZ > best.effectiveZ) best = box;
        } else if (box.depth > best.depth) {
          best = box;
        }
      }
    }

    if (!best) return null;

    // Check top-right `⋯` action button hit zone when card is large enough on screen (>= 90px wide)
    const screenW = best.width * zoom;
    if (screenW >= 90) {
      const btnSize = 26;
      const btnX = best.worldX + best.width - 34;
      const btnY = best.worldY + 8;
      if (
        worldX >= btnX &&
        worldX <= btnX + btnSize &&
        worldY >= btnY &&
        worldY <= btnY + btnSize
      ) {
        return { nodeId: best.id, box: best, hitArea: 'menu_button' };
      }
    }

    return { nodeId: best.id, box: best, hitArea: 'body' };
  }
}
