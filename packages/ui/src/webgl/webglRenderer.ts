import type { Viewport } from '../layout/elkLayout.js';
import {
  planEdgeRoutesAndLabels,
  type PlannedEdgeRoute,
} from './edgeRouting.js';
import {
  DEFAULT_LIQUID_GLASS_SETTINGS,
  type LiquidGlassSettings,
} from './glassConfig.js';
import {
  ICON_GLYPH_BY_KIND,
  MENU_DOTS_GLYPH,
  SdfGlyphAtlas,
  type PositionedGlyphQuad,
} from './glyphAtlas.js';
import type {
  AnimatedNodeRenderState,
  AnimatedSceneSnapshot,
} from './sceneAnimator.js';
import {
  BEZIER_EDGE_FRAG,
  BEZIER_EDGE_VERT,
  DOT_GRID_FRAG,
  FULLSCREEN_TRIANGLE_VERT,
  KAWASE_BLUR_FRAG,
  LIQUID_GLASS_FRAG,
  LIQUID_GLASS_VERT,
  SDF_GLYPH_FRAG,
  SDF_GLYPH_VERT,
  SOLID_CARD_FRAG,
  SOLID_CARD_VERT,
} from './shaders.js';

interface FboTarget {
  fbo: WebGLFramebuffer;
  tex: WebGLTexture;
  width: number;
  height: number;
}

interface ThemeColors {
  isDark: boolean;
  bg: [number, number, number];
  dot: [number, number, number];
  cardSurface: [number, number, number];
  cardElevated: [number, number, number];
  border: [number, number, number];
  textPrimary: [number, number, number];
  textMuted: [number, number, number];
  accent: [number, number, number];
  glassTint: [number, number, number, number];
  expandedGlassTint: [number, number, number, number];
  edgeBase: [number, number, number];
}

const DARK_THEME: ThemeColors = {
  isDark: true,
  bg: [0.047, 0.063, 0.09],
  dot: [0.22, 0.28, 0.38],
  cardSurface: [0.082, 0.106, 0.149],
  cardElevated: [0.114, 0.145, 0.208],
  border: [0.175, 0.22, 0.3],
  textPrimary: [0.91, 0.93, 0.965],
  textMuted: [0.58, 0.64, 0.72],
  accent: [0.376, 0.647, 0.98],
  glassTint: [0.085, 0.115, 0.175, 0.74],
  expandedGlassTint: [0.075, 0.105, 0.165, 0.32],
  edgeBase: [0.41, 0.48, 0.58],
};

const LIGHT_THEME: ThemeColors = {
  isDark: false,
  bg: [0.961, 0.969, 0.984],
  dot: [0.74, 0.79, 0.86],
  cardSurface: [1.0, 1.0, 1.0],
  cardElevated: [0.941, 0.957, 0.98],
  border: [0.82, 0.855, 0.905],
  textPrimary: [0.071, 0.094, 0.149],
  textMuted: [0.322, 0.376, 0.467],
  accent: [0.145, 0.388, 0.922],
  glassTint: [0.96, 0.98, 1.0, 0.78],
  expandedGlassTint: [0.93, 0.955, 0.99, 0.34],
  edgeBase: [0.45, 0.52, 0.62],
};

const COLOR_ADDED: [number, number, number] = [0.063, 0.725, 0.506];
const COLOR_MODIFIED: [number, number, number] = [0.961, 0.62, 0.043];
const COLOR_REMOVED: [number, number, number] = [0.937, 0.267, 0.267];
const COLOR_HIGHLIGHT: [number, number, number] = [0.659, 0.333, 0.969];

const SOLID_STRIDE = 19;
const GLASS_STRIDE = 23;
const EDGE_STRIDE = 15;
const GLYPH_STRIDE = 12;
const BEZIER_SEGMENTS = 160;

class GrowableFloatBuffer {
  data: Float32Array;
  count = 0;

  constructor(
    private readonly floatsPerInstance: number,
    initialCapacity = 256,
  ) {
    this.data = new Float32Array(floatsPerInstance * initialCapacity);
  }

  reset(): void {
    this.count = 0;
  }

  ensureCapacity(additionalInstances = 1): number {
    const neededFloats = (this.count + additionalInstances) * this.floatsPerInstance;
    if (neededFloats > this.data.length) {
      let nextLen = this.data.length * 2;
      while (nextLen < neededFloats) nextLen *= 2;
      const next = new Float32Array(nextLen);
      next.set(this.data.subarray(0, this.count * this.floatsPerInstance));
      this.data = next;
    }
    const baseOffset = this.count * this.floatsPerInstance;
    this.count += additionalInstances;
    return baseOffset;
  }

  activeSubarray(): Float32Array {
    return this.data.subarray(0, this.count * this.floatsPerInstance);
  }
}

export interface ForegroundDepthLayer {
  depth: number;
  solid: AnimatedNodeRenderState[];
  glass: AnimatedNodeRenderState[];
}

export interface OpticalPassPartition {
  pass1BaselineNodes: AnimatedNodeRenderState[];
  pass2RestingGlass: AnimatedNodeRenderState[];
  pass2RestingChildren: AnimatedNodeRenderState[];
  pass3ActiveGlass: AnimatedNodeRenderState[];
  pass4ForegroundLayers: ForegroundDepthLayer[];
}

export interface OpticalDepthScheduleLayer {
  depth: number;
  edges: AnimatedSceneSnapshot['edges'];
  solid: AnimatedNodeRenderState[];
  glass: AnimatedNodeRenderState[];
}

export interface OpticalSceneSchedule {
  restingLayers: OpticalDepthScheduleLayer[];
  activeLayers: OpticalDepthScheduleLayer[];
  emphasizedEdges: AnimatedSceneSnapshot['edges'];
}

export interface ComputedNodeGlassVisuals {
  frost: number;
  refractScale: number;
  chroma: number;
  glowStrength: number;
  glowRgb: [number, number, number];
  tint: [number, number, number, number];
  glassPresence: number;
}

function findLowestCommonContainer(
  fromId: string,
  toId: string,
  nodeById: ReadonlyMap<string, AnimatedNodeRenderState>,
): AnimatedNodeRenderState | null {
  const fromAncestors = new Set<string>();
  let cur = nodeById.get(fromId);
  while (cur?.layout.parentId && !fromAncestors.has(cur.layout.parentId)) {
    fromAncestors.add(cur.layout.parentId);
    cur = nodeById.get(cur.layout.parentId);
  }
  if (fromAncestors.size === 0) return null;

  let curTo = nodeById.get(toId);
  const seen = new Set<string>();
  while (curTo?.layout.parentId && !seen.has(curTo.layout.parentId)) {
    const pid = curTo.layout.parentId;
    seen.add(pid);
    if (fromAncestors.has(pid)) {
      return nodeById.get(pid) ?? null;
    }
    curTo = nodeById.get(pid);
  }
  return null;
}

/**
 * Build a depth-by-depth optical compositing schedule across resting (effectiveZ < 2.0)
 * and elevated active (effectiveZ >= 2.0) bands:
 * - Every container's own internal edges (LCA = container at depth d) render at depth d + 1
 *   ON TOP of that container's glass sheet in both resting and active bands, so internal wires/pills
 *   never jump layers or get refracted by their own parent container's bezel.
 * - Nested glass containers (e.g. expanded depth=1 module inside expanded depth=0 service)
 *   always refresh the backdrop/frost FBO between depth 0 and depth 1 in BOTH bands, eliminating
 *   any FBO brightness/frost jump when hoverMix reaches 0.
 */
export function buildOpticalSceneSchedule(
  snapshot: AnimatedSceneSnapshot,
  inFrustum: (n: AnimatedNodeRenderState) => boolean = () => true,
): OpticalSceneSchedule {
  const restingMap = new Map<number, OpticalDepthScheduleLayer>();
  const activeMap = new Map<number, OpticalDepthScheduleLayer>();
  const emphasizedEdges: AnimatedSceneSnapshot['edges'] = [];

  const getLayer = (
    map: Map<number, OpticalDepthScheduleLayer>,
    depth: number,
  ): OpticalDepthScheduleLayer => {
    let layer = map.get(depth);
    if (!layer) {
      layer = { depth, edges: [], solid: [], glass: [] };
      map.set(depth, layer);
    }
    return layer;
  };

  for (const n of snapshot.nodes) {
    if (!inFrustum(n)) continue;
    const targetMap = n.effectiveZ >= 2.0 ? activeMap : restingMap;
    const layer = getLayer(targetMap, n.layout.depth);
    if (n.ownZ >= 1.0) {
      layer.glass.push(n);
    } else {
      layer.solid.push(n);
    }
  }

  for (const edge of snapshot.edges) {
    if (snapshot.emphasizedEdgeIds.has(edge.id)) {
      emphasizedEdges.push(edge);
      continue;
    }
    const lca = findLowestCommonContainer(edge.from, edge.to, snapshot.nodeById);
    if (!lca) {
      getLayer(restingMap, 0).edges.push(edge);
    } else {
      const targetMap = lca.effectiveZ >= 2.0 ? activeMap : restingMap;
      getLayer(targetMap, lca.layout.depth + 1).edges.push(edge);
    }
  }

  const sortLayers = (
    map: Map<number, OpticalDepthScheduleLayer>,
  ): OpticalDepthScheduleLayer[] => {
    const list = Array.from(map.values()).sort((a, b) => a.depth - b.depth);
    for (const l of list) {
      l.glass.sort((a, b) => a.ownZ - b.ownZ);
    }
    return list;
  };

  return {
    restingLayers: sortLayers(restingMap),
    activeLayers: sortLayers(activeMap),
    emphasizedEdges,
  };
}

export function computeNodeGlassVisuals(
  n: AnimatedNodeRenderState,
  gs: LiquidGlassSettings = DEFAULT_LIQUID_GLASS_SETTINGS,
  isDark = true,
): ComputedNodeGlassVisuals {
  const theme = isDark ? DARK_THEME : LIGHT_THEME;
  return computeNodeGlassVisualsWithTheme(n, gs, theme);
}

function computeNodeGlassVisualsWithTheme(
  n: AnimatedNodeRenderState,
  gs: LiquidGlassSettings,
  theme: ThemeColors,
): ComputedNodeGlassVisuals {
  const isExpanded = n.layout.projected.isExpandedContainer;
  const hoverMix = Math.max(0, Math.min(1, n.hoverMix));
  const selectMix = Math.max(0, Math.min(1, n.selectMix));
  const tensionMix = Math.max(0, Math.min(1, n.tensionProgress));
  const activeMix = Math.max(hoverMix, selectMix);
  const elevationMix = Math.max(activeMix, tensionMix);

  if (isExpanded) {
    const frostBase = gs.expandedFrost;
    const frostSelect = frostBase + (gs.selectedFrost - frostBase) * selectMix;
    const frostHover = frostBase + (gs.hoverFrost - frostBase) * hoverMix;
    const frost = Math.max(frostSelect, frostHover);

    const refractScale =
      gs.expandedRefractionScale + (1.0 - gs.expandedRefractionScale) * elevationMix;
    const chromaScale =
      gs.expandedChromaScale + (1.0 - gs.expandedChromaScale) * elevationMix;
    const chroma = gs.chroma * chromaScale;

    const glowBase = gs.expandedBorderGlow;
    const glowHover = glowBase + (gs.hoverBorderGlow - glowBase) * hoverMix;
    const glowSelect = glowBase + (gs.selectedBorderGlow - glowBase) * selectMix;
    const glowTension = glowBase + (gs.tensionBorderGlow - glowBase) * tensionMix;
    const glowStrength = Math.max(glowBase, glowHover, glowSelect, glowTension);

    const glowRgb = resolveGlassGlowColor(n, theme, glowBase > 0 ? true : false);
    return {
      frost,
      refractScale,
      chroma,
      glowStrength,
      glowRgb,
      tint: theme.expandedGlassTint,
      glassPresence: 1.0,
    };
  }

  // Compact leaf card transitioning smoothly between solid resting card (elevationMix=0) and Liquid Glass (elevationMix=1)
  const frostSelect = gs.selectedFrost * selectMix;
  const frostHover = gs.hoverFrost * hoverMix;
  const frostTension = gs.hoverFrost * tensionMix;
  const frost = Math.max(frostSelect, frostHover, frostTension);

  const refractScale = 0.9 * elevationMix;
  const chroma = gs.chroma * 0.95 * elevationMix;
  const glowStrength = Math.max(
    hoverMix * gs.hoverBorderGlow,
    selectMix * gs.selectedBorderGlow,
    tensionMix * gs.tensionBorderGlow,
  );

  const glowRgb = resolveGlassGlowColor(n, theme, false);
  const tintRgb = blendRgb(
    theme.cardSurface,
    [theme.glassTint[0], theme.glassTint[1], theme.glassTint[2]],
    elevationMix,
  );
  const tintAlpha = 0.98 + (theme.glassTint[3] - 0.98) * elevationMix;

  return {
    frost,
    refractScale,
    chroma,
    glowStrength,
    glowRgb,
    tint: [tintRgb[0], tintRgb[1], tintRgb[2], tintAlpha],
    glassPresence: elevationMix,
  };
}

/**
 * Partition visible nodes into optical Z-layers while preserving parent-before-child hierarchy:
 * - Pass 1: Baseline collapsed top-level cards (ownZ < 1, effectiveZ < 1)
 * - Pass 2: Resting expanded containers (1 <= ownZ < 2, effectiveZ < 3) + resting children
 * - Pass 3: Root active Liquid Glass (ownZ >= 2, effectiveZ < 3 — selected/hovered/tensioned without an active-glass ancestor)
 * - Pass 4: Foreground descendants inside an active-glass ancestor (effectiveZ >= 3), grouped by ascending depth
 *           so solid sibling cards and active-glass child cards (e.g. hovered child inside a tensioned container)
 *           always composite ON TOP of their parent container's glass sheet.
 */
export function partitionOpticalPasses(
  nodes: ReadonlyArray<AnimatedNodeRenderState>,
  inFrustum: (n: AnimatedNodeRenderState) => boolean = () => true,
): OpticalPassPartition {
  const pass1BaselineNodes: AnimatedNodeRenderState[] = [];
  const pass2RestingGlass: AnimatedNodeRenderState[] = [];
  const pass2RestingChildren: AnimatedNodeRenderState[] = [];
  const pass3ActiveGlass: AnimatedNodeRenderState[] = [];
  const foregroundByDepth = new Map<number, ForegroundDepthLayer>();

  const getForegroundLayer = (depth: number): ForegroundDepthLayer => {
    let layer = foregroundByDepth.get(depth);
    if (!layer) {
      layer = { depth, solid: [], glass: [] };
      foregroundByDepth.set(depth, layer);
    }
    return layer;
  };

  for (const n of nodes) {
    if (!inFrustum(n)) continue;
    if (n.effectiveZ >= 3.0) {
      const layer = getForegroundLayer(n.layout.depth);
      if (n.ownZ >= 1.0) {
        layer.glass.push(n);
      } else {
        layer.solid.push(n);
      }
    } else if (n.ownZ >= 2.0) {
      pass3ActiveGlass.push(n);
    } else if (n.ownZ >= 1.0) {
      pass2RestingGlass.push(n);
    } else if (n.effectiveZ >= 1.0) {
      pass2RestingChildren.push(n);
    } else {
      pass1BaselineNodes.push(n);
    }
  }

  pass2RestingGlass.sort((a, b) => a.layout.depth - b.layout.depth);
  pass2RestingChildren.sort((a, b) => a.layout.depth - b.layout.depth);
  pass3ActiveGlass.sort((a, b) => a.layout.depth - b.layout.depth || a.ownZ - b.ownZ);

  const pass4ForegroundLayers = Array.from(foregroundByDepth.values()).sort(
    (a, b) => a.depth - b.depth,
  );
  for (const layer of pass4ForegroundLayers) {
    layer.glass.sort((a, b) => a.ownZ - b.ownZ);
  }

  return {
    pass1BaselineNodes,
    pass2RestingGlass,
    pass2RestingChildren,
    pass3ActiveGlass,
    pass4ForegroundLayers,
  };
}

export class WebGlLiquidGlassRenderer {
  readonly gl: WebGL2RenderingContext;
  readonly atlas = new SdfGlyphAtlas();

  private glassSettings: LiquidGlassSettings = { ...DEFAULT_LIQUID_GLASS_SETTINGS };
  private isDark = true;
  private cssWidth = 1;
  private cssHeight = 1;
  private dpr = 1;
  private startTimeMs = performance.now();

  private readonly progGrid: WebGLProgram;
  private readonly progKawase: WebGLProgram;
  private readonly progSolidCard: WebGLProgram;
  private readonly progLiquidGlass: WebGLProgram;
  private readonly progEdge: WebGLProgram;
  private readonly progGlyph: WebGLProgram;

  private readonly emptyVao: WebGLVertexArrayObject;
  private readonly solidVao: WebGLVertexArrayObject;
  private readonly solidInstVbo: WebGLBuffer;
  private readonly glassVao: WebGLVertexArrayObject;
  private readonly glassInstVbo: WebGLBuffer;
  private readonly edgeVao: WebGLVertexArrayObject;
  private readonly edgeInstVbo: WebGLBuffer;
  private readonly glyphVao: WebGLVertexArrayObject;
  private readonly glyphInstVbo: WebGLBuffer;
  private readonly glyphTex: WebGLTexture;

  private sceneFbo: FboTarget | null = null;
  private backdropCopyFbo: FboTarget | null = null;
  private frostPingFbo: FboTarget | null = null;
  private frostPongFbo: FboTarget | null = null;

  // Pre-allocated scratch instance arrays (0 per-frame GC churn)
  private readonly solidBuf = new GrowableFloatBuffer(SOLID_STRIDE, 512);
  private readonly glassBuf = new GrowableFloatBuffer(GLASS_STRIDE, 128);
  private readonly edgeBuf = new GrowableFloatBuffer(EDGE_STRIDE, 1024);
  private readonly glyphBuf = new GrowableFloatBuffer(GLYPH_STRIDE, 8192);
  private readonly tempGlyphQuads: PositionedGlyphQuad[] = [];

  constructor(canvas: HTMLCanvasElement) {
    const gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: false,
      powerPreference: 'high-performance',
    });
    if (!gl) {
      throw new Error('WebGL2 is required for SysGraph GPU canvas.');
    }
    this.gl = gl;

    this.progGrid = compileProgram(gl, FULLSCREEN_TRIANGLE_VERT, DOT_GRID_FRAG);
    this.progKawase = compileProgram(gl, FULLSCREEN_TRIANGLE_VERT, KAWASE_BLUR_FRAG);
    this.progSolidCard = compileProgram(gl, SOLID_CARD_VERT, SOLID_CARD_FRAG);
    this.progLiquidGlass = compileProgram(gl, LIQUID_GLASS_VERT, LIQUID_GLASS_FRAG);
    this.progEdge = compileProgram(gl, BEZIER_EDGE_VERT, BEZIER_EDGE_FRAG);
    this.progGlyph = compileProgram(gl, SDF_GLYPH_VERT, SDF_GLYPH_FRAG);

    this.emptyVao = gl.createVertexArray()!;

    // Unit centered quad [-0.5, 0.5]^2 for cards & glass
    const centeredQuad = new Float32Array([-0.5, -0.5, 0.5, -0.5, -0.5, 0.5, 0.5, 0.5]);
    const centeredQuadVbo = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, centeredQuadVbo);
    gl.bufferData(gl.ARRAY_BUFFER, centeredQuad, gl.STATIC_DRAW);

    // 1. Solid Card VAO
    this.solidVao = gl.createVertexArray()!;
    this.solidInstVbo = gl.createBuffer()!;
    gl.bindVertexArray(this.solidVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, centeredQuadVbo);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.solidInstVbo);
    bindInstancedAttribs(gl, SOLID_STRIDE * 4, [
      { loc: 1, size: 4, offsetBytes: 0 },
      { loc: 2, size: 4, offsetBytes: 16 },
      { loc: 3, size: 4, offsetBytes: 32 },
      { loc: 4, size: 4, offsetBytes: 48 },
      { loc: 5, size: 3, offsetBytes: 64 },
    ]);

    // 2. Liquid Glass VAO
    this.glassVao = gl.createVertexArray()!;
    this.glassInstVbo = gl.createBuffer()!;
    gl.bindVertexArray(this.glassVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, centeredQuadVbo);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.glassInstVbo);
    bindInstancedAttribs(gl, GLASS_STRIDE * 4, [
      { loc: 1, size: 4, offsetBytes: 0 },
      { loc: 2, size: 4, offsetBytes: 16 },
      { loc: 3, size: 4, offsetBytes: 32 },
      { loc: 4, size: 4, offsetBytes: 48 },
      { loc: 5, size: 4, offsetBytes: 64 },
      { loc: 6, size: 3, offsetBytes: 80 },
    ]);

    // 3. Bezier Spline Ribbon VAO (Chebyshev-enriched t distribution for ultra-smooth tight port bends at high zoom)
    const stripVerts = new Float32Array((BEZIER_SEGMENTS + 1) * 2 * 2);
    for (let i = 0; i <= BEZIER_SEGMENTS; i++) {
      const s = i / BEZIER_SEGMENTS;
      const cheb = 0.5 * (1 - Math.cos(Math.PI * s));
      const t = 0.42 * s + 0.58 * cheb;
      const base = i * 4;
      stripVerts[base] = t;
      stripVerts[base + 1] = -1;
      stripVerts[base + 2] = t;
      stripVerts[base + 3] = 1;
    }
    const stripVbo = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, stripVbo);
    gl.bufferData(gl.ARRAY_BUFFER, stripVerts, gl.STATIC_DRAW);

    this.edgeVao = gl.createVertexArray()!;
    this.edgeInstVbo = gl.createBuffer()!;
    gl.bindVertexArray(this.edgeVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, stripVbo);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.edgeInstVbo);
    bindInstancedAttribs(gl, EDGE_STRIDE * 4, [
      { loc: 1, size: 4, offsetBytes: 0 },
      { loc: 2, size: 4, offsetBytes: 16 },
      { loc: 3, size: 4, offsetBytes: 32 },
      { loc: 4, size: 3, offsetBytes: 48 },
    ]);

    // 4. SDF Glyph VAO (unit corner [0..1]^2)
    const cornerQuad = new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]);
    const cornerVbo = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, cornerVbo);
    gl.bufferData(gl.ARRAY_BUFFER, cornerQuad, gl.STATIC_DRAW);

    this.glyphVao = gl.createVertexArray()!;
    this.glyphInstVbo = gl.createBuffer()!;
    gl.bindVertexArray(this.glyphVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, cornerVbo);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.glyphInstVbo);
    bindInstancedAttribs(gl, GLYPH_STRIDE * 4, [
      { loc: 1, size: 4, offsetBytes: 0 },
      { loc: 2, size: 4, offsetBytes: 16 },
      { loc: 3, size: 4, offsetBytes: 32 },
    ]);

    gl.bindVertexArray(null);

    // Upload initial R8 SDF Glyph & Vector Icon Atlas
    this.glyphTex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, this.glyphTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.R8,
      this.atlas.width,
      this.atlas.height,
      0,
      gl.RED,
      gl.UNSIGNED_BYTE,
      this.atlas.pixels,
    );
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.atlas.consumeDirtyRows();
  }

  setTheme(isDark: boolean): void {
    this.isDark = isDark;
  }

  setGlassSettings(settings: LiquidGlassSettings): void {
    this.glassSettings = { ...settings };
  }

  resize(cssWidth: number, cssHeight: number, dpr: number): void {
    this.cssWidth = Math.max(1, cssWidth);
    this.cssHeight = Math.max(1, cssHeight);
    this.dpr = Math.max(1, Math.min(dpr, 2.5));

    const fbW = Math.max(2, Math.round(this.cssWidth * this.dpr));
    const fbH = Math.max(2, Math.round(this.cssHeight * this.dpr));

    const canvas = this.gl.canvas as HTMLCanvasElement;
    if (canvas.width !== fbW || canvas.height !== fbH) {
      canvas.width = fbW;
      canvas.height = fbH;
    }

    this.ensureFbos(fbW, fbH);
  }

  render(snapshot: AnimatedSceneSnapshot, viewport: Viewport): void {
    const gl = this.gl;
    const theme = this.isDark ? DARK_THEME : LIGHT_THEME;
    const fbW = Math.max(2, Math.round(this.cssWidth * this.dpr));
    const fbH = Math.max(2, Math.round(this.cssHeight * this.dpr));
    this.ensureFbos(fbW, fbH);

    const timeSec = (performance.now() - this.startTimeMs) * 0.001;

    // Frustum bounds in world coordinates (+120px screen margin)
    const marginW = 120 / viewport.zoom;
    const minVisX = -viewport.x / viewport.zoom - marginW;
    const minVisY = -viewport.y / viewport.zoom - marginW;
    const maxVisX = (this.cssWidth - viewport.x) / viewport.zoom + marginW;
    const maxVisY = (this.cssHeight - viewport.y) / viewport.zoom + marginW;

    const inFrustum = (n: AnimatedNodeRenderState): boolean =>
      n.worldX + n.width >= minVisX &&
      n.worldX <= maxVisX &&
      n.worldY + n.height >= minVisY &&
      n.worldY <= maxVisY;

    const schedule = buildOpticalSceneSchedule(snapshot, inFrustum);

    const highlightNodeSet = snapshot.highlight ? new Set(snapshot.highlight.nodeIds) : null;
    const highlightEdgeSet = snapshot.highlight ? new Set(snapshot.highlight.edgeIds) : null;
    let dimmedEdgeIds: Set<string> | undefined;
    if (highlightNodeSet) {
      dimmedEdgeIds = new Set<string>();
      for (const pe of snapshot.edges) {
        const isHl = Boolean(
          highlightEdgeSet &&
            (pe.underlyingEdgeIds.some((uid) => highlightEdgeSet.has(uid)) ||
              (highlightNodeSet.has(pe.from) && highlightNodeSet.has(pe.to))),
        );
        if (!isHl && !snapshot.emphasizedEdgeIds.has(pe.id)) {
          dimmedEdgeIds.add(pe.id);
        }
      }
    }

    const plannedRoutes = planEdgeRoutesAndLabels({
      edges: snapshot.edges,
      nodeById: snapshot.nodeById,
      emphasizedEdgeIds: snapshot.emphasizedEdgeIds,
      dimmedEdgeIds,
      zoom: viewport.zoom,
      showLabels: viewport.zoom >= 0.34,
      measureLabelWidth: (text, fontSize) =>
        this.atlas.measureTextWidth(text, fontSize, 'bold'),
    });

    // =========================================================================
    // Initialize sceneFBO with Background Dot Grid
    // =========================================================================
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.sceneFbo!.fbo);
    gl.viewport(0, 0, fbW, fbH);
    this.drawDotGrid(viewport, theme);
    this.enableAlphaBlend();

    const executeDepthLayer = (layer: OpticalDepthScheduleLayer) => {
      if (layer.edges.length > 0) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.sceneFbo!.fbo);
        gl.viewport(0, 0, fbW, fbH);
        this.enableAlphaBlend();
        this.drawEdgesBatch(layer.edges, plannedRoutes, snapshot, viewport, theme, timeSec);
      }
      if (layer.solid.length > 0) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.sceneFbo!.fbo);
        gl.viewport(0, 0, fbW, fbH);
        this.enableAlphaBlend();
        this.drawSolidNodesBatch(layer.solid, viewport, theme);
      }
      if (layer.glass.length > 0) {
        this.runKawaseFrostPyramid();
        this.copySceneToBackdrop(fbW, fbH);

        gl.bindFramebuffer(gl.FRAMEBUFFER, this.sceneFbo!.fbo);
        gl.viewport(0, 0, fbW, fbH);
        this.enableAlphaBlend();
        this.drawLiquidGlassBatch(layer.glass, viewport, theme, fbW, fbH);
      }
    };

    // Band A: Resting hierarchy depth-by-depth (0 -> 1 -> 2 ...)
    for (const layer of schedule.restingLayers) {
      executeDepthLayer(layer);
    }

    // Band B: Elevated active hierarchy (hovered, selected, tensioned & descendants) depth-by-depth
    for (const layer of schedule.activeLayers) {
      executeDepthLayer(layer);
    }

    // Top-most emphasized edges (connected to hovered leaf, selected node/container, or MCP walkthrough)
    if (schedule.emphasizedEdges.length > 0) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.sceneFbo!.fbo);
      gl.viewport(0, 0, fbW, fbH);
      this.enableAlphaBlend();
      this.drawEdgesBatch(
        schedule.emphasizedEdges,
        plannedRoutes,
        snapshot,
        viewport,
        theme,
        timeSec,
      );
    }

    // Final composite blit -> Screen
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, fbW, fbH);
    this.blitTextureToBoundTarget(this.sceneFbo!.tex, fbW, fbH);
  }

  dispose(): void {
    const gl = this.gl;
    for (const target of [
      this.sceneFbo,
      this.backdropCopyFbo,
      this.frostPingFbo,
      this.frostPongFbo,
    ]) {
      if (target) {
        gl.deleteFramebuffer(target.fbo);
        gl.deleteTexture(target.tex);
      }
    }
    gl.deleteTexture(this.glyphTex);
    gl.deleteProgram(this.progGrid);
    gl.deleteProgram(this.progKawase);
    gl.deleteProgram(this.progSolidCard);
    gl.deleteProgram(this.progLiquidGlass);
    gl.deleteProgram(this.progEdge);
    gl.deleteProgram(this.progGlyph);
  }

  // ===========================================================================
  // Internal GPU Pass Helpers
  // ===========================================================================

  private enableAlphaBlend(): void {
    const gl = this.gl;
    gl.enable(gl.BLEND);
    gl.blendFuncSeparate(
      gl.SRC_ALPHA,
      gl.ONE_MINUS_SRC_ALPHA,
      gl.ONE,
      gl.ONE_MINUS_SRC_ALPHA,
    );
  }

  private drawDotGrid(viewport: Viewport, theme: ThemeColors): void {
    const gl = this.gl;
    gl.disable(gl.BLEND);
    gl.useProgram(this.progGrid);
    gl.uniform2f(gl.getUniformLocation(this.progGrid, 'u_cssSize'), this.cssWidth, this.cssHeight);
    gl.uniform3f(
      gl.getUniformLocation(this.progGrid, 'u_viewport'),
      viewport.x,
      viewport.y,
      viewport.zoom,
    );
    gl.uniform3fv(gl.getUniformLocation(this.progGrid, 'u_bgColor'), theme.bg);
    gl.uniform3fv(gl.getUniformLocation(this.progGrid, 'u_dotColor'), theme.dot);
    gl.bindVertexArray(this.emptyVao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  private blitTextureToBoundTarget(tex: WebGLTexture, targetW: number, targetH: number): void {
    const gl = this.gl;
    gl.disable(gl.BLEND);
    gl.useProgram(this.progKawase);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.uniform1i(gl.getUniformLocation(this.progKawase, 'u_tex'), 0);
    gl.uniform2f(gl.getUniformLocation(this.progKawase, 'u_texelSize'), 1 / targetW, 1 / targetH);
    gl.uniform1f(gl.getUniformLocation(this.progKawase, 'u_offset'), 0.0);
    gl.bindVertexArray(this.emptyVao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  private copySceneToBackdrop(fbW: number, fbH: number): void {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.backdropCopyFbo!.fbo);
    gl.viewport(0, 0, fbW, fbH);
    this.blitTextureToBoundTarget(this.sceneFbo!.tex, fbW, fbH);
  }

  private runKawaseFrostPyramid(): void {
    const gl = this.gl;
    const ping = this.frostPingFbo!;
    const pong = this.frostPongFbo!;

    gl.disable(gl.BLEND);
    gl.useProgram(this.progKawase);
    gl.bindVertexArray(this.emptyVao);
    const uTex = gl.getUniformLocation(this.progKawase, 'u_tex');
    const uTexel = gl.getUniformLocation(this.progKawase, 'u_texelSize');
    const uOffset = gl.getUniformLocation(this.progKawase, 'u_offset');
    gl.uniform1i(uTex, 0);
    gl.activeTexture(gl.TEXTURE0);

    // Iteration 1: sceneFbo -> frostPing (half-res)
    gl.bindFramebuffer(gl.FRAMEBUFFER, ping.fbo);
    gl.viewport(0, 0, ping.width, ping.height);
    gl.bindTexture(gl.TEXTURE_2D, this.sceneFbo!.tex);
    gl.uniform2f(uTexel, 1 / this.sceneFbo!.width, 1 / this.sceneFbo!.height);
    gl.uniform1f(uOffset, 1.25);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // Iteration 2: frostPing -> frostPong (silky wide optical frost)
    gl.bindFramebuffer(gl.FRAMEBUFFER, pong.fbo);
    gl.viewport(0, 0, pong.width, pong.height);
    gl.bindTexture(gl.TEXTURE_2D, ping.tex);
    gl.uniform2f(uTexel, 1 / ping.width, 1 / ping.height);
    gl.uniform1f(uOffset, 2.1);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  private drawSolidNodesBatch(
    nodes: ReadonlyArray<AnimatedNodeRenderState>,
    viewport: Viewport,
    theme: ThemeColors,
  ): void {
    if (nodes.length === 0) return;

    this.solidBuf.reset();
    this.glyphBuf.reset();

    for (const n of nodes) {
      const opacity = n.opacity * (n.isDimmed ? 0.24 : 1.0);
      const borderCol = resolveNodeBorderColor(n, theme);
      const isRemoved = n.layout.projected.node.diffStatus === 'removed';
      const borderWidthPx = n.isHighlighted ? 2.0 : 1.25;
      const flags = (isRemoved ? 1 : 0) | 2; // bit0=dashed, bit1=shadow
      const radiusPx = Math.min(10 * viewport.zoom, 12);
      const accentBarPx = Math.max(2.0, 3.0 * Math.min(viewport.zoom, 1.2));

      this.pushSolidRect({
        x: n.worldX,
        y: n.worldY,
        w: n.width,
        h: n.height,
        fillR: theme.cardSurface[0],
        fillG: theme.cardSurface[1],
        fillB: theme.cardSurface[2],
        fillA: 0.98,
        borderR: borderCol[0],
        borderG: borderCol[1],
        borderB: borderCol[2],
        borderW: borderWidthPx,
        radiusPx,
        accentBarPx,
        flags,
        opacity,
        accentRgb: n.layout.accentRgb,
      });

      this.appendCardTypographyAndBadges(n, viewport, theme, opacity);
    }

    this.flushSolidBuffer(viewport);
    this.flushGlyphBuffer(viewport);
  }

  private drawLiquidGlassBatch(
    nodes: ReadonlyArray<AnimatedNodeRenderState>,
    viewport: Viewport,
    theme: ThemeColors,
    fbW: number,
    fbH: number,
  ): void {
    if (nodes.length === 0) return;

    const gs = this.glassSettings;
    this.glassBuf.reset();
    this.solidBuf.reset();
    this.glyphBuf.reset();

    for (const n of nodes) {
      const opacity = n.opacity * (n.isDimmed ? 0.3 : 1.0);
      const isExpanded = n.layout.projected.isExpandedContainer;
      const vis = computeNodeGlassVisualsWithTheme(n, gs, theme);

      const radiusPx = isExpanded
        ? Math.min(11 * viewport.zoom, 14)
        : Math.min(10 * viewport.zoom, 12);
      const accentBarPx = isExpanded
        ? Math.max(2.2, 3.2 * Math.min(viewport.zoom, 1.25))
        : Math.max(2.0, 3.0 * Math.min(viewport.zoom, 1.2));

      const base = this.glassBuf.ensureCapacity(1);
      const d = this.glassBuf.data;
      d[base] = n.worldX;
      d[base + 1] = n.worldY;
      d[base + 2] = n.width;
      d[base + 3] = n.height;

      d[base + 4] = vis.frost;
      d[base + 5] = vis.refractScale;
      d[base + 6] = vis.chroma;
      d[base + 7] = vis.glowStrength;

      d[base + 8] = vis.tint[0];
      d[base + 9] = vis.tint[1];
      d[base + 10] = vis.tint[2];
      d[base + 11] = vis.tint[3];

      d[base + 12] = vis.glowRgb[0];
      d[base + 13] = vis.glowRgb[1];
      d[base + 14] = vis.glowRgb[2];
      d[base + 15] = radiusPx;

      d[base + 16] = accentBarPx;
      d[base + 17] = n.tensionProgress;
      d[base + 18] = opacity;
      d[base + 19] = vis.glassPresence;

      d[base + 20] = n.layout.accentRgb[0];
      d[base + 21] = n.layout.accentRgb[1];
      d[base + 22] = n.layout.accentRgb[2];

      this.appendCardTypographyAndBadges(n, viewport, theme, opacity);
    }

    // Draw Liquid Glass pass
    const gl = this.gl;
    gl.useProgram(this.progLiquidGlass);
    gl.uniform2f(
      gl.getUniformLocation(this.progLiquidGlass, 'u_cssSize'),
      this.cssWidth,
      this.cssHeight,
    );
    gl.uniform3f(
      gl.getUniformLocation(this.progLiquidGlass, 'u_viewport'),
      viewport.x,
      viewport.y,
      viewport.zoom,
    );
    gl.uniform2f(gl.getUniformLocation(this.progLiquidGlass, 'u_fbResolution'), fbW, fbH);
    gl.uniform1f(gl.getUniformLocation(this.progLiquidGlass, 'u_dpr'), this.dpr);
    gl.uniform1f(
      gl.getUniformLocation(this.progLiquidGlass, 'u_bezelWidthPx'),
      gs.bezelWidthPx,
    );
    gl.uniform1f(gl.getUniformLocation(this.progLiquidGlass, 'u_curvature'), gs.curvature);
    gl.uniform1f(
      gl.getUniformLocation(this.progLiquidGlass, 'u_refractionPx'),
      gs.refractionPx,
    );

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.backdropCopyFbo!.tex);
    gl.uniform1i(gl.getUniformLocation(this.progLiquidGlass, 'u_sceneTex'), 0);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.frostPongFbo!.tex);
    gl.uniform1i(gl.getUniformLocation(this.progLiquidGlass, 'u_frostTex'), 1);

    gl.bindVertexArray(this.glassVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.glassInstVbo);
    gl.bufferData(gl.ARRAY_BUFFER, this.glassBuf.activeSubarray(), gl.DYNAMIC_DRAW);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.glassBuf.count);

    // Draw crisp badges & SDF text directly on top of the glass sheet so text never blurs!
    this.flushSolidBuffer(viewport);
    this.flushGlyphBuffer(viewport);
  }

  private drawEdgesBatch(
    edges: AnimatedSceneSnapshot['edges'],
    plannedRoutes: ReadonlyMap<string, PlannedEdgeRoute>,
    snapshot: AnimatedSceneSnapshot,
    viewport: Viewport,
    theme: ThemeColors,
    timeSec: number,
  ): void {
    if (edges.length === 0) return;

    this.edgeBuf.reset();
    this.solidBuf.reset();
    this.glyphBuf.reset();

    const highlightNodeSet = snapshot.highlight ? new Set(snapshot.highlight.nodeIds) : null;
    const highlightEdgeSet = snapshot.highlight ? new Set(snapshot.highlight.edgeIds) : null;

    const marginW = 180 / viewport.zoom;
    const minVisX = -viewport.x / viewport.zoom - marginW;
    const minVisY = -viewport.y / viewport.zoom - marginW;
    const maxVisX = (this.cssWidth - viewport.x) / viewport.zoom + marginW;
    const maxVisY = (this.cssHeight - viewport.y) / viewport.zoom + marginW;

    for (const pe of edges) {
      const route = plannedRoutes.get(pe.id);
      if (!route) continue;

      if (
        route.maxX < minVisX ||
        route.minX > maxVisX ||
        route.maxY < minVisY ||
        route.minY > maxVisY
      ) {
        continue;
      }

      const isHighlightEdge = Boolean(
        highlightEdgeSet &&
          (pe.underlyingEdgeIds.some((uid) => highlightEdgeSet.has(uid)) ||
            (highlightNodeSet?.has(pe.from) && highlightNodeSet?.has(pe.to))),
      );
      const isEmphasized = snapshot.emphasizedEdgeIds.has(pe.id);
      const isDimmed = Boolean(highlightNodeSet && !isHighlightEdge && !isEmphasized);

      let rgb = theme.edgeBase;
      let widthPx = Math.min(3.4, 1.45 + Math.log2(Math.max(1, pe.weight)) * 0.42);
      let dashMode = 0;

      if (pe.diffStatus === 'added') {
        rgb = COLOR_ADDED;
        widthPx = Math.max(widthPx, 2.2);
        dashMode = 2;
      } else if (pe.diffStatus === 'modified') {
        rgb = COLOR_MODIFIED;
      } else if (pe.diffStatus === 'removed') {
        rgb = COLOR_REMOVED;
        dashMode = 1;
      }

      if (isHighlightEdge) {
        rgb = COLOR_HIGHLIGHT;
        widthPx = 3.1;
        dashMode = 2;
      } else if (isEmphasized && pe.diffStatus === 'unchanged') {
        rgb = theme.accent;
        widthPx = Math.max(widthPx, 2.15);
      }

      let alpha = isDimmed ? 0.18 : isEmphasized ? 0.96 : 0.76;
      if (!isEmphasized && !isHighlightEdge && pe.diffStatus === 'unchanged' && viewport.zoom < 0.24) {
        const macroFactor = Math.max(0.24, Math.min(1.0, (viewport.zoom - 0.01) / 0.23));
        const bundleBoost = pe.weight > 1 ? 1.35 : 1.0;
        alpha *= Math.min(1.0, macroFactor * bundleBoost);
        widthPx *= 0.62 + 0.38 * macroFactor;
      }

      let base = this.edgeBuf.ensureCapacity(route.segments.length);
      const d = this.edgeBuf.data;
      for (const seg of route.segments) {
        d[base] = seg.x0;
        d[base + 1] = seg.y0;
        d[base + 2] = seg.x1;
        d[base + 3] = seg.y1;
        d[base + 4] = seg.x2;
        d[base + 5] = seg.y2;
        d[base + 6] = seg.x3;
        d[base + 7] = seg.y3;
        d[base + 8] = rgb[0];
        d[base + 9] = rgb[1];
        d[base + 10] = rgb[2];
        d[base + 11] = alpha;
        d[base + 12] = widthPx;
        d[base + 13] = dashMode;
        d[base + 14] = seg.capAndArcMeta;
        base += EDGE_STRIDE;
      }

      if (route.label && !isDimmed) {
        const { text, cx, cy, textW, pillW, pillH, fontSize } = route.label;

        this.pushSolidRect({
          x: cx - pillW * 0.5,
          y: cy - pillH * 0.5,
          w: pillW,
          h: pillH,
          fillR: theme.cardElevated[0],
          fillG: theme.cardElevated[1],
          fillB: theme.cardElevated[2],
          fillA: 0.94,
          borderR: rgb[0],
          borderG: rgb[1],
          borderB: rgb[2],
          borderW: 0.9,
          radiusPx: Math.min(5 * viewport.zoom, 6),
          accentBarPx: 0,
          flags: 0,
          opacity: alpha,
          accentRgb: rgb,
        });

        this.tempGlyphQuads.length = 0;
        this.atlas.layoutSingleLine({
          text,
          x: cx - textW * 0.5,
          y: cy - fontSize * 0.52,
          maxWidth: textW + 4,
          fontSize,
          weight: 'bold',
          out: this.tempGlyphQuads,
        });
        this.pushGlyphQuads(this.tempGlyphQuads, theme.textPrimary, alpha);
      }
    }

    const gl = this.gl;
    gl.useProgram(this.progEdge);
    gl.uniform2f(gl.getUniformLocation(this.progEdge, 'u_cssSize'), this.cssWidth, this.cssHeight);
    gl.uniform3f(
      gl.getUniformLocation(this.progEdge, 'u_viewport'),
      viewport.x,
      viewport.y,
      viewport.zoom,
    );
    gl.uniform1f(gl.getUniformLocation(this.progEdge, 'u_timeSec'), timeSec);

    gl.bindVertexArray(this.edgeVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.edgeInstVbo);
    gl.bufferData(gl.ARRAY_BUFFER, this.edgeBuf.activeSubarray(), gl.DYNAMIC_DRAW);
    gl.drawArraysInstanced(
      gl.TRIANGLE_STRIP,
      0,
      (BEZIER_SEGMENTS + 1) * 2,
      this.edgeBuf.count,
    );

    this.flushSolidBuffer(viewport);
    this.flushGlyphBuffer(viewport);
  }

  private appendCardTypographyAndBadges(
    n: AnimatedNodeRenderState,
    viewport: Viewport,
    theme: ThemeColors,
    opacity: number,
  ): void {
    const screenW = n.width * viewport.zoom;
    // Keep header legible down to tiny thumbnails (~18px wide) with smooth alpha fade
    if (screenW < 18) return;
    const headerAlpha = opacity * Math.min(1, (screenW - 18) / 10);

    const node = n.layout.projected.node;
    const isExpanded = n.layout.projected.isExpandedContainer;
    let headerX = n.worldX + 12;
    const headerY = n.worldY + 11;
    let rightReserved = screenW >= 54 ? 28 : 10; // space for `⋯` menu icon

    // Optional MCP walkthrough #step badge
    if (n.highlightStepNumber !== undefined) {
      const stepLabel = `#${n.highlightStepNumber}`;
      const stepW = this.atlas.measureTextWidth(stepLabel, 10, 'bold') + 10;
      this.pushSolidRect({
        x: headerX,
        y: headerY + 1,
        w: stepW,
        h: 16,
        fillR: COLOR_HIGHLIGHT[0],
        fillG: COLOR_HIGHLIGHT[1],
        fillB: COLOR_HIGHLIGHT[2],
        fillA: 1,
        borderR: COLOR_HIGHLIGHT[0],
        borderG: COLOR_HIGHLIGHT[1],
        borderB: COLOR_HIGHLIGHT[2],
        borderW: 0,
        radiusPx: 8 * viewport.zoom,
        accentBarPx: 0,
        flags: 0,
        opacity: headerAlpha,
        accentRgb: COLOR_HIGHLIGHT,
      });
      this.tempGlyphQuads.length = 0;
      this.atlas.layoutSingleLine({
        text: stepLabel,
        x: headerX + 5,
        y: headerY + 3,
        maxWidth: stepW,
        fontSize: 10,
        weight: 'bold',
        out: this.tempGlyphQuads,
      });
      this.pushGlyphQuads(this.tempGlyphQuads, [1, 1, 1], headerAlpha);
      headerX += stepW + 6;
    }

    // Node Kind Vector Icon
    this.tempGlyphQuads.length = 0;
    this.atlas.pushIconQuad(ICON_GLYPH_BY_KIND[node.kind], headerX, headerY + 1, 13.5, this.tempGlyphQuads);
    this.pushGlyphQuads(this.tempGlyphQuads, n.layout.accentRgb, headerAlpha);
    headerX += 19;

    // Diff status badge (+NEW / ~MOD / -DEL)
    const counts = node.childDiffCounts;
    const hasRolledUpDiff =
      !isExpanded &&
      counts &&
      (counts.added > 0 || counts.modified > 0 || counts.removed > 0);

    let diffBadgeText: string | null = null;
    let diffColor: [number, number, number] = COLOR_MODIFIED;
    if (node.diffStatus === 'added') {
      diffBadgeText = '+NEW';
      diffColor = COLOR_ADDED;
    } else if (node.diffStatus === 'modified' && !hasRolledUpDiff) {
      diffBadgeText = '~MOD';
      diffColor = COLOR_MODIFIED;
    } else if (node.diffStatus === 'removed') {
      diffBadgeText = '-DEL';
      diffColor = COLOR_REMOVED;
    }

    if (diffBadgeText && screenW >= 48) {
      const badgeAlpha = headerAlpha * Math.min(1, (screenW - 48) / 14);
      const bw = this.atlas.measureTextWidth(diffBadgeText, 9.5, 'bold') + 10;
      const bx = n.worldX + n.width - 34 - bw;
      rightReserved += bw + 6;

      this.pushSolidRect({
        x: bx,
        y: headerY + 1,
        w: bw,
        h: 16,
        fillR: theme.cardElevated[0],
        fillG: theme.cardElevated[1],
        fillB: theme.cardElevated[2],
        fillA: 0.95,
        borderR: diffColor[0],
        borderG: diffColor[1],
        borderB: diffColor[2],
        borderW: 0.85,
        radiusPx: 7 * viewport.zoom,
        accentBarPx: 0,
        flags: 0,
        opacity: badgeAlpha,
        accentRgb: diffColor,
      });
      this.tempGlyphQuads.length = 0;
      this.atlas.layoutSingleLine({
        text: diffBadgeText,
        x: bx + 5,
        y: headerY + 3.5,
        maxWidth: bw,
        fontSize: 9.5,
        weight: 'bold',
        out: this.tempGlyphQuads,
      });
      this.pushGlyphQuads(this.tempGlyphQuads, diffColor, badgeAlpha);
    }

    // Card Title
    this.tempGlyphQuads.length = 0;
    this.atlas.layoutSingleLine({
      text: node.label,
      x: headerX,
      y: headerY + 1.5,
      maxWidth: n.worldX + n.width - rightReserved - headerX,
      fontSize: 12.5,
      weight: 'bold',
      out: this.tempGlyphQuads,
    });
    this.pushGlyphQuads(this.tempGlyphQuads, theme.textPrimary, headerAlpha);

    // Top-right `⋯` action button icon
    if (screenW >= 54) {
      const dotsAlpha = headerAlpha * Math.min(1, (screenW - 54) / 16) * 0.85;
      this.tempGlyphQuads.length = 0;
      this.atlas.pushIconQuad(
        MENU_DOTS_GLYPH,
        n.worldX + n.width - 27,
        headerY + 1.5,
        13,
        this.tempGlyphQuads,
      );
      this.pushGlyphQuads(this.tempGlyphQuads, theme.textMuted, dotsAlpha);
    }

    // Keep subkind, description, and footer visible even when zoomed far out (down to ~28px card width)
    if (isExpanded || screenW < 28) return;
    const bodyAlpha = opacity * Math.min(1, (screenW - 28) / 14);

    // Subkind line
    const subkindText = (node.subkind ?? node.kind).toUpperCase();
    this.tempGlyphQuads.length = 0;
    this.atlas.layoutSingleLine({
      text: subkindText,
      x: n.worldX + 12,
      y: n.worldY + 34,
      maxWidth: n.width - 24,
      fontSize: 9.5,
      weight: 'bold',
      out: this.tempGlyphQuads,
    });
    this.pushGlyphQuads(this.tempGlyphQuads, theme.textMuted, bodyAlpha * 0.9);

    // 1-2 line Summary Description
    if (n.layout.summaryText) {
      this.tempGlyphQuads.length = 0;
      this.atlas.layoutWrappedTwoLines({
        text: n.layout.summaryText,
        x: n.worldX + 12,
        y: n.worldY + 51,
        maxWidth: n.width - 24,
        fontSize: 11,
        lineHeight: 15,
        weight: 'regular',
        out: this.tempGlyphQuads,
      });
      this.pushGlyphQuads(this.tempGlyphQuads, theme.textMuted, bodyAlpha);
    }

    // Footer metadata & rolled-up child diff counts
    const footerY = n.worldY + n.height - 22;
    if (n.layout.footerText) {
      this.tempGlyphQuads.length = 0;
      this.atlas.layoutSingleLine({
        text: n.layout.footerText,
        x: n.worldX + 12,
        y: footerY,
        maxWidth: n.width - (hasRolledUpDiff ? 90 : 24),
        fontSize: 10.5,
        weight: 'regular',
        out: this.tempGlyphQuads,
      });
      this.pushGlyphQuads(this.tempGlyphQuads, theme.textMuted, bodyAlpha * 0.88);
    }

    if (hasRolledUpDiff && counts) {
      const parts = [
        counts.added > 0 ? `+${counts.added}` : '',
        counts.modified > 0 ? `~${counts.modified}` : '',
        counts.removed > 0 ? `-${counts.removed}` : '',
      ]
        .filter(Boolean)
        .join(' ');
      const pw = this.atlas.measureTextWidth(parts, 10, 'bold') + 12;
      const px = n.worldX + n.width - 12 - pw;
      const pillTone = counts.added > 0 ? COLOR_ADDED : COLOR_MODIFIED;
      const pillBorder = blendRgb(theme.border, pillTone, 0.55);

      this.pushSolidRect({
        x: px,
        y: footerY - 2,
        w: pw,
        h: 16,
        fillR: theme.cardElevated[0],
        fillG: theme.cardElevated[1],
        fillB: theme.cardElevated[2],
        fillA: 0.95,
        borderR: pillBorder[0],
        borderG: pillBorder[1],
        borderB: pillBorder[2],
        borderW: 0.85,
        radiusPx: 8 * viewport.zoom,
        accentBarPx: 0,
        flags: 0,
        opacity: bodyAlpha,
        accentRgb: pillTone,
      });
      this.tempGlyphQuads.length = 0;
      this.atlas.layoutSingleLine({
        text: parts,
        x: px + 6,
        y: footerY + 0.5,
        maxWidth: pw,
        fontSize: 10,
        weight: 'bold',
        out: this.tempGlyphQuads,
      });
      this.pushGlyphQuads(this.tempGlyphQuads, pillTone, bodyAlpha);
    }
  }

  private pushSolidRect(p: {
    x: number;
    y: number;
    w: number;
    h: number;
    fillR: number;
    fillG: number;
    fillB: number;
    fillA: number;
    borderR: number;
    borderG: number;
    borderB: number;
    borderW: number;
    radiusPx: number;
    accentBarPx: number;
    flags: number;
    opacity: number;
    accentRgb: [number, number, number];
  }): void {
    const base = this.solidBuf.ensureCapacity(1);
    const d = this.solidBuf.data;
    d[base] = p.x;
    d[base + 1] = p.y;
    d[base + 2] = p.w;
    d[base + 3] = p.h;
    d[base + 4] = p.fillR;
    d[base + 5] = p.fillG;
    d[base + 6] = p.fillB;
    d[base + 7] = p.fillA;
    d[base + 8] = p.borderR;
    d[base + 9] = p.borderG;
    d[base + 10] = p.borderB;
    d[base + 11] = p.borderW;
    d[base + 12] = p.radiusPx;
    d[base + 13] = p.accentBarPx;
    d[base + 14] = p.flags;
    d[base + 15] = p.opacity;
    d[base + 16] = p.accentRgb[0];
    d[base + 17] = p.accentRgb[1];
    d[base + 18] = p.accentRgb[2];
  }

  private pushGlyphQuads(
    quads: ReadonlyArray<PositionedGlyphQuad>,
    rgb: [number, number, number],
    alpha: number,
  ): void {
    if (quads.length === 0) return;
    let base = this.glyphBuf.ensureCapacity(quads.length);
    const d = this.glyphBuf.data;
    for (const q of quads) {
      d[base] = q.x;
      d[base + 1] = q.y;
      d[base + 2] = q.w;
      d[base + 3] = q.h;
      d[base + 4] = q.u0;
      d[base + 5] = q.v0;
      d[base + 6] = q.u1;
      d[base + 7] = q.v1;
      d[base + 8] = rgb[0];
      d[base + 9] = rgb[1];
      d[base + 10] = rgb[2];
      d[base + 11] = alpha;
      base += GLYPH_STRIDE;
    }
  }

  private flushSolidBuffer(viewport: Viewport): void {
    if (this.solidBuf.count === 0) return;
    const gl = this.gl;
    gl.useProgram(this.progSolidCard);
    gl.uniform2f(
      gl.getUniformLocation(this.progSolidCard, 'u_cssSize'),
      this.cssWidth,
      this.cssHeight,
    );
    gl.uniform3f(
      gl.getUniformLocation(this.progSolidCard, 'u_viewport'),
      viewport.x,
      viewport.y,
      viewport.zoom,
    );
    gl.bindVertexArray(this.solidVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.solidInstVbo);
    gl.bufferData(gl.ARRAY_BUFFER, this.solidBuf.activeSubarray(), gl.DYNAMIC_DRAW);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.solidBuf.count);
    this.solidBuf.reset();
  }

  private flushGlyphBuffer(viewport: Viewport): void {
    if (this.glyphBuf.count === 0) return;
    const gl = this.gl;

    // Upload any lazily rasterized Unicode glyph rows before drawing
    const dirty = this.atlas.consumeDirtyRows();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.glyphTex);
    if (dirty) {
      const rowCount = dirty.y1 - dirty.y0;
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        0,
        dirty.y0,
        this.atlas.width,
        rowCount,
        gl.RED,
        gl.UNSIGNED_BYTE,
        this.atlas.pixels.subarray(dirty.y0 * this.atlas.width, dirty.y1 * this.atlas.width),
      );
    }

    gl.useProgram(this.progGlyph);
    gl.uniform2f(
      gl.getUniformLocation(this.progGlyph, 'u_cssSize'),
      this.cssWidth,
      this.cssHeight,
    );
    gl.uniform3f(
      gl.getUniformLocation(this.progGlyph, 'u_viewport'),
      viewport.x,
      viewport.y,
      viewport.zoom,
    );
    gl.uniform1i(gl.getUniformLocation(this.progGlyph, 'u_glyphTex'), 0);

    gl.bindVertexArray(this.glyphVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.glyphInstVbo);
    gl.bufferData(gl.ARRAY_BUFFER, this.glyphBuf.activeSubarray(), gl.DYNAMIC_DRAW);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.glyphBuf.count);
    this.glyphBuf.reset();
  }

  private ensureFbos(fbW: number, fbH: number): void {
    if (this.sceneFbo && this.sceneFbo.width === fbW && this.sceneFbo.height === fbH) {
      return;
    }
    const gl = this.gl;
    for (const old of [
      this.sceneFbo,
      this.backdropCopyFbo,
      this.frostPingFbo,
      this.frostPongFbo,
    ]) {
      if (old) {
        gl.deleteFramebuffer(old.fbo);
        gl.deleteTexture(old.tex);
      }
    }

    const halfW = Math.max(2, fbW >> 1);
    const halfH = Math.max(2, fbH >> 1);

    this.sceneFbo = createColorFbo(gl, fbW, fbH);
    this.backdropCopyFbo = createColorFbo(gl, fbW, fbH);
    this.frostPingFbo = createColorFbo(gl, halfW, halfH);
    this.frostPongFbo = createColorFbo(gl, halfW, halfH);
  }
}

function blendRgb(
  a: [number, number, number],
  b: [number, number, number],
  t: number,
): [number, number, number] {
  return [
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    a[2] + (b[2] - a[2]) * t,
  ];
}

function resolveNodeBorderColor(
  n: AnimatedNodeRenderState,
  theme: ThemeColors,
): [number, number, number] {
  if (n.isHighlighted) return COLOR_HIGHLIGHT;
  const ds = n.layout.projected.node.diffStatus;
  // Subtle muted diff rim matching expanded container aesthetic (pic 1) rather than harsh 100% neon stroke
  if (ds === 'added') return blendRgb(theme.border, COLOR_ADDED, 0.38);
  if (ds === 'modified') return blendRgb(theme.border, COLOR_MODIFIED, 0.38);
  if (ds === 'removed') return blendRgb(theme.border, COLOR_REMOVED, 0.42);
  return theme.border;
}

function resolveGlassGlowColor(
  n: AnimatedNodeRenderState,
  theme: ThemeColors,
  isExpandedContainer: boolean,
): [number, number, number] {
  let baseRgb: [number, number, number];
  if (n.isHighlighted) {
    baseRgb = COLOR_HIGHLIGHT;
  } else if (isExpandedContainer) {
    const ds = n.layout.projected.node.diffStatus;
    if (ds === 'added') baseRgb = blendRgb(theme.border, COLOR_ADDED, 0.52);
    else if (ds === 'modified') baseRgb = blendRgb(theme.border, COLOR_MODIFIED, 0.52);
    else if (ds === 'removed') baseRgb = blendRgb(theme.border, COLOR_REMOVED, 0.52);
    else baseRgb = theme.accent;
  } else {
    baseRgb = resolveNodeBorderColor(n, theme);
  }

  const activeMix = Math.max(
    0,
    Math.min(1, Math.max(n.hoverMix, n.selectMix)),
  );
  let rgb = n.isHighlighted ? COLOR_HIGHLIGHT : blendRgb(baseRgb, theme.accent, activeMix);

  if (n.tensionProgress > 0) {
    const tensionCol = n.tensionMode === 'absorb' ? COLOR_MODIFIED : theme.accent;
    rgb = blendRgb(rgb, tensionCol, Math.min(1, n.tensionProgress * 1.35));
  }
  return rgb;
}

function createColorFbo(gl: WebGL2RenderingContext, width: number, height: number): FboTarget {
  const tex = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

  const fbo = gl.createFramebuffer()!;
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  return { fbo, tex, width, height };
}

function bindInstancedAttribs(
  gl: WebGL2RenderingContext,
  strideBytes: number,
  attribs: ReadonlyArray<{ loc: number; size: number; offsetBytes: number }>,
): void {
  for (const a of attribs) {
    gl.enableVertexAttribArray(a.loc);
    gl.vertexAttribPointer(a.loc, a.size, gl.FLOAT, false, strideBytes, a.offsetBytes);
    gl.vertexAttribDivisor(a.loc, 1);
  }
}

function compileProgram(
  gl: WebGL2RenderingContext,
  vertSrc: string,
  fragSrc: string,
): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vertSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fragSrc);
  const prog = gl.createProgram()!;
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);

  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const info = gl.getProgramInfoLog(prog);
    gl.deleteProgram(prog);
    throw new Error(`WebGL2 program link error: ${info}`);
  }
  return prog;
}

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const sh = gl.createShader(type)!;
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(sh);
    gl.deleteShader(sh);
    throw new Error(`WebGL2 shader compile error: ${info}`);
  }
  return sh;
}
