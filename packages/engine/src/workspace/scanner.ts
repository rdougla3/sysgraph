import fs from 'node:fs/promises';
import path from 'node:path';
import ignore, { type Ignore } from 'ignore';
import picomatch from 'picomatch';
import type { WorkspaceRoot } from '@sysgraph/schema';
import { toPosixPath, type VirtualFile } from '../types.js';

const ALWAYS_IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  'dist',
  'dist-cloudflare',
  'build',
  'cmake-build-debug',
  'cmake-build-release',
  'cmake-build-relwithdebinfo',
  'cmake-build-minsizerel',
  'out',
  'coverage',
  '.wrangler',
  '.astro',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
  '.parcel-cache',
  'playwright-report',
  'test-results',
  '.vite-hooks',
  'target',
  '.angular',
  '.gradle',
  '.mvn',
]);

const MAX_FILE_SIZE_BYTES = 1_500_000; // Skip UTF-8 text parsing on huge bundles/blobs > 1.5MB

const BINARY_RESOURCE_EXT_RE =
  /\.(?:png|jpe?g|gif|webp|ico|bmp|tiff?|avif|glb|ply|stl|obj|fbx|usdc|usd|spv|onnx|pt|pth|safetensors|bin|dat|p12|pfx|der|woff2?|ttf|otf|eot|pdf|zip|tar|gz|tgz|bz2|xz|7z|rar|so|dll|dylib|a|lib|o|obj|exe|wasm|mp4|webm|mov|avi|mkv|mp3|wav|ogg|flac|h264|h265|hevc)$/i;

export function isBinaryResourcePath(relPath: string): boolean {
  return BINARY_RESOURCE_EXT_RE.test(relPath);
}

export function normalizeWorkspaceRoots(rootPaths: string[]): WorkspaceRoot[] {
  const seen = new Set<string>();
  const usedIds = new Set<string>();
  const roots: WorkspaceRoot[] = [];

  for (const rawPath of rootPaths) {
    const resolved = path.resolve(rawPath);
    if (seen.has(resolved)) continue;
    seen.add(resolved);

    const baseName = path.basename(resolved) || 'workspace';
    let slug = baseName.toLowerCase().replace(/[^a-z0-9_-]+/g, '-');
    if (!slug) slug = 'repo';
    let uniqueId = slug;
    let counter = 2;
    while (usedIds.has(uniqueId)) {
      uniqueId = `${slug}-${counter++}`;
    }
    usedIds.add(uniqueId);

    roots.push({
      id: uniqueId,
      name: baseName,
      path: resolved,
    });
  }
  return roots;
}

export async function scanWorkspaceFiles(
  roots: WorkspaceRoot[],
  extraIgnoreGlobs: string[] = [],
): Promise<VirtualFile[]> {
  const isExtraIgnored =
    extraIgnoreGlobs.length > 0 ? picomatch(extraIgnoreGlobs, { dot: true }) : null;
  const allFiles: VirtualFile[] = [];

  for (const root of roots) {
    const ig = ignore();
    try {
      const gitignoreContent = await fs.readFile(path.join(root.path, '.gitignore'), 'utf8');
      ig.add(gitignoreContent);
    } catch {
      // No .gitignore at root; rely on default directory exclusions
    }

    await walkDirectory(root, root.path, ig, isExtraIgnored, allFiles);
  }

  allFiles.sort((a, b) =>
    a.repoId === b.repoId ? a.relPath.localeCompare(b.relPath) : a.repoId.localeCompare(b.repoId),
  );
  return allFiles;
}

async function walkDirectory(
  root: WorkspaceRoot,
  currentDir: string,
  ig: Ignore,
  isExtraIgnored: ((str: string) => boolean) | null,
  out: VirtualFile[],
): Promise<void> {
  let entries;
  try {
    entries = await fs.readdir(currentDir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;

    const absPath = path.join(currentDir, entry.name);
    const relPath = toPosixPath(path.relative(root.path, absPath));
    if (!relPath) continue;

    if (entry.isDirectory()) {
      if (ALWAYS_IGNORED_DIRS.has(entry.name)) continue;
      // Do NOT let .gitignore skip .github/workflows or .env.example; keep .env* metadata scannable safely
      if (entry.name !== '.github' && ig.ignores(`${relPath}/`)) continue;
      if (isExtraIgnored?.(relPath) || isExtraIgnored?.(`${relPath}/`)) continue;
      await walkDirectory(root, absPath, ig, isExtraIgnored, out);
      continue;
    }

    if (!entry.isFile()) continue;

    const isEnvFile = /^\.env(\.|$)|^\.dev\.vars(\.|$)/.test(entry.name);
    if (!isEnvFile && ig.ignores(relPath)) continue;
    if (isExtraIgnored?.(relPath)) continue;

    let stat;
    try {
      stat = await fs.stat(absPath);
    } catch {
      continue;
    }
    const isBinary = isBinaryResourcePath(relPath) || stat.size > MAX_FILE_SIZE_BYTES;

    let cachedContent: string | undefined;
    out.push({
      repoId: root.id,
      repoName: root.name,
      repoRoot: root.path,
      relPath,
      absPath,
      sizeBytes: stat.size,
      isBinary,
      contentHash: `${stat.size}:${Math.trunc(stat.mtimeMs)}`,
      readText: async () => {
        if (isBinary) {
          return '';
        }
        if (cachedContent === undefined) {
          cachedContent = await fs.readFile(absPath, 'utf8');
        }
        return cachedContent;
      },
    });
  }
}
