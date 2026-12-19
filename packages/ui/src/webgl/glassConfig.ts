export interface LiquidGlassSettings {
  /** Outer meniscus lens width in screen pixels ("low bezel") */
  bezelWidthPx: number;
  /** Curvature exponent controlling smooth meniscus-to-plateau falloff ("medium/high curvature") */
  curvature: number;
  /** Base UV refraction displacement in screen pixels ("medium/low refraction" to keep lines trackable) */
  refractionPx: number;
  /** RGB refractive-index separation ("medium/high chroma" for prismatic border distinction) */
  chroma: number;

  /** Resting expanded container (Z = 1.0): low frost & calm chroma to avoid nested glass mud */
  expandedFrost: number;
  expandedRefractionScale: number;
  expandedChromaScale: number;
  expandedBorderGlow: number;

  /** Hovered state (Z = 2.1): similar frost to selected (slightly less) + subtle liquid border glow */
  hoverFrost: number;
  hoverBorderGlow: number;

  /** Selected state (Z = 2.0): elevated above transit edges */
  selectedFrost: number;
  selectedBorderGlow: number;

  /** Surface-tension "about to pop" override (Z = 2.5): strongest glow */
  tensionBorderGlow: number;
}

export const DEFAULT_LIQUID_GLASS_SETTINGS: LiquidGlassSettings = {
  bezelWidthPx: 24,
  curvature: 2.6,
  refractionPx: 11.5,
  chroma: 0.44,

  expandedFrost: 0.16,
  expandedRefractionScale: 0.36,
  expandedChromaScale: 0.2,
  expandedBorderGlow: 0.16,

  hoverFrost: 0.34,
  hoverBorderGlow: 0.46,

  selectedFrost: 0.44,
  selectedBorderGlow: 0.68,

  tensionBorderGlow: 1.0,
};
