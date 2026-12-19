import { describe, expect, it } from 'vitest';
import { SpatialHitIndex, type IndexedNodeBox } from '../src/webgl/spatialIndex.js';

describe('@sysgraph/ui SpatialHitIndex Z-elevation & nested hit-testing', () => {
  it('prioritizes higher Z-elevation glass containers and nested child cards inside elevated parents', () => {
    const index = new SpatialHitIndex();
    const boxes: IndexedNodeBox[] = [
      {
        id: 'parent-glass',
        depth: 0,
        effectiveZ: 2.0, // Selected elevated glass container
        isExpanded: true,
        hasChildren: true,
        worldX: 100,
        worldY: 100,
        width: 500,
        height: 360,
      },
      {
        id: 'child-inside-glass',
        parentId: 'parent-glass',
        depth: 1,
        effectiveZ: 3.1, // Foreground crisp child card above parent glass
        isExpanded: false,
        hasChildren: false,
        worldX: 160,
        worldY: 170,
        width: 240,
        height: 94,
      },
      {
        id: 'background-card-underneath',
        depth: 0,
        effectiveZ: 0.0, // Baseline card overlapping parent-glass
        isExpanded: false,
        hasChildren: false,
        worldX: 80,
        worldY: 80,
        width: 200,
        height: 120,
      },
    ];
    index.rebuild(boxes);

    // Overlap between elevated parent-glass (Z=2.0) and baseline background-card-underneath (Z=0.0) -> parent-glass wins!
    const overlapHit = index.hitTestPoint(130, 130, 1.0);
    expect(overlapHit?.nodeId).toBe('parent-glass');
    expect(overlapHit?.hitArea).toBe('body');

    // Inside child card nested inside parent-glass -> child-inside-glass wins!
    const childHit = index.hitTestPoint(220, 205, 1.0);
    expect(childHit?.nodeId).toBe('child-inside-glass');
    expect(childHit?.hitArea).toBe('body');

    // Top-right `⋯` action button hit area on child card (btnX = 160 + 240 - 34 = 366..392, btnY = 178..204)
    const menuBtnHit = index.hitTestPoint(378, 190, 1.0);
    expect(menuBtnHit?.nodeId).toBe('child-inside-glass');
    expect(menuBtnHit?.hitArea).toBe('menu_button');

    // When zoomed far out (screenW = 240 * 0.25 = 60px < 90px), menu button hit zone falls back cleanly to card body
    const zoomedOutHit = index.hitTestPoint(378, 190, 0.25);
    expect(zoomedOutHit?.nodeId).toBe('child-inside-glass');
    expect(zoomedOutHit?.hitArea).toBe('body');
  });
});
