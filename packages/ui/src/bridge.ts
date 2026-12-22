import type {
  ClientToServerMessage,
  HostToWebviewMessage,
  ServerToClientMessage,
  WebviewToHostMessage,
} from '@sysgraph/schema';

interface BootstrapConfig {
  wsUrl?: string;
  apiBaseUrl?: string;
  token?: string;
  theme?: 'light' | 'dark';
}

interface VsCodeApi {
  postMessage(msg: WebviewToHostMessage): void;
}

declare global {
  interface Window {
    __SYSGRAPH_CONFIG__?: BootstrapConfig;
    acquireVsCodeApi?: () => VsCodeApi;
  }
}

let cachedVsCodeApi: VsCodeApi | null | undefined;

export function getVsCodeApi(): VsCodeApi | null {
  if (cachedVsCodeApi === undefined) {
    cachedVsCodeApi =
      typeof window !== 'undefined' && typeof window.acquireVsCodeApi === 'function'
        ? window.acquireVsCodeApi()
        : null;
  }
  return cachedVsCodeApi;
}

export function resolveWsUrl(): string | null {
  if (typeof window === 'undefined') return null;
  if (window.__SYSGRAPH_CONFIG__?.wsUrl) {
    return window.__SYSGRAPH_CONFIG__.wsUrl;
  }
  const params = new URLSearchParams(window.location.search);
  const explicitWs = params.get('wsUrl');
  if (explicitWs) return explicitWs;
  const token = params.get('token') ?? window.__SYSGRAPH_CONFIG__?.token;
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  if (window.location.host) {
    return `${proto}//${window.location.host}/ws${token ? `?token=${encodeURIComponent(token)}` : ''}`;
  }
  return null;
}

export class DaemonSocketClient {
  private ws: WebSocket | null = null;
  private reconnectTimer: number | null = null;
  private stopped = false;

  constructor(
    private readonly wsUrl: string,
    private readonly onMessage: (msg: ServerToClientMessage) => void,
    private readonly onStatusChange?: (connected: boolean) => void,
  ) {}

  connect(): void {
    this.stopped = false;
    try {
      this.ws = new WebSocket(this.wsUrl);
      this.ws.onopen = () => {
        this.onStatusChange?.(true);
      };
      this.ws.onmessage = (ev) => {
        try {
          const parsed = JSON.parse(String(ev.data)) as ServerToClientMessage;
          this.onMessage(parsed);
        } catch {
          // Ignore malformed frame
        }
      };
      this.ws.onclose = () => {
        this.onStatusChange?.(false);
        this.ws = null;
        if (!this.stopped) {
          this.reconnectTimer = window.setTimeout(() => this.connect(), 1200);
        }
      };
      this.ws.onerror = () => {
        this.ws?.close();
      };
    } catch {
      this.onStatusChange?.(false);
    }
  }

  send(msg: ClientToServerMessage): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  disconnect(): void {
    this.stopped = true;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.ws?.close();
    this.ws = null;
  }
}

export async function copyTextToClipboard(
  text: string,
  notification?: string,
): Promise<boolean> {
  const vscode = getVsCodeApi();
  if (vscode) {
    vscode.postMessage({ type: 'copy_clipboard', text, notification });
    return true;
  }
  if (typeof navigator !== 'undefined' && navigator.clipboard) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

export function openSourceFileInEditor(
  opts: {
    filePath: string;
    absPath?: string;
    repoId?: string;
    line?: number;
  },
  socketClient?: DaemonSocketClient | null,
): void {
  const vscode = getVsCodeApi();
  if (vscode) {
    vscode.postMessage({
      type: 'open_file',
      filePath: opts.filePath,
      absPath: opts.absPath,
      repoId: opts.repoId,
      line: opts.line,
    });
    return;
  }

  // Browser / built-in Simple Browser mode: route through the local SysGraph daemon so the Extension Host
  // (or local IDE CLI) opens the file natively without blocked `vscode://` iframe popups!
  if (socketClient) {
    socketClient.send({
      type: 'open_file',
      filePath: opts.filePath,
      absPath: opts.absPath,
      repoId: opts.repoId,
      line: opts.line,
    });
    return;
  }

  if (opts.absPath && typeof window !== 'undefined') {
    const uri = `vscode://file${opts.absPath.startsWith('/') ? '' : '/'}${opts.absPath}${opts.line ? `:${opts.line}` : ''}`;
    window.open(uri, '_blank', 'noopener,noreferrer');
  }
}

export function resolveStandaloneBrowserUrl(): string | null {
  if (typeof window === 'undefined' || !getVsCodeApi()) return null;
  const base = window.__SYSGRAPH_CONFIG__?.apiBaseUrl?.replace(/\/+$/, '');
  const token = window.__SYSGRAPH_CONFIG__?.token;
  if (!base) return null;
  return token ? `${base}/?token=${encodeURIComponent(token)}` : `${base}/`;
}

export function openExternalUrl(url: string): void {
  const vscode = getVsCodeApi();
  if (vscode) {
    vscode.postMessage({ type: 'open_external', url });
    return;
  }
  if (typeof window !== 'undefined') {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}

export function subscribeHostMessages(
  handler: (msg: HostToWebviewMessage) => void,
): () => void {
  if (typeof window === 'undefined') return () => undefined;
  const listener = (ev: MessageEvent) => {
    if (ev.data && typeof ev.data === 'object' && typeof ev.data.type === 'string') {
      if (ev.data.type === 'reveal_file') {
        handler(ev.data as HostToWebviewMessage);
      }
    }
  };
  window.addEventListener('message', listener);
  return () => window.removeEventListener('message', listener);
}
