import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import esbuild from 'esbuild';

const here = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(here, '..');
const distDir = path.join(pkgRoot, 'dist');
const mediaDir = path.join(pkgRoot, 'media');
const uiSrcDist = path.resolve(pkgRoot, '../ui/dist');
const engineCliEntry = path.resolve(pkgRoot, '../engine/src/cli.ts');
const isDev = process.argv.includes('--dev');

const engineReq = createRequire(path.resolve(pkgRoot, '../engine/package.json'));
const treeSitterWasmsPkg = path.dirname(engineReq.resolve('tree-sitter-wasms/package.json'));
const webTreeSitterPkg = path.dirname(engineReq.resolve('web-tree-sitter/package.json'));

async function build() {
  await fs.rm(distDir, { recursive: true, force: true });
  await fs.mkdir(distDir, { recursive: true });
  await fs.mkdir(mediaDir, { recursive: true });

  // 1. Bundle VS Code extension host entrypoint (CommonJS)
  await esbuild.build({
    entryPoints: [path.join(pkgRoot, 'src/extension.ts')],
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    mainFields: ['module', 'main'],
    logOverride: { 'empty-import-meta': 'silent' },
    outfile: path.join(distDir, 'extension.cjs'),
    external: ['vscode'],
    minify: !isDev,
    sourcemap: isDev,
  });

  // 2. Bundle standalone MCP / CLI runner so `SysGraph: Configure MCP Server` works inside packaged .vsix
  await esbuild.build({
    entryPoints: [engineCliEntry],
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    mainFields: ['module', 'main'],
    logOverride: { 'empty-import-meta': 'silent' },
    outfile: path.join(distDir, 'mcp-cli.cjs'),
    minify: !isDev,
    sourcemap: false,
  });

  // 3. Copy built @sysgraph/ui assets into dist/ui
  await fs.cp(uiSrcDist, path.join(distDir, 'ui'), { recursive: true });

  // 4. Copy WASM runtime & grammars into dist/wasms
  const wasmsOut = path.join(distDir, 'wasms');
  await fs.mkdir(wasmsOut, { recursive: true });
  await fs.copyFile(
    path.join(webTreeSitterPkg, 'tree-sitter.wasm'),
    path.join(wasmsOut, 'tree-sitter.wasm'),
  );
  for (const lang of ['typescript', 'tsx', 'javascript', 'python', 'java', 'cpp']) {
    await fs.copyFile(
      path.join(treeSitterWasmsPkg, 'out', `tree-sitter-${lang}.wasm`),
      path.join(wasmsOut, `tree-sitter-${lang}.wasm`),
    );
  }

  // 5. Ensure crisp 256x256 PNG Marketplace icon exists at media/icon.png
  await generateExtensionIconPng(path.join(mediaDir, 'icon.png'));

  console.log('Built sysgraph-vscode extension bundle in', distDir);
}

/**
 * Generates a sharp 256x256 RGBA PNG extension icon using pure Node buffers + zlib (zero native deps).
 */
async function generateExtensionIconPng(outPath) {
  const W = 256;
  const H = 256;
  const rgba = new Uint8Array(W * H * 4);

  const sdRoundRect = (px, py, cx, cy, hw, hh, r) => {
    const qx = Math.abs(px - cx) - hw + r;
    const qy = Math.abs(py - cy) - hh + r;
    return Math.min(Math.max(qx, qy), 0) + Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) - r;
  };

  const sdSegment = (px, py, ax, ay, bx, by) => {
    const pax = px - ax;
    const pay = py - ay;
    const bax = bx - ax;
    const bay = by - ay;
    const h = Math.max(0, Math.min(1, (pax * bax + pay * bay) / (bax * bax + bay * bay)));
    return Math.hypot(pax - bax * h, pay - bay * h);
  };

  const smoothstep = (e0, e1, x) => {
    const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0)));
    return t * t * (3 - 2 * t);
  };

  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const idx = (y * W + x) * 4;
      const dBg = sdRoundRect(x + 0.5, y + 0.5, 128, 128, 114, 114, 46);
      const bgAlpha = 1 - smoothstep(-0.9, 0.9, dBg);
      if (bgAlpha <= 0.002) continue;

      // Deep slate-navy gradient + top-left liquid glass highlight
      const u = x / W;
      const v = y / H;
      let r = 13 + 14 * (1 - v) + 8 * (1 - u);
      let g = 20 + 22 * (1 - v) + 12 * (1 - u);
      let b = 34 + 38 * (1 - v) + 18 * (1 - u);

      // Background border glow
      const bgRim = 1 - smoothstep(0, 3.2, Math.abs(dBg + 1.6));
      r += bgRim * 58;
      g += bgRim * 118;
      b += bgRim * 210;

      // Graph edges connecting 3 Liquid Glass node cards
      const eTop = sdSegment(x, y, 102, 82, 154, 82);
      const eLeft = sdSegment(x, y, 74, 106, 114, 154);
      const eRight = sdSegment(x, y, 182, 106, 142, 154);
      const edgeDist = Math.min(eTop, eLeft, eRight);
      const edgeMask = 1 - smoothstep(2.4, 4.2, edgeDist);
      r = r * (1 - edgeMask) + 96 * edgeMask;
      g = g * (1 - edgeMask) + 165 * edgeMask;
      b = b * (1 - edgeMask) + 250 * edgeMask;

      // Three rounded Liquid Glass node cards (top-left, top-right, bottom-center)
      const nodes = [
        [74, 82, [56, 189, 248]],    // Service cyan
        [182, 82, [245, 158, 11]],   // Module amber
        [128, 174, [168, 85, 247]],  // Highlight violet
      ];

      for (const [nx, ny, accent] of nodes) {
        const dn = sdRoundRect(x + 0.5, y + 0.5, nx, ny, 34, 24, 10);
        const cardA = 1 - smoothstep(-0.8, 0.8, dn);
        if (cardA > 0) {
          let cr = 24 + (1 - (y - (ny - 24)) / 48) * 18;
          let cg = 34 + (1 - (y - (ny - 24)) / 48) * 24;
          let cb = 54 + (1 - (y - (ny - 24)) / 48) * 34;

          // Top kind accent bar
          if (y - (ny - 24) < 6.5) {
            cr = accent[0];
            cg = accent[1];
            cb = accent[2];
          }

          // Crisp rim glow
          const rim = 1 - smoothstep(0, 2.2, Math.abs(dn + 1.1));
          cr = cr * (1 - rim * 0.8) + accent[0] * rim * 0.85;
          cg = cg * (1 - rim * 0.8) + accent[1] * rim * 0.85;
          cb = cb * (1 - rim * 0.8) + accent[2] * rim * 0.85;

          r = r * (1 - cardA) + cr * cardA;
          g = g * (1 - cardA) + cg * cardA;
          b = b * (1 - cardA) + cb * cardA;
        }
      }

      rgba[idx] = Math.max(0, Math.min(255, Math.round(r)));
      rgba[idx + 1] = Math.max(0, Math.min(255, Math.round(g)));
      rgba[idx + 2] = Math.max(0, Math.min(255, Math.round(b)));
      rgba[idx + 3] = Math.max(0, Math.min(255, Math.round(bgAlpha * 255)));
    }
  }

  // Encode standard PNG file
  const rawScanlines = Buffer.alloc(H * (1 + W * 4));
  for (let y = 0; y < H; y++) {
    const rowOut = y * (1 + W * 4);
    rawScanlines[rowOut] = 0; // Filter type 0 (None)
    Buffer.from(rgba.buffer, y * W * 4, W * 4).copy(rawScanlines, rowOut + 1);
  }
  const compressed = zlib.deflateSync(rawScanlines, { level: 9 });

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0);
  ihdr.writeUInt32BE(H, 4);
  ihdr[8] = 8; // 8-bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', compressed),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
  await fs.writeFile(outPath, png);
}

function makePngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

build().catch((err) => {
  console.error(err);
  process.exit(1);
});
