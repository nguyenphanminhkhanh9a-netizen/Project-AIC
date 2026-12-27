import React from 'react';
import type { OnnxBertStatus } from '../lib/types';
import { IconAlert, IconDownload, IconSpark } from './Icons';

export interface SoulEngineSetupModalProps {
  bertStatus: OnnxBertStatus;
  isBusy?: boolean;
  onDownload: () => void;
  onCancelDownload: () => void;
  onDismiss: () => void;
}

function formatMb(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return '0 MB';
  }
  return `${(bytes / (1024 * 1024)).toFixed(0)} MB`;
}

export const SoulEngineSetupModal: React.FC<SoulEngineSetupModalProps> = ({
  bertStatus,
  isBusy = false,
  onDownload,
  onCancelDownload,
  onDismiss,
}) => {
  const isDownloading = bertStatus.state === 'downloading' || bertStatus.state === 'verifying';
  const pct = Math.max(0, Math.min(100, Math.round(bertStatus.progress_percent || 0)));
  const hasError = bertStatus.state === 'failed' || Boolean(bertStatus.error);

  if (isDownloading) {
    return (
      <div className="soul-setup-floating-card" role="status" aria-live="polite">
        <div className="soul-setup-modal-header">
          <span className="soul-setup-modal-icon" aria-hidden="true">
            <IconSpark size={16} />
          </span>
          <h2 className="soul-setup-modal-title">Đang cài Ngữ điệu tự nhiên (DeBERTa)</h2>
        </div>

        <div className="soul-setup-progress-box">
          <div className="updater-progress-header">
            <span>
              {bertStatus.state === 'verifying'
                ? 'Đang xác minh toàn vẹn SHA-256…'
                : 'Đang tải gói ngữ điệu tự nhiên…'}
            </span>
            <span>
              {pct}% · {formatMb(bertStatus.downloaded_bytes)} /{' '}
              {bertStatus.total_bytes > 0 ? formatMb(bertStatus.total_bytes) : '623 MB'}
            </span>
          </div>
          <div className="updater-progress-track">
            <div className="updater-progress-fill" style={{ width: `${pct}%` }} />
          </div>
          <div className="soul-setup-modal-actions">
            <button
              type="button"
              className="overlay-btn-secondary"
              onClick={onCancelDownload}
            >
              Hủy tải ({pct}%)
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      className="soul-setup-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="soul-setup-modal-title"
    >
      <div className="soul-setup-modal">
        <div className="soul-setup-modal-header">
          <span className="soul-setup-modal-icon" aria-hidden="true">
            <IconSpark size={18} />
          </span>
          <h2 id="soul-setup-modal-title" className="soul-setup-modal-title">
            Bật Ngữ điệu tự nhiên (DeBERTa ONNX)
          </h2>
        </div>

        <p className="soul-setup-modal-desc">
          Tải 1 lần duy nhất (~623 MB), dùng chung cho mọi nhân vật và gói mod, được giữ nguyên qua
          mọi bản cập nhật ứng dụng.
        </p>

        {hasError && (
          <div className="soul-setup-modal-error" role="alert">
            <IconAlert size={15} />
            <span>
              {bertStatus.error || bertStatus.message || 'Tải xuống chưa hoàn tất. Vui lòng thử lại.'}
            </span>
          </div>
        )}

        <div className="soul-setup-modal-actions">
          <button
            type="button"
            className="settings-primary-btn"
            disabled={isBusy}
            onClick={onDownload}
          >
            <IconDownload size={14} />
            <span>{hasError ? 'Thử lại tải ngay' : 'Tải ngay (Khuyên dùng)'}</span>
          </button>
          <button
            type="button"
            className="overlay-btn-secondary"
            disabled={isBusy}
            onClick={onDismiss}
          >
            Để sau
          </button>
        </div>
      </div>
    </div>
  );
};
