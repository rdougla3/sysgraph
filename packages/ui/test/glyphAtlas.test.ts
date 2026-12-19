import { describe, expect, it } from 'vitest';
import { computeSdfFromAlpha } from '../src/webgl/glyphAtlas.js';

describe('@sysgraph/ui exact Euclidean Signed Distance Field generator', () => {
  it('computes inside (>128), contour (~128), and outside (<128) distance values monotonically', () => {
    const w = 32;
    const h = 32;
    const alpha = new Uint8Array(w * h);

    // Solid 12x12 square centered at [10..21, 10..21]
    for (let y = 10; y < 22; y++) {
      for (let x = 10; x < 22; x++) {
        alpha[y * w + x] = 255;
      }
    }

    const sdf = computeSdfFromAlpha(alpha, w, h, 6);

    // Deep interior pixel (16, 16) is well above 128
    const centerVal = sdf[16 * w + 16]!;
    expect(centerVal).toBeGreaterThan(200);

    // Far exterior pixel (1, 1) is saturated at 0
    const farOutsideVal = sdf[1 * w + 1]!;
    expect(farOutsideVal).toBe(0);

    // Boundary transition across x = 8 (outside) -> x = 9 (just outside) -> x = 10 (just inside) -> x = 12 (inside)
    const dOut2 = sdf[16 * w + 8]!;
    const dOut1 = sdf[16 * w + 9]!;
    const dIn1 = sdf[16 * w + 10]!;
    const dIn3 = sdf[16 * w + 12]!;

    expect(dOut2).toBeLessThan(dOut1);
    expect(dOut1).toBeLessThan(128);
    expect(dIn1).toBeGreaterThanOrEqual(128);
    expect(dIn3).toBeGreaterThan(dIn1);
  });
});
