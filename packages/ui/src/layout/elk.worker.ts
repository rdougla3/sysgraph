import { computeSceneLayout, type SceneLayoutResult } from './elkLayout.js';
import type { ProjectedSubgraph } from './semanticZoom.js';

export interface ElkWorkerRequest {
  reqId: number;
  subgraph: ProjectedSubgraph;
  savedPositions: Record<string, { x: number; y: number }>;
}

export interface ElkWorkerResponse {
  reqId: number;
  layout?: SceneLayoutResult;
  error?: string;
}

const workerScope = self as unknown as {
  onmessage: ((ev: MessageEvent<ElkWorkerRequest>) => void) | null;
  postMessage: (msg: ElkWorkerResponse) => void;
};

workerScope.onmessage = (ev: MessageEvent<ElkWorkerRequest>) => {
  const { reqId, subgraph, savedPositions } = ev.data;
  void computeSceneLayout(subgraph, savedPositions)
    .then((layout) => {
      workerScope.postMessage({ reqId, layout });
    })
    .catch((err: unknown) => {
      workerScope.postMessage({
        reqId,
        error: err instanceof Error ? err.message : String(err),
      });
    });
};
