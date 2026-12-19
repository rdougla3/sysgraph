import ElkInlineWorker from './elk.worker.js?worker&inline';
import type { ElkWorkerRequest, ElkWorkerResponse } from './elk.worker.js';
import { computeSceneLayout, type SceneLayoutResult } from './elkLayout.js';
import type { ProjectedSubgraph } from './semanticZoom.js';

interface PendingLayoutEntry {
  subgraph: ProjectedSubgraph;
  savedPositions: Record<string, { x: number; y: number }>;
  resolve: (res: SceneLayoutResult) => void;
  reject: (err: Error) => void;
  watchdog: ReturnType<typeof setTimeout>;
}

export class ElkWorkerClient {
  private worker: Worker | null = null;
  private workerHealthy = false;
  private nextReqId = 1;
  private pending = new Map<number, PendingLayoutEntry>();

  constructor() {
    // Under VS Code `vscode-webview://` origins, inline blob:/data: module workers can fail asynchronously;
    // skip worker creation directly on vscode-webview: protocol or recover seamlessly on error/timeout.
    const isVsCodeWebviewOrigin =
      typeof window !== 'undefined' && window.location?.protocol === 'vscode-webview:';

    if (typeof Worker !== 'undefined' && !isVsCodeWebviewOrigin) {
      try {
        this.worker = new ElkInlineWorker();
        this.worker.onmessage = (ev: MessageEvent<ElkWorkerResponse>) => {
          this.workerHealthy = true;
          const { reqId, layout, error } = ev.data;
          const entry = this.pending.get(reqId);
          if (!entry) return;
          clearTimeout(entry.watchdog);
          this.pending.delete(reqId);
          if (error || !layout) {
            // Fallback to main-thread layout rather than leaving canvas empty
            void computeSceneLayout(entry.subgraph, entry.savedPositions).then(
              entry.resolve,
              entry.reject,
            );
          } else {
            entry.resolve(layout);
          }
        };
        this.worker.onerror = (ev) => {
          ev.preventDefault?.();
          this.fallbackAllPendingToMainThread();
        };
        this.worker.onmessageerror = () => {
          this.fallbackAllPendingToMainThread();
        };
      } catch {
        this.worker = null;
      }
    }
  }

  async layout(
    subgraph: ProjectedSubgraph,
    savedPositions: Record<string, { x: number; y: number }> = {},
  ): Promise<SceneLayoutResult> {
    if (!this.worker) {
      return computeSceneLayout(subgraph, savedPositions);
    }

    const reqId = this.nextReqId++;
    return new Promise<SceneLayoutResult>((resolve, reject) => {
      // If an inline worker silently stalls before proving healthy (e.g. sandboxed iframe), fallback within 900ms
      const timeoutMs = this.workerHealthy ? 12000 : 900;
      const watchdog = setTimeout(() => {
        if (this.pending.has(reqId)) {
          this.fallbackAllPendingToMainThread();
        }
      }, timeoutMs);

      this.pending.set(reqId, {
        subgraph,
        savedPositions,
        resolve,
        reject,
        watchdog,
      });

      try {
        const msg: ElkWorkerRequest = { reqId, subgraph, savedPositions };
        this.worker!.postMessage(msg);
      } catch {
        this.fallbackAllPendingToMainThread();
      }
    });
  }

  private fallbackAllPendingToMainThread(): void {
    if (this.worker) {
      try {
        this.worker.terminate();
      } catch {
        // Ignore terminate errors
      }
      this.worker = null;
    }

    const entries = Array.from(this.pending.values());
    this.pending.clear();
    for (const entry of entries) {
      clearTimeout(entry.watchdog);
      void computeSceneLayout(entry.subgraph, entry.savedPositions).then(
        entry.resolve,
        entry.reject,
      );
    }
  }

  dispose(): void {
    if (this.worker) {
      try {
        this.worker.terminate();
      } catch {
        // Ignore
      }
      this.worker = null;
    }
    for (const entry of this.pending.values()) {
      clearTimeout(entry.watchdog);
    }
    this.pending.clear();
  }
}
