export const FULLSCREEN_TRIANGLE_VERT = `#version 300 es
precision highp float;

out vec2 v_uv;

void main() {
  // Single oversized triangle covering [-1, 1] x [-1, 1] with zero seam
  vec2 pos = vec2(
    (gl_VertexID == 1) ? 3.0 : -1.0,
    (gl_VertexID == 2) ? 3.0 : -1.0
  );
  v_uv = pos * 0.5 + 0.5;
  gl_Position = vec4(pos, 0.0, 1.0);
}
`;

export const DOT_GRID_FRAG = `#version 300 es
precision highp float;

in vec2 v_uv;
uniform vec2 u_cssSize;
uniform vec3 u_viewport; // (vx, vy, zoom)
uniform vec3 u_bgColor;
uniform vec3 u_dotColor;

out vec4 fragColor;

void main() {
  // Convert UV (v_uv.y = 1 at top, 0 at bottom) to top-left CSS pixel coordinates
  vec2 screenPx = vec2(v_uv.x * u_cssSize.x, (1.0 - v_uv.y) * u_cssSize.y);
  float zoom = max(u_viewport.z, 0.001);
  vec2 worldPos = (screenPx - u_viewport.xy) / zoom;

  float spacing = 22.0;
  float screenSpacing = spacing * zoom;
  // Fade grid dots smoothly when zoomed far out to prevent Moire aliasing
  float visibility = smoothstep(5.0, 13.0, screenSpacing);

  vec2 cell = worldPos - spacing * round(worldPos / spacing);
  float distPx = length(cell) * zoom;
  float dotMask = (1.0 - smoothstep(0.65, 1.65, distPx)) * visibility;

  vec3 col = mix(u_bgColor, u_dotColor, dotMask * 0.55);
  fragColor = vec4(col, 1.0);
}
`;

export const KAWASE_BLUR_FRAG = `#version 300 es
precision highp float;

in vec2 v_uv;
uniform sampler2D u_tex;
uniform vec2 u_texelSize;
uniform float u_offset; // 0.0 = direct copy blit, >0.0 = Kawase multi-tap blur

out vec4 fragColor;

void main() {
  if (u_offset <= 0.001) {
    fragColor = texture(u_tex, v_uv);
    return;
  }
  vec2 d = u_texelSize * u_offset;
  vec4 sum = texture(u_tex, v_uv) * 0.28;
  sum += texture(u_tex, clamp(v_uv + vec2(-d.x, -d.y), 0.001, 0.999)) * 0.18;
  sum += texture(u_tex, clamp(v_uv + vec2( d.x, -d.y), 0.001, 0.999)) * 0.18;
  sum += texture(u_tex, clamp(v_uv + vec2(-d.x,  d.y), 0.001, 0.999)) * 0.18;
  sum += texture(u_tex, clamp(v_uv + vec2( d.x,  d.y), 0.001, 0.999)) * 0.18;
  fragColor = sum;
}
`;

/**
 * Instanced Rounded Card / Pill Shader (13 floats per instance):
 * a_rect      (vec4): worldX, worldY, width, height
 * a_fillColor (vec4): r, g, b, a
 * a_borderCol (vec4): r, g, b, borderWidthPx
 * a_extras    (vec4): radiusWorld, topAccentHeightWorld, accentPackedRgbOrDash, flags (bit0=hasAccent, bit1=dashed, bit2=shadow)
 * a_accentCol (vec3): r, g, b
 */
export const SOLID_CARD_VERT = `#version 300 es
precision highp float;

layout(location = 0) in vec2 a_unitQuad;   // [-0.5, 0.5] x [-0.5, 0.5]
layout(location = 1) in vec4 a_rect;       // worldX, worldY, worldW, worldH
layout(location = 2) in vec4 a_fillColor;
layout(location = 3) in vec4 a_borderCol;  // rgb, borderWidthPx
layout(location = 4) in vec4 a_meta;       // radiusPx, accentBarPx, flags, opacity
layout(location = 5) in vec3 a_accentCol;

uniform vec2 u_cssSize;
uniform vec3 u_viewport; // vx, vy, zoom

out vec2 v_localPx;
out vec2 v_halfSizePx;
out vec4 v_fillColor;
out vec4 v_borderCol;
out vec4 v_meta;
out vec3 v_accentCol;

void main() {
  float zoom = u_viewport.z;
  vec2 centerScreen = (a_rect.xy + a_rect.zw * 0.5) * zoom + u_viewport.xy;
  vec2 halfScreen = a_rect.zw * 0.5 * zoom;
  // Expand quad by 10px for soft drop shadow & AA feather
  vec2 padHalf = halfScreen + vec2(10.0);
  vec2 offsetPx = a_unitQuad * (padHalf * 2.0);
  vec2 posScreen = centerScreen + offsetPx;

  vec2 ndc = vec2(
    (posScreen.x / u_cssSize.x) * 2.0 - 1.0,
    1.0 - (posScreen.y / u_cssSize.y) * 2.0
  );
  gl_Position = vec4(ndc, 0.0, 1.0);

  v_localPx = offsetPx;
  v_halfSizePx = halfScreen;
  v_fillColor = a_fillColor;
  v_borderCol = a_borderCol;
  v_meta = a_meta;
  v_accentCol = a_accentCol;
}
`;

export const SOLID_CARD_FRAG = `#version 300 es
precision highp float;

in vec2 v_localPx;
in vec2 v_halfSizePx;
in vec4 v_fillColor;
in vec4 v_borderCol;
in vec4 v_meta; // x=radiusPx, y=accentBarPx, z=flags (1=dashed, 2=shadow), w=opacity
in vec3 v_accentCol;

out vec4 fragColor;

float sdRoundedBox(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + vec2(r);
  return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r;
}

void main() {
  float r = min(v_meta.x, min(v_halfSizePx.x, v_halfSizePx.y));
  float d = sdRoundedBox(v_localPx, v_halfSizePx, r);
  int flags = int(v_meta.z + 0.5);
  bool isDashed = (flags & 1) != 0;
  bool hasShadow = (flags & 2) != 0;

  // Soft ambient drop shadow outside the card
  float shadowAlpha = 0.0;
  if (hasShadow && d > -0.5) {
    float sd = sdRoundedBox(v_localPx - vec2(0.0, 3.0), v_halfSizePx, r);
    shadowAlpha = (1.0 - smoothstep(0.0, 8.5, sd)) * 0.24;
  }

  float cardMask = 1.0 - smoothstep(-0.65, 0.65, d);
  if (cardMask <= 0.001 && shadowAlpha <= 0.001) discard;

  vec3 rgb = v_fillColor.rgb;
  float alpha = v_fillColor.a * cardMask;

  // Top kind accent bar clipped cleanly inside rounded card silhouette
  if (v_meta.y > 0.1) {
    float distFromTop = v_localPx.y + v_halfSizePx.y;
    float accentMask = 1.0 - smoothstep(v_meta.y - 0.6, v_meta.y + 0.6, distFromTop);
    rgb = mix(rgb, v_accentCol, accentMask);
  }

  // Anti-aliased crisp border (solid or dashed)
  float bw = v_borderCol.w;
  if (bw > 0.05) {
    float borderMask = (1.0 - smoothstep(0.0, 0.85, abs(d + bw * 0.5) - bw * 0.5));
    if (isDashed) {
      float perim = (v_localPx.x + v_localPx.y) * 0.35;
      borderMask *= step(0.0, sin(perim));
    }
    rgb = mix(rgb, v_borderCol.rgb, clamp(borderMask, 0.0, 1.0));
    alpha = max(alpha, borderMask * cardMask);
  }

  // Composite card over drop shadow
  vec3 finalRgb = mix(vec3(0.0), rgb, clamp(alpha / max(alpha + shadowAlpha * (1.0 - alpha), 1e-4), 0.0, 1.0));
  float finalA = (alpha + shadowAlpha * (1.0 - alpha)) * v_meta.w;
  fragColor = vec4(finalRgb, finalA);
}
`;

/**
 * Instanced Multi-Pass Liquid Glass Optical Shader:
 * Meniscus/Plateau SDF lens normal + RGB chromatic dispersion + Kawase frost blend
 * + Fresnel specular grazing highlight + state-driven liquid border glow + tension progress bar.
 */
export const LIQUID_GLASS_VERT = `#version 300 es
precision highp float;

layout(location = 0) in vec2 a_unitQuad;
layout(location = 1) in vec4 a_rect;         // worldX, worldY, worldW, worldH
layout(location = 2) in vec4 a_glassParams;  // frost, refractScale, chroma, glowStrength
layout(location = 3) in vec4 a_tintColor;    // rgb, tintAlpha
layout(location = 4) in vec4 a_glowColor;    // rgb, radiusPx
layout(location = 5) in vec4 a_extraParams;  // accentBarPx, tensionProgress, opacity, unused
layout(location = 6) in vec3 a_accentCol;

uniform vec2 u_cssSize;
uniform vec3 u_viewport;

out vec2 v_localPx;
out vec2 v_halfSizePx;
out vec4 v_glassParams;
out vec4 v_tintColor;
out vec4 v_glowColor;
out vec4 v_extraParams;
out vec3 v_accentCol;

void main() {
  float zoom = u_viewport.z;
  vec2 centerScreen = (a_rect.xy + a_rect.zw * 0.5) * zoom + u_viewport.xy;
  vec2 halfScreen = a_rect.zw * 0.5 * zoom;
  // Extra 16px margin around card for outer liquid border halo glow
  vec2 padHalf = halfScreen + vec2(16.0);
  vec2 offsetPx = a_unitQuad * (padHalf * 2.0);
  vec2 posScreen = centerScreen + offsetPx;

  vec2 ndc = vec2(
    (posScreen.x / u_cssSize.x) * 2.0 - 1.0,
    1.0 - (posScreen.y / u_cssSize.y) * 2.0
  );
  gl_Position = vec4(ndc, 0.0, 1.0);

  v_localPx = offsetPx;
  v_halfSizePx = halfScreen;
  v_glassParams = a_glassParams;
  v_tintColor = a_tintColor;
  v_glowColor = a_glowColor;
  v_extraParams = a_extraParams;
  v_accentCol = a_accentCol;
}
`;

export const LIQUID_GLASS_FRAG = `#version 300 es
precision highp float;

uniform sampler2D u_sceneTex;
uniform sampler2D u_frostTex;
uniform vec2 u_fbResolution;
uniform float u_dpr;
uniform float u_bezelWidthPx;
uniform float u_curvature;
uniform float u_refractionPx;

in vec2 v_localPx;
in vec2 v_halfSizePx;
in vec4 v_glassParams;  // x=frost, y=refractScale, z=chroma, w=glowStrength
in vec4 v_tintColor;    // rgb, a
in vec4 v_glowColor;    // rgb, w=radiusPx
in vec4 v_extraParams;  // x=accentBarPx, y=tensionProgress, z=opacity, w=glassPresence
in vec3 v_accentCol;

out vec4 fragColor;

float sdRoundedBox(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + vec2(r);
  return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r;
}

vec2 gradRoundedBox(vec2 p, vec2 b, float r) {
  const float eps = 0.75;
  float dx = sdRoundedBox(p + vec2(eps, 0.0), b, r) - sdRoundedBox(p - vec2(eps, 0.0), b, r);
  float dy = sdRoundedBox(p + vec2(0.0, eps), b, r) - sdRoundedBox(p - vec2(0.0, eps), b, r);
  return vec2(dx, dy) / max(length(vec2(dx, dy)), 1e-4);
}

void main() {
  float r = min(v_glowColor.w, min(v_halfSizePx.x, v_halfSizePx.y));
  float d = sdRoundedBox(v_localPx, v_halfSizePx, r);

  float glowStrength = v_glassParams.w;

  // Outer liquid border halo (outside d > 0)
  if (d > 0.65) {
    float halo = exp(-d * 0.24) * glowStrength * 0.42;
    if (halo <= 0.003) discard;
    fragColor = vec4(v_glowColor.rgb, halo * v_extraParams.z);
    return;
  }

  float edgeAlpha = 1.0 - smoothstep(-0.65, 0.65, d);
  float inwardPx = max(-d, 0.0);
  vec2 normalCss = gradRoundedBox(v_localPx, v_halfSizePx, r);

  // 1. Meniscus / Plateau Lens Profile:
  // Smooth C^2 curved lens inside outer bezelWidthPx, settling into a calm ~7% interior plateau
  // so transit lines bend cleanly at the rim and remain straight & trackable across wide containers.
  float bezel = max(u_bezelWidthPx, 2.0);
  float rimT = clamp(inwardPx / bezel, 0.0, 1.0);
  float meniscus = pow(1.0 - smoothstep(0.0, 1.0, rimT), max(u_curvature, 0.5));
  float plateau = 0.065 * length(v_localPx / max(v_halfSizePx, vec2(1.0)));

  vec2 dispCssPx = normalCss * (meniscus + plateau) * u_refractionPx * v_glassParams.y;
  // Convert CSS downward-Y displacement into OpenGL upward-V FBO texture UV offset
  vec2 offsetUV = (vec2(dispCssPx.x, -dispCssPx.y) * u_dpr) / u_fbResolution;

  // 2. RGB Chromatic Dispersion + Frost Blend
  vec2 screenUV = gl_FragCoord.xy / u_fbResolution;
  float chroma = v_glassParams.z;
  vec2 uvR = clamp(screenUV - offsetUV * (1.0 - chroma), 0.001, 0.999);
  vec2 uvG = clamp(screenUV - offsetUV,                  0.001, 0.999);
  vec2 uvB = clamp(screenUV - offsetUV * (1.0 + chroma), 0.001, 0.999);

  vec3 sharpRGB = vec3(
    texture(u_sceneTex, uvR).r,
    texture(u_sceneTex, uvG).g,
    texture(u_sceneTex, uvB).b
  );
  vec3 frostRGB = vec3(
    texture(u_frostTex, uvR).r,
    texture(u_frostTex, uvG).g,
    texture(u_frostTex, uvB).b
  );
  // Blend smoothly toward dispersive frost inside the curved outer meniscus bevel so high-chroma
  // refraction never projects sharp 1px RGB copies of background ports onto the container rim,
  // while keeping the flat interior plateau at v_glassParams.x for effortless line tracking.
  float frostMix = clamp(v_glassParams.x + meniscus * (0.34 + chroma * 0.85), 0.0, 0.96);
  vec3 glassRGB = mix(sharpRGB, frostRGB, frostMix);

  // 3. Subtle Surface Tint + Top Kind Accent Bar
  glassRGB = mix(glassRGB, v_tintColor.rgb, v_tintColor.a);
  if (v_extraParams.x > 0.1) {
    float distFromTop = v_localPx.y + v_halfSizePx.y;
    float accentMask = (1.0 - smoothstep(v_extraParams.x - 0.6, v_extraParams.x + 0.6, distFromTop)) * 0.85;
    glassRGB = mix(glassRGB, v_accentCol, accentMask);
  }

  // 4. Directional Fresnel Specular Grazing Highlight + Liquid Border Glow
  float glassPresence = clamp(v_extraParams.w, 0.0, 1.0);
  float lightDir = clamp(dot(normalCss, normalize(vec2(-0.55, -0.83))) * 0.5 + 0.5, 0.0, 1.0);
  float fresnel = pow(1.0 - rimT, 3.4) * (0.32 + 0.68 * lightDir) * glassPresence;
  glassRGB += vec3(1.0) * fresnel * (0.11 + 0.16 * glowStrength);

  // Chromatic rim glint right on the curved glass bevel
  vec3 prismTint = mix(vec3(0.45, 0.82, 1.0), vec3(0.95, 0.62, 1.0), 1.0 - lightDir);
  glassRGB += prismTint * pow(1.0 - rimT, 4.5) * chroma * (0.18 + 0.25 * glowStrength) * glassPresence;

  float borderLine = 1.0 - smoothstep(0.0, 1.5, inwardPx);
  float borderMix = mix(1.0, 0.34 + 0.66 * glowStrength, glassPresence);
  glassRGB = mix(glassRGB, v_glowColor.rgb, clamp(borderLine * borderMix, 0.0, 1.0));
  glassRGB += v_glowColor.rgb * pow(1.0 - rimT, 5.2) * 0.32 * glowStrength * glassPresence;

  // 5. Pre-Split / Pre-Absorb Surface-Tension Progress Indicator along bottom rim
  float tensionP = v_extraParams.y;
  if (tensionP > 0.01) {
    float barY = v_halfSizePx.y - 5.0;
    float normX = (v_localPx.x + v_halfSizePx.x - 10.0) / max(v_halfSizePx.x * 2.0 - 20.0, 1.0);
    if (abs(v_localPx.y - barY) < 1.8 && normX >= 0.0 && normX <= tensionP) {
      glassRGB = mix(glassRGB, vec3(0.85, 0.94, 1.0), 0.92);
    }
  }

  fragColor = vec4(glassRGB, edgeAlpha * v_extraParams.z);
}
`;

/**
 * Instanced GPU Cubic Bezier Ribbon Shader:
 * Extrudes a 28-segment triangle strip along cubic Bezier (p0, p1, p2, p3) directly in the vertex shader!
 */
export const BEZIER_EDGE_VERT = `#version 300 es
precision highp float;

layout(location = 0) in vec2 a_stripParam; // x = t in [0..1], y = side in {-1, +1}
layout(location = 1) in vec4 a_p0p1;       // p0.xy, p1.xy (world coords)
layout(location = 2) in vec4 a_p2p3;       // p2.xy, p3.xy (world coords)
layout(location = 3) in vec4 a_color;      // rgba
layout(location = 4) in vec3 a_style;      // x=widthPx, y=dashMode (0=solid, 1=dashed, 2=animatedFlow), z=packed(arcOffsetPx*4 + capMask)

uniform vec2 u_cssSize;
uniform vec3 u_viewport;

out float v_sidePx;
out float v_halfWidthPx;
out float v_arcPx;
out float v_localArcPx;
out float v_totalArcPx;
out float v_dashMode;
out float v_capMask;
out vec4 v_color;

void main() {
  float t = a_stripParam.x;
  float side = a_stripParam.y;
  float zoom = u_viewport.z;

  vec2 p0 = a_p0p1.xy * zoom + u_viewport.xy;
  vec2 p1 = a_p0p1.zw * zoom + u_viewport.xy;
  vec2 p2 = a_p2p3.xy * zoom + u_viewport.xy;
  vec2 p3 = a_p2p3.zw * zoom + u_viewport.xy;

  float u = 1.0 - t;
  vec2 pos = u * u * u * p0
           + 3.0 * u * u * t * p1
           + 3.0 * u * t * t * p2
           + t * t * t * p3;

  vec2 tangent = 3.0 * u * u * (p1 - p0)
               + 6.0 * u * t * (p2 - p1)
               + 3.0 * t * t * (p3 - p2);
  float tLen = length(tangent);
  vec2 dir = tLen > 1e-3 ? tangent / tLen : normalize(p3 - p0 + vec2(1e-3, 0.0));
  vec2 normal = vec2(-dir.y, dir.x);

  float halfW = max(0.65, a_style.x * 0.5);
  float ext = halfW + 1.15; // +1.15px AA feather
  vec2 screenPos = pos + normal * (side * ext);

  vec2 ndc = vec2(
    (screenPos.x / u_cssSize.x) * 2.0 - 1.0,
    1.0 - (screenPos.y / u_cssSize.y) * 2.0
  );
  gl_Position = vec4(ndc, 0.0, 1.0);

  float chordPx = length(p3 - p0);
  float polyPx = length(p1 - p0) + length(p2 - p1) + length(p3 - p2);
  float segArcPx = 0.5 * (chordPx + polyPx);
  float meta = max(a_style.z, 0.0);
  float capMask = mod(meta, 4.0);
  float arcOffsetPx = floor(meta * 0.25);

  v_sidePx = side * ext;
  v_halfWidthPx = halfW;
  v_localArcPx = t * segArcPx;
  v_arcPx = arcOffsetPx + v_localArcPx;
  v_totalArcPx = segArcPx;
  v_dashMode = a_style.y;
  v_capMask = capMask;
  v_color = a_color;
}
`;

export const BEZIER_EDGE_FRAG = `#version 300 es
precision highp float;

uniform float u_timeSec;

in float v_sidePx;
in float v_halfWidthPx;
in float v_arcPx;
in float v_localArcPx;
in float v_totalArcPx;
in float v_dashMode;
in float v_capMask;
in vec4 v_color;

out vec4 fragColor;

void main() {
  float aa = 1.0 - smoothstep(v_halfWidthPx - 0.65, v_halfWidthPx + 0.85, abs(v_sidePx));
  if (aa <= 0.002) discard;

  int mask = int(v_capMask + 0.5);
  float startDistPx = (mask & 1) != 0 ? 1e5 : v_localArcPx;
  float finishDistPx = (mask & 2) != 0 ? 1e5 : max(v_totalArcPx - v_localArcPx, 0.0);
  float endDistPx = min(startDistPx, finishDistPx);
  float capAA = smoothstep(0.0, min(4.5, max(v_totalArcPx * 0.25, 0.5)), endDistPx);

  float dashAlpha = 1.0;
  if (v_dashMode > 1.5) {
    // Animated flowing march for active MCP highlight_path or newly added edges
    float phase = fract((v_arcPx - u_timeSec * 42.0) / 16.0);
    dashAlpha = 0.45 + 0.55 * smoothstep(0.15, 0.35, phase) * (1.0 - smoothstep(0.7, 0.9, phase));
  } else if (v_dashMode > 0.5) {
    // Static dashed line for removed diff edges
    float phase = fract(v_arcPx / 12.0);
    dashAlpha = step(0.38, phase);
  }

  float finalA = v_color.a * aa * capAA * dashAlpha;
  if (finalA <= 0.002) discard;
  fragColor = vec4(v_color.rgb, finalA);
}
`;

/**
 * Instanced SDF Glyph & Vector Icon Shader
 */
export const SDF_GLYPH_VERT = `#version 300 es
precision highp float;

layout(location = 0) in vec2 a_unitCorner; // [0..1] x [0..1]
layout(location = 1) in vec4 a_quadWorld;  // worldX, worldY, worldW, worldH
layout(location = 2) in vec4 a_uvRect;     // u0, v0, u1, v1
layout(location = 3) in vec4 a_color;      // rgba

uniform vec2 u_cssSize;
uniform vec3 u_viewport;

out vec2 v_uv;
out vec4 v_color;

void main() {
  float zoom = u_viewport.z;
  vec2 worldPt = a_quadWorld.xy + a_unitCorner * a_quadWorld.zw;
  vec2 screenPt = worldPt * zoom + u_viewport.xy;

  vec2 ndc = vec2(
    (screenPt.x / u_cssSize.x) * 2.0 - 1.0,
    1.0 - (screenPt.y / u_cssSize.y) * 2.0
  );
  gl_Position = vec4(ndc, 0.0, 1.0);

  v_uv = mix(a_uvRect.xy, a_uvRect.zw, a_unitCorner);
  v_color = a_color;
}
`;

export const SDF_GLYPH_FRAG = `#version 300 es
precision highp float;

uniform sampler2D u_glyphTex;

in vec2 v_uv;
in vec4 v_color;

out vec4 fragColor;

void main() {
  float dist = texture(u_glyphTex, v_uv).r;
  float fw = max(fwidth(dist) * 0.78, 0.018);
  float alpha = smoothstep(0.5 - fw, 0.5 + fw, dist) * v_color.a;
  if (alpha <= 0.004) discard;
  fragColor = vec4(v_color.rgb, alpha);
}
`;
