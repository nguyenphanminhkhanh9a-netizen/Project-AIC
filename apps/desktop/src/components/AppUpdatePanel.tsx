import React from 'react';
import {
  CURRENT_VERSION_RELEASE_NOTES,
  parseReleaseNotesMarkdown,
} from '../lib/releaseNotes';
import type { AppUpdateStatus } from '../lib/types';
import {
  IconAlert,
  IconArrowRight,
  IconCheck,
  IconDownload,
  IconRefresh,
  IconShield,
} from './Icons';

interface AppUpdatePanelProps {
  status: AppUpdateStatus;
  isBusy: boolean;
  onCheckForUpdates: () => void | Promise<unknown>;
  onDownloadUpdate: () => void | Promise<unknown>;
  onRestartToUpdate: () => void | Promise<unknown>;
  onToggleAutoCheck: (enabled: boolean) => void | Promise<unknown>;
}

function formatMegabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const ReleaseNotesBody: React.FC<{
  markdown?: string | null;
  emptyText?: string;
}> = ({ markdown, emptyText = 'Bản phát hành này không đính kèm ghi chú thay đổi chi tiết.' }) => {
  const blocks = markdown ? parseReleaseNotesMarkdown(markdown) : [];
  if (blocks.length === 0) {
    return <p className="updater-release-empty">{emptyText}</p>;
  }
  return (
    <div className="updater-release-notes">
      {blocks.map((block, idx) => {
        if (block.type === 'heading') {
          return (
            <h4 key={idx} className="updater-release-notes-heading">
              {block.text}
            </h4>
          );
        }
        if (block.type === 'list') {
          return (
            <ul key={idx} className="updater-release-notes-list">
              {block.items.map((item, itemIdx) => (
                <li key={itemIdx}>{item}</li>
              ))}
            </ul>
          );
        }
        return (
          <p key={idx} className="updater-release-notes-para">
            {block.text}
          </p>
        );
      })}
    </div>
  );
};

export const AppUpdatePanel: React.FC<AppUpdatePanelProps> = ({
  status,
  isBusy,
  onCheckForUpdates,
  onDownloadUpdate,
  onRestartToUpdate,
  onToggleAutoCheck,
}) => {
  const showCheckButton =
    status.state !== 'available' &&
    status.state !== 'downloading' &&
    status.state !== 'ready_to_restart' &&
    status.state !== 'restarting';

  const showIncomingReleaseNotes =
    status.state === 'available' ||
    status.state === 'downloading' ||
    status.state === 'ready_to_restart';

  return (
    <div className="settings-section updater-panel" aria-label="Cập nhật ứng dụng">
      <div className="settings-section-head">
        <div>
          <h3 className="settings-section-title">Cập nhật ứng dụng</h3>
          <p className="settings-section-subtitle">
            Kiểm tra bản phát hành mới và cài đặt an toàn với chữ ký số ed25519
          </p>
        </div>
        <span className="updater-version-badge">Phiên bản v{status.currentVersion}</span>
      </div>

      <div className="updater-meta-card">
        <div className="bh-setting-row">
          <div className="bh-setting-row-copy">
            <span className="bh-setting-row-title">
              <IconShield size={14} />{' '}
              {status.signingConfigured
                ? 'Xác thực chữ ký số ed25519 đã kích hoạt'
                : 'Chế độ phát triển (chưa gắn khóa chữ ký số)'}
            </span>
            {status.lastCheckedAt && (
              <span className="bh-setting-row-sub">
                Kiểm tra lần cuối: {status.lastCheckedAt}
              </span>
            )}
          </div>
          <div className="bh-setting-row-control">
            <label className="bh-switch-label">
              <span>Tự động kiểm tra bản cập nhật khi mở ứng dụng</span>
              <input
                type="checkbox"
                role="switch"
                className="bh-switch-input"
                aria-checked={status.autoCheckOnStartup}
                checked={status.autoCheckOnStartup}
                onChange={(e) => {
                  void onToggleAutoCheck(e.target.checked);
                }}
              />
            </label>
          </div>
        </div>
      </div>

      {status.state === 'unconfigured' && (
        <div className="updater-status-card updater-status-card--muted" role="status">
          <IconShield size={16} />
          <p>
            {status.message ??
              'Bản phát triển chưa gắn khóa chữ ký phát hành (Signing Public Key). Tính năng tự cập nhật chỉ kích hoạt trên bản phát hành đã ký số ed25519.'}
          </p>
        </div>
      )}

      {status.state === 'up_to_date' && (
        <div className="updater-status-card updater-status-card--ok" role="status">
          <IconCheck size={16} />
          <p>{status.message ?? 'Bạn đang sử dụng phiên bản mới nhất.'}</p>
        </div>
      )}

      {status.state === 'available' && status.latestVersion && (
        <div className="updater-release-card" role="region" aria-label="Thông tin bản cập nhật mới">
          <div className="updater-release-header">
            <div>
              <strong className="updater-release-title">
                Phiên bản mới v{status.latestVersion}
              </strong>
              {status.publishedAt && (
                <span className="updater-release-date">Phát hành: {status.publishedAt}</span>
              )}
            </div>
            <button
              type="button"
              className="settings-primary-btn"
              disabled={isBusy}
              onClick={() => {
                void onDownloadUpdate();
              }}
            >
              <IconDownload size={14} />
              <span>Tải bản cập nhật</span>
            </button>
          </div>
        </div>
      )}

      {status.state === 'downloading' && (
        <div className="updater-progress-card" role="status">
          <div className="updater-progress-header">
            <span>Đang tải bản cập nhật… {status.percent}%</span>
            <span>
              {status.totalBytes
                ? `${formatMegabytes(status.downloadedBytes)} / ${formatMegabytes(status.totalBytes)}`
                : formatMegabytes(status.downloadedBytes)}
            </span>
          </div>
          <div
            className="updater-progress-track"
            role="progressbar"
            aria-label="Tiến độ tải bản cập nhật"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={status.percent}
          >
            <div className="updater-progress-fill" style={{ width: `${status.percent}%` }} />
          </div>
        </div>
      )}

      {status.state === 'ready_to_restart' && (
        <div className="updater-status-card updater-status-card--ready" role="status">
          <IconCheck size={16} />
          <div className="updater-ready-copy">
            <strong>
              Đã tải xong{status.latestVersion ? ` v${status.latestVersion}` : ''} và xác thực
              chữ ký số thành công.
            </strong>
            <span>
              Ứng dụng sẽ đóng sạch tiến trình nền và tự khởi động lại sang phiên bản mới.
            </span>
          </div>
          <button
            type="button"
            className="settings-primary-btn updater-restart-cta updater-restart-cta--blue"
            onClick={() => {
              void onRestartToUpdate();
            }}
          >
            <span>Khởi động lại để cập nhật</span>
            <IconArrowRight size={14} />
          </button>
        </div>
      )}

      {showIncomingReleaseNotes && (
        <div
          className="updater-release-card"
          role="region"
          aria-label="Chi tiết thay đổi bản cập nhật"
        >
          <strong className="updater-release-title">
            Thay đổi trong bản cập nhật
            {status.latestVersion ? ` v${status.latestVersion}` : ''}
          </strong>
          <ReleaseNotesBody markdown={status.releaseNotes} />
        </div>
      )}

      {status.state === 'restarting' && (
        <div className="updater-status-card updater-status-card--muted" role="status">
          <IconRefresh size={16} />
          <p>{status.message ?? 'Đang đóng tiến trình nền và khởi động lại để cập nhật…'}</p>
        </div>
      )}

      {status.state === 'error' && (
        <div className="updater-status-card updater-status-card--error" role="alert">
          <IconAlert size={16} />
          <div className="updater-error-copy">
            <strong>Kiểm tra hoặc tải bản cập nhật chưa thành công</strong>
            <span>{status.errorMessage ?? 'Đã xảy ra lỗi không xác định.'}</span>
          </div>
          <button
            type="button"
            className="overlay-btn-secondary"
            disabled={isBusy}
            onClick={() => {
              void onCheckForUpdates();
            }}
          >
            <IconRefresh size={14} />
            <span>Thử kiểm tra lại</span>
          </button>
        </div>
      )}

      {showCheckButton && (
        <div className="settings-actions-row">
          <button
            type="button"
            className="overlay-btn-secondary"
            disabled={isBusy}
            onClick={() => {
              void onCheckForUpdates();
            }}
          >
            <IconRefresh size={14} />
            <span>
              {status.state === 'checking' ? 'Đang kiểm tra…' : 'Kiểm tra bản cập nhật'}
            </span>
          </button>
        </div>
      )}

      <div
        className="updater-release-card updater-changelog-card"
        role="region"
        aria-label="Có gì mới ở phiên bản hiện tại"
      >
        <strong className="updater-release-title">
          Có gì mới ở phiên bản hiện tại (v{status.currentVersion})
        </strong>
        <div className="updater-changelog-groups">
          {CURRENT_VERSION_RELEASE_NOTES.map((group) => (
            <div key={group.title} className="updater-changelog-group">
              <h4 className="updater-release-notes-heading">{group.title}</h4>
              <ul className="updater-release-notes-list">
                {group.items.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};
