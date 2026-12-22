import { AlertTriangle, ExternalLink, FileQuestion, FolderOpen, Globe } from 'lucide-react';

export const SYSGRAPH_ISSUES_URL = 'https://github.com/rdougla3/sysgraph/issues';
export const SYSGRAPH_REPO_URL = 'https://github.com/rdougla3/sysgraph';

export type CanvasNoticeKind =
  | 'webgl_unavailable'
  | 'no_parsable_content'
  | 'empty_workspace';

export interface CanvasNoticeBannerProps {
  kind: CanvasNoticeKind;
  scannedFiles?: number;
  standaloneBrowserUrl?: string | null;
  onOpenExternalUrl: (url: string) => void;
}

export function CanvasNoticeBanner({
  kind,
  scannedFiles = 0,
  standaloneBrowserUrl,
  onOpenExternalUrl,
}: CanvasNoticeBannerProps) {
  if (kind === 'webgl_unavailable') {
    return (
      <div className="sg-canvas-notice-overlay" role="alert">
        <div className="sg-canvas-notice-card">
          <div className="sg-canvas-notice-header">
            <span className="sg-canvas-notice-icon sg-canvas-notice-icon-warn" aria-hidden="true">
              <AlertTriangle size={18} />
            </span>
            <h2 className="sg-canvas-notice-title">WebGL2 GPU Acceleration Unavailable</h2>
          </div>
          <p className="sg-canvas-notice-body">
            SysGraph requires WebGL2 to render the interactive architecture canvas. Hardware
            acceleration appears to be disabled in this editor environment (for example, when
            running inside a sandboxed or Snap package without host GPU driver bindings).
          </p>
          <div className="sg-canvas-notice-actions">
            {standaloneBrowserUrl && (
              <button
                type="button"
                className="sg-btn sg-btn-primary"
                onClick={() => onOpenExternalUrl(standaloneBrowserUrl)}
              >
                <Globe size={13} aria-hidden="true" />
                Open Canvas in External Browser
              </button>
            )}
            <button
              type="button"
              className="sg-btn"
              onClick={() => onOpenExternalUrl(SYSGRAPH_ISSUES_URL)}
            >
              <ExternalLink size={13} aria-hidden="true" />
              Report Environment Issue
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (kind === 'no_parsable_content') {
    const fileLabel = `${scannedFiles.toLocaleString()} ${scannedFiles === 1 ? 'file' : 'files'}`;
    return (
      <div className="sg-canvas-notice-overlay" role="status">
        <div className="sg-canvas-notice-card">
          <div className="sg-canvas-notice-header">
            <span className="sg-canvas-notice-icon" aria-hidden="true">
              <FileQuestion size={18} />
            </span>
            <h2 className="sg-canvas-notice-title">
              No Supported Languages or Manifests Detected
            </h2>
          </div>
          <p className="sg-canvas-notice-body">
            SysGraph scanned {fileLabel} in this workspace without finding a supported language
            grammar or infrastructure manifest. Need support for another language, build system, or
            framework? Open a feature request on GitHub — or contribute an extractor and submit a
            pull request.
          </p>
          <div className="sg-canvas-notice-actions">
            <button
              type="button"
              className="sg-btn sg-btn-primary"
              onClick={() => onOpenExternalUrl(SYSGRAPH_ISSUES_URL)}
            >
              <ExternalLink size={13} aria-hidden="true" />
              Request Language or Framework
            </button>
            <button
              type="button"
              className="sg-btn"
              onClick={() => onOpenExternalUrl(SYSGRAPH_REPO_URL)}
            >
              <ExternalLink size={13} aria-hidden="true" />
              Contribute on GitHub
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="sg-canvas-notice-overlay" role="status">
      <div className="sg-canvas-notice-card">
        <div className="sg-canvas-notice-header">
          <span className="sg-canvas-notice-icon" aria-hidden="true">
            <FolderOpen size={18} />
          </span>
          <h2 className="sg-canvas-notice-title">Workspace Folder Is Empty</h2>
        </div>
        <p className="sg-canvas-notice-body">
          Add source files or infrastructure manifests to this workspace and SysGraph will populate
          the architecture graph automatically.
        </p>
      </div>
    </div>
  );
}
