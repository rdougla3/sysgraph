import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export interface DaemonRegistryEntry {
  workspaceKey: string;
  rootPaths: string[];
  port: number;
  token: string;
  pid: number;
  startedAt: string;
  lastActiveAt?: string;
}

interface RegistryFile {
  daemons: Record<string, DaemonRegistryEntry>;
}

export function computeWorkspaceKey(rootPaths: string[]): string {
  return rootPaths
    .map((p) => path.resolve(p))
    .sort()
    .join('|');
}

function getRegistryFilePath(): string {
  const cacheBase = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  return path.join(cacheBase, 'sysgraph', 'daemons.json');
}

async function readRegistryFile(): Promise<RegistryFile> {
  try {
    const raw = await fs.readFile(getRegistryFilePath(), 'utf8');
    const parsed = JSON.parse(raw) as RegistryFile;
    if (parsed && typeof parsed.daemons === 'object') {
      return parsed;
    }
  } catch {
    // Missing or unreadable registry
  }
  return { daemons: {} };
}

async function writeRegistryFile(data: RegistryFile): Promise<void> {
  const filePath = getRegistryFilePath();
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  await fs.writeFile(filePath, JSON.stringify(data, null, 2), {
    encoding: 'utf8',
    mode: 0o600,
  });
}

export async function registerDaemon(entry: DaemonRegistryEntry): Promise<void> {
  const reg = await readRegistryFile();
  reg.daemons[entry.workspaceKey] = {
    ...entry,
    lastActiveAt: entry.lastActiveAt ?? entry.startedAt,
  };
  await writeRegistryFile(reg);
}

export async function touchDaemonActivity(workspaceKey: string): Promise<void> {
  const reg = await readRegistryFile();
  const existing = reg.daemons[workspaceKey];
  if (existing) {
    existing.lastActiveAt = new Date().toISOString();
    await writeRegistryFile(reg);
  }
}

export async function unregisterDaemon(workspaceKey: string, pid: number): Promise<void> {
  const reg = await readRegistryFile();
  const existing = reg.daemons[workspaceKey];
  if (existing && existing.pid === pid) {
    delete reg.daemons[workspaceKey];
    await writeRegistryFile(reg);
  }
}

export async function findActiveDaemon(rootPaths: string[]): Promise<DaemonRegistryEntry | null> {
  const reg = await readRegistryFile();
  const resolvedTargets = rootPaths.map((p) => path.resolve(p));
  const exactKey = computeWorkspaceKey(resolvedTargets);

  const candidates: DaemonRegistryEntry[] = [];
  if (reg.daemons[exactKey]) {
    candidates.push(reg.daemons[exactKey]!);
  }
  // Also match multi-root daemons that include any of the requested rootPaths
  for (const [key, entry] of Object.entries(reg.daemons)) {
    if (key === exactKey) continue;
    if (entry.rootPaths.some((rp) => resolvedTargets.includes(rp))) {
      candidates.push(entry);
    }
  }

  let dirty = false;
  for (const candidate of candidates) {
    const alive = await probeDaemonHealth(candidate.port, candidate.token);
    if (alive) {
      if (dirty) await writeRegistryFile(reg);
      return candidate;
    }
    delete reg.daemons[candidate.workspaceKey];
    dirty = true;
  }

  if (dirty) {
    await writeRegistryFile(reg);
  }
  return null;
}

export async function findMostRecentActiveDaemon(): Promise<DaemonRegistryEntry | null> {
  const reg = await readRegistryFile();
  const entries = Object.values(reg.daemons).sort((a, b) => {
    const ta = a.lastActiveAt ?? a.startedAt;
    const tb = b.lastActiveAt ?? b.startedAt;
    return tb.localeCompare(ta);
  });

  let dirty = false;
  for (const candidate of entries) {
    const alive = await probeDaemonHealth(candidate.port, candidate.token);
    if (alive) {
      if (dirty) await writeRegistryFile(reg);
      return candidate;
    }
    delete reg.daemons[candidate.workspaceKey];
    dirty = true;
  }

  if (dirty) {
    await writeRegistryFile(reg);
  }
  return null;
}

async function probeDaemonHealth(port: number, token: string): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 600);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: controller.signal,
    });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
