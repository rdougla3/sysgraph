import type { NodeKind } from '@sysgraph/schema';

const ATLAS_WIDTH = 2048;
const ATLAS_HEIGHT = 2048;
const BASE_FONT_PX = 42;
const SDF_RADIUS_PX = 7;
const GLYPH_PAD = 9;
const INF = 1e20;

export type FontWeightKey = 'regular' | 'bold';

export const ICON_GLYPH_BY_KIND: Record<NodeKind, string> = {
  deployment_target: '\uE000',
  pipeline: '\uE001',
  service: '\uE002',
  database: '\uE003',
  external_api: '\uE004',
  group: '\uE005',
  entrypoint: '\uE006',
  file: '\uE007',
};
export const MENU_DOTS_GLYPH = '\uE008';

export interface GlyphMetric {
  u0: number;
  v0: number;
  u1: number;
  v1: number;
  /** Glyph quad width/height normalized to 1.0 em (BASE_FONT_PX) */
  widthEm: number;
  heightEm: number;
  /** Offset from baseline-left in em units */
  offsetXEm: number;
  offsetYEm: number;
  /** Horizontal advance in em units */
  advanceEm: number;
}

export interface PositionedGlyphQuad {
  x: number;
  y: number;
  w: number;
  h: number;
  u0: number;
  v0: number;
  u1: number;
  v1: number;
}

/**
 * Exact 1D squared Euclidean Distance Transform (Felzenszwalb & Huttenlocher 2012).
 */
export function edt1d(
  grid: Float64Array,
  offset: number,
  stride: number,
  length: number,
  f: Float64Array,
  v: Int32Array,
  z: Float64Array,
): void {
  v[0] = 0;
  z[0] = -INF;
  z[1] = INF;
  for (let q = 0; q < length; q++) {
    f[q] = grid[offset + q * stride]!;
  }

  let k = 0;
  for (let q = 1; q < length; q++) {
    let s = 0;
    do {
      const r = v[k]!;
      s = (f[q]! - f[r]! + q * q - r * r) / (2 * q - 2 * r);
    } while (s <= z[k]! && --k >= 0);

    k++;
    v[k] = q;
    z[k] = s;
    z[k + 1] = INF;
  }

  k = 0;
  for (let q = 0; q < length; q++) {
    while (z[k + 1]! < q) k++;
    const r = v[k]!;
    const dx = q - r;
    grid[offset + q * stride] = f[r]! + dx * dx;
  }
}

export function edt2d(
  grid: Float64Array,
  width: number,
  height: number,
  f: Float64Array,
  v: Int32Array,
  z: Float64Array,
): void {
  for (let x = 0; x < width; x++) {
    edt1d(grid, x, width, height, f, v, z);
  }
  for (let y = 0; y < height; y++) {
    edt1d(grid, y * width, 1, width, f, v, z);
  }
}

/**
 * Convert a single-channel alpha mask (0..255) into a normalized 0..255 Signed Distance Field
 * where 128 (~0.5) lies directly on the contour, >128 is inside, and <128 is outside.
 */
export function computeSdfFromAlpha(
  alpha: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  radius = SDF_RADIUS_PX,
): Uint8Array {
  const len = width * height;
  const gridOuter = new Float64Array(len);
  const gridInner = new Float64Array(len);

  for (let i = 0; i < len; i++) {
    const a = alpha[i]! / 255;
    if (a === 1) {
      gridOuter[i] = 0;
      gridInner[i] = INF;
    } else if (a === 0) {
      gridOuter[i] = INF;
      gridInner[i] = 0;
    } else {
      const d = 0.5 - a;
      gridOuter[i] = d > 0 ? d * d : 0;
      gridInner[i] = d < 0 ? d * d : 0;
    }
  }

  const maxDim = Math.max(width, height);
  const f = new Float64Array(maxDim);
  const v = new Int32Array(maxDim);
  const z = new Float64Array(maxDim + 1);

  edt2d(gridOuter, width, height, f, v, z);
  edt2d(gridInner, width, height, f, v, z);

  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    const dist = Math.sqrt(gridOuter[i]!) - Math.sqrt(gridInner[i]!);
    const norm = Math.max(0, Math.min(1, 0.5 - dist / radius));
    out[i] = Math.round(norm * 255);
  }
  return out;
}

export class SdfGlyphAtlas {
  readonly width = ATLAS_WIDTH;
  readonly height = ATLAS_HEIGHT;
  readonly pixels = new Uint8Array(ATLAS_WIDTH * ATLAS_HEIGHT);
  private metrics = new Map<string, GlyphMetric>();
  private shelfX = 2;
  private shelfY = 2;
  private shelfRowH = 0;
  private scratchCanvas: HTMLCanvasElement | null = null;
  private scratchCtx: CanvasRenderingContext2D | null = null;
  private dirtyRect: { y0: number; y1: number } | null = null;

  constructor() {
    if (typeof document !== 'undefined') {
      const c = document.createElement('canvas');
      c.width = 128;
      c.height = 128;
      this.scratchCanvas = c;
      this.scratchCtx = c.getContext('2d', { willReadFrequently: true });
    }
    this.prewarmCommonSet();
  }

  consumeDirtyRows(): { y0: number; y1: number } | null {
    const r = this.dirtyRect;
    this.dirtyRect = null;
    return r;
  }

  getGlyph(char: string, weight: FontWeightKey): GlyphMetric {
    const key = `${weight}:${char}`;
    const hit = this.metrics.get(key);
    if (hit) return hit;

    const rasterized = this.rasterizeGlyph(char, weight);
    this.metrics.set(key, rasterized);
    return rasterized;
  }

  measureTextWidth(text: string, fontSize: number, weight: FontWeightKey): number {
    let total = 0;
    for (const ch of text) {
      total += this.getGlyph(ch, weight).advanceEm * fontSize;
    }
    return total;
  }

  layoutSingleLine(params: {
    text: string;
    x: number;
    y: number;
    maxWidth: number;
    fontSize: number;
    weight: FontWeightKey;
    out: PositionedGlyphQuad[];
  }): number {
    const { text, x, y, maxWidth, fontSize, weight, out } = params;
    if (!text || maxWidth <= 4) return 0;

    const ellipsisAdv = this.getGlyph('.', weight).advanceEm * 3 * fontSize;
    const fullW = this.measureTextWidth(text, fontSize, weight);
    const needsEllipsis = fullW > maxWidth && maxWidth > ellipsisAdv + fontSize;
    const limitW = needsEllipsis ? maxWidth - ellipsisAdv : maxWidth;

    let cursorX = x;
    const baselineY = y + fontSize * 0.82;

    for (const ch of text) {
      const m = this.getGlyph(ch, weight);
      const adv = m.advanceEm * fontSize;
      if (cursorX - x + adv > limitW) {
        if (needsEllipsis) {
          const dot = this.getGlyph('.', weight);
          for (let i = 0; i < 3; i++) {
            this.pushGlyphQuad(dot, cursorX, baselineY, fontSize, out);
            cursorX += dot.advanceEm * fontSize;
          }
        }
        break;
      }
      if (ch !== ' ' && m.widthEm > 0) {
        this.pushGlyphQuad(m, cursorX, baselineY, fontSize, out);
      }
      cursorX += adv;
    }
    return cursorX - x;
  }

  layoutWrappedTwoLines(params: {
    text: string;
    x: number;
    y: number;
    maxWidth: number;
    fontSize: number;
    lineHeight: number;
    weight: FontWeightKey;
    out: PositionedGlyphQuad[];
  }): void {
    const { text, x, y, maxWidth, fontSize, lineHeight, weight, out } = params;
    if (!text || maxWidth <= 10) return;

    const words = text.split(/\s+/).filter(Boolean);
    let line1 = '';
    let idx = 0;
    while (idx < words.length) {
      const candidate = line1 ? `${line1} ${words[idx]!}` : words[idx]!;
      if (line1 && this.measureTextWidth(candidate, fontSize, weight) > maxWidth) {
        break;
      }
      line1 = candidate;
      idx++;
    }

    this.layoutSingleLine({
      text: line1,
      x,
      y,
      maxWidth,
      fontSize,
      weight,
      out,
    });

    if (idx < words.length) {
      const rest = words.slice(idx).join(' ');
      this.layoutSingleLine({
        text: rest,
        x,
        y: y + lineHeight,
        maxWidth,
        fontSize,
        weight,
        out,
      });
    }
  }

  pushIconQuad(
    iconGlyph: string,
    x: number,
    y: number,
    size: number,
    out: PositionedGlyphQuad[],
  ): void {
    const m = this.getGlyph(iconGlyph, 'bold');
    out.push({
      x: x + m.offsetXEm * size,
      y: y + (0.84 + m.offsetYEm) * size,
      w: m.widthEm * size,
      h: m.heightEm * size,
      u0: m.u0,
      v0: m.v0,
      u1: m.u1,
      v1: m.v1,
    });
  }

  private pushGlyphQuad(
    m: GlyphMetric,
    cursorX: number,
    baselineY: number,
    fontSize: number,
    out: PositionedGlyphQuad[],
  ): void {
    out.push({
      x: cursorX + m.offsetXEm * fontSize,
      y: baselineY + m.offsetYEm * fontSize,
      w: m.widthEm * fontSize,
      h: m.heightEm * fontSize,
      u0: m.u0,
      v0: m.v0,
      u1: m.u1,
      v1: m.v1,
    });
  }

  private prewarmCommonSet(): void {
    const commonChars =
      ' ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_:./@()+~•›→#*';
    for (const ch of commonChars) {
      this.getGlyph(ch, 'regular');
      this.getGlyph(ch, 'bold');
    }
    for (const iconChar of Object.values(ICON_GLYPH_BY_KIND)) {
      this.getGlyph(iconChar, 'bold');
    }
    this.getGlyph(MENU_DOTS_GLYPH, 'bold');
  }

  private rasterizeGlyph(char: string, weight: FontWeightKey): GlyphMetric {
    if (char === ' ') {
      return {
        u0: 0,
        v0: 0,
        u1: 0,
        v1: 0,
        widthEm: 0,
        heightEm: 0,
        offsetXEm: 0,
        offsetYEm: 0,
        advanceEm: 0.28,
      };
    }

    const ctx = this.scratchCtx;
    // Headless jsdom fallback when Canvas 2D context is not present
    if (!ctx) {
      return {
        u0: 0,
        v0: 0,
        u1: 0.01,
        v1: 0.01,
        widthEm: 0.56,
        heightEm: 1.0,
        offsetXEm: 0,
        offsetYEm: -0.8,
        advanceEm: 0.56,
      };
    }

    const isIcon = char >= '\uE000' && char <= '\uE008';
    const boxW = isIcon ? BASE_FONT_PX + GLYPH_PAD * 2 : 96;
    const boxH = isIcon ? BASE_FONT_PX + GLYPH_PAD * 2 : 96;

    ctx.clearRect(0, 0, 128, 128);
    let advancePx = BASE_FONT_PX;
    const originX = GLYPH_PAD;
    const baselineY = isIcon ? GLYPH_PAD + BASE_FONT_PX * 0.84 : GLYPH_PAD + BASE_FONT_PX;

    if (isIcon) {
      this.drawProceduralVectorIcon(ctx, char, GLYPH_PAD, GLYPH_PAD, BASE_FONT_PX);
      advancePx = BASE_FONT_PX;
    } else {
      const fontNumWeight = weight === 'bold' ? '680' : '500';
      ctx.font = `${fontNumWeight} ${BASE_FONT_PX}px -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif`;
      ctx.fillStyle = '#ffffff';
      ctx.textBaseline = 'alphabetic';
      const measured = ctx.measureText(char);
      advancePx = Math.max(4, measured.width);
      ctx.fillText(char, originX, baselineY);
    }

    const actualW = Math.min(
      128,
      Math.max(16, Math.ceil(advancePx + GLYPH_PAD * 2 + 6)),
    );
    const actualH = Math.min(
      128,
      isIcon ? boxH : Math.ceil(BASE_FONT_PX * 1.45 + GLYPH_PAD * 2),
    );

    const imgData = ctx.getImageData(0, 0, actualW, actualH).data;
    const alphaOnly = new Uint8Array(actualW * actualH);
    for (let i = 0; i < alphaOnly.length; i++) {
      alphaOnly[i] = imgData[i * 4 + 3]!;
    }

    const sdf = computeSdfFromAlpha(alphaOnly, actualW, actualH, SDF_RADIUS_PX);

    // Shelf allocation
    if (this.shelfX + actualW + 2 >= ATLAS_WIDTH) {
      this.shelfX = 2;
      this.shelfY += this.shelfRowH + 2;
      this.shelfRowH = 0;
    }
    if (this.shelfY + actualH + 2 >= ATLAS_HEIGHT) {
      // Wrap gracefully if atlas fills up
      this.shelfX = 2;
      this.shelfY = 2;
      this.shelfRowH = 0;
    }

    const dstX = this.shelfX;
    const dstY = this.shelfY;
    for (let row = 0; row < actualH; row++) {
      const srcOffset = row * actualW;
      const dstOffset = (dstY + row) * ATLAS_WIDTH + dstX;
      this.pixels.set(sdf.subarray(srcOffset, srcOffset + actualW), dstOffset);
    }

    this.shelfX += actualW + 2;
    this.shelfRowH = Math.max(this.shelfRowH, actualH);

    if (!this.dirtyRect) {
      this.dirtyRect = { y0: dstY, y1: dstY + actualH };
    } else {
      this.dirtyRect.y0 = Math.min(this.dirtyRect.y0, dstY);
      this.dirtyRect.y1 = Math.max(this.dirtyRect.y1, dstY + actualH);
    }

    return {
      u0: dstX / ATLAS_WIDTH,
      v0: dstY / ATLAS_HEIGHT,
      u1: (dstX + actualW) / ATLAS_WIDTH,
      v1: (dstY + actualH) / ATLAS_HEIGHT,
      widthEm: actualW / BASE_FONT_PX,
      heightEm: actualH / BASE_FONT_PX,
      offsetXEm: -originX / BASE_FONT_PX,
      offsetYEm: -baselineY / BASE_FONT_PX,
      advanceEm: advancePx / BASE_FONT_PX,
    };
  }

  private drawProceduralVectorIcon(
    ctx: CanvasRenderingContext2D,
    code: string,
    x: number,
    y: number,
    s: number,
  ): void {
    ctx.save();
    ctx.translate(x, y);
    ctx.strokeStyle = '#ffffff';
    ctx.fillStyle = '#ffffff';
    ctx.lineWidth = s * 0.095;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    switch (code) {
      case '\uE000': {
        // Cloud (deployment_target)
        ctx.beginPath();
        ctx.arc(s * 0.36, s * 0.56, s * 0.18, Math.PI * 0.5, Math.PI * 1.5);
        ctx.arc(s * 0.52, s * 0.42, s * 0.22, Math.PI * 1.05, Math.PI * 1.95);
        ctx.arc(s * 0.7, s * 0.56, s * 0.16, Math.PI * 1.5, Math.PI * 0.5);
        ctx.closePath();
        ctx.stroke();
        break;
      }
      case '\uE001': {
        // GitBranch (pipeline)
        ctx.beginPath();
        ctx.arc(s * 0.3, s * 0.26, s * 0.1, 0, Math.PI * 2);
        ctx.arc(s * 0.3, s * 0.76, s * 0.1, 0, Math.PI * 2);
        ctx.moveTo(s * 0.3, s * 0.36);
        ctx.lineTo(s * 0.3, s * 0.66);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(s * 0.72, s * 0.34, s * 0.1, 0, Math.PI * 2);
        ctx.moveTo(s * 0.72, s * 0.44);
        ctx.bezierCurveTo(s * 0.72, s * 0.6, s * 0.3, s * 0.52, s * 0.3, s * 0.66);
        ctx.stroke();
        break;
      }
      case '\uE002': {
        // Cube / Box (service)
        ctx.beginPath();
        ctx.moveTo(s * 0.5, s * 0.16);
        ctx.lineTo(s * 0.84, s * 0.34);
        ctx.lineTo(s * 0.84, s * 0.7);
        ctx.lineTo(s * 0.5, s * 0.86);
        ctx.lineTo(s * 0.16, s * 0.7);
        ctx.lineTo(s * 0.16, s * 0.34);
        ctx.closePath();
        ctx.moveTo(s * 0.16, s * 0.34);
        ctx.lineTo(s * 0.5, s * 0.52);
        ctx.lineTo(s * 0.84, s * 0.34);
        ctx.moveTo(s * 0.5, s * 0.52);
        ctx.lineTo(s * 0.5, s * 0.86);
        ctx.stroke();
        break;
      }
      case '\uE003': {
        // Cylinder (database)
        ctx.beginPath();
        ctx.ellipse(s * 0.5, s * 0.26, s * 0.3, s * 0.12, 0, 0, Math.PI * 2);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(s * 0.2, s * 0.26);
        ctx.lineTo(s * 0.2, s * 0.74);
        ctx.ellipse(s * 0.5, s * 0.74, s * 0.3, s * 0.12, 0, Math.PI, 0, true);
        ctx.lineTo(s * 0.8, s * 0.26);
        ctx.stroke();
        break;
      }
      case '\uE004': {
        // Globe (external_api)
        ctx.beginPath();
        ctx.arc(s * 0.5, s * 0.5, s * 0.34, 0, Math.PI * 2);
        ctx.moveTo(s * 0.16, s * 0.5);
        ctx.lineTo(s * 0.84, s * 0.5);
        ctx.stroke();
        ctx.beginPath();
        ctx.ellipse(s * 0.5, s * 0.5, s * 0.16, s * 0.34, 0, 0, Math.PI * 2);
        ctx.stroke();
        break;
      }
      case '\uE005': {
        // Folder (group)
        ctx.beginPath();
        ctx.moveTo(s * 0.14, s * 0.26);
        ctx.lineTo(s * 0.4, s * 0.26);
        ctx.lineTo(s * 0.48, s * 0.36);
        ctx.lineTo(s * 0.86, s * 0.36);
        ctx.lineTo(s * 0.86, s * 0.78);
        ctx.lineTo(s * 0.14, s * 0.78);
        ctx.closePath();
        ctx.stroke();
        break;
      }
      case '\uE006': {
        // Target / Radio (entrypoint)
        ctx.beginPath();
        ctx.arc(s * 0.5, s * 0.5, s * 0.12, 0, Math.PI * 2);
        ctx.fill();
        ctx.beginPath();
        ctx.arc(s * 0.5, s * 0.5, s * 0.32, 0, Math.PI * 2);
        ctx.stroke();
        break;
      }
      case '\uE007': {
        // File (file)
        ctx.beginPath();
        ctx.moveTo(s * 0.24, s * 0.16);
        ctx.lineTo(s * 0.62, s * 0.16);
        ctx.lineTo(s * 0.78, s * 0.32);
        ctx.lineTo(s * 0.78, s * 0.84);
        ctx.lineTo(s * 0.24, s * 0.84);
        ctx.closePath();
        ctx.stroke();
        break;
      }
      case '\uE008': {
        // Three horizontal dots (menu action button)
        for (const cx of [0.24, 0.5, 0.76]) {
          ctx.beginPath();
          ctx.arc(s * cx, s * 0.5, s * 0.08, 0, Math.PI * 2);
          ctx.fill();
        }
        break;
      }
    }
    ctx.restore();
  }
}
