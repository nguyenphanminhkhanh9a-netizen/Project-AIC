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

  const displayVersion = status.currentVersion || '0.5.0';

  const versionSubline = [
    `v${displayVersion}`,
    status.signingConfigured
      ? 'đã xác thực chữ ký số'
      : 'bản phát triển · tự cập nhật chỉ kích hoạt trên bản phát hành chính thức',
    status.lastCheckedAt ? `kiểm tra lúc ${status.lastCheckedAt}` : null,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <div className="settings-section updater-panel" aria-label="Cập nhật">
      <div className="bh-setting-row">
        <div className="bh-setting-row-copy">
          <span className="bh-setting-row-title">Phiên bản hiện tại</span>
          <span className="bh-setting-row-sub">{versionSubline}</span>
        </div>
        <div className="bh-setting-row-control">
          {showCheckButton && (
            <button
              type="button"
              className="overlay-btn-secondary"
              disabled={isBusy}
              onClick={() => {
                void onCheckForUpdates();
              }}
            >
              <IconRefresh size={13} />
              <span>{status.state === 'checking' ? 'Đang kiểm tra…' : 'Kiểm tra bản mới'}</span>
            </button>
          )}
          {status.state === 'available' && (
            <button
              type="button"
              className="overlay-btn-secondary"
              disabled={isBusy}
              onClick={() => {
                void onDownloadUpdate();
              }}
            >
              <IconDownload size={13} />
              <span>Tải bản cập nhật</span>
            </button>
          )}
          {status.state === 'ready_to_restart' && (
            <button
              type="button"
              className="settings-primary-btn updater-restart-cta"
              onClick={() => {
                void onRestartToUpdate();
              }}
            >
              <span>Khởi động lại để cập nhật</span>
              <IconArrowRight size={13} />
            </button>
          )}
        </div>
      </div>

      <div className="bh-setting-row">
        <div className="bh-setting-row-copy">
          <span className="bh-setting-row-title">Tự kiểm tra khi mở ứng dụng</span>
          <span className="bh-setting-row-sub">
            Thông báo nhẹ trên thanh trên cùng khi có bản phát hành mới
          </span>
        </div>
        <div className="bh-setting-row-control">
          <input
            type="checkbox"
            role="switch"
            aria-label="Tự kiểm tra khi mở ứng dụng"
            className="bh-switch-input"
            aria-checked={status.autoCheckOnStartup}
            checked={status.autoCheckOnStartup}
            onChange={(e) => {
              void onToggleAutoCheck(e.target.checked);
            }}
          />
        </div>
      </div>

      {status.state === 'unconfigured' && (
        <div className="updater-status-card" role="status">
          <p>
            {status.message ??
              'Đang chạy bản phát triển. Tính năng tự cập nhật sẽ tự động bật trên bản phát hành chính thức.'}
          </p>
        </div>
      )}

      {status.state === 'up_to_date' && (
        <div className="updater-status-card updater-status-card--ok" role="status">
          <div className="bh-setting-row-control">
            <IconCheck size={15} />
            <p>{status.message ?? 'Bạn đang sử dụng phiên bản mới nhất.'}</p>
          </div>
        </div>
      )}

      {status.state === 'available' && status.latestVersion && (
        <div className="updater-release-card" role="region" aria-label="Thông tin bản cập nhật mới">
          <span className="updater-release-title">Phiên bản mới v{status.latestVersion}</span>
          {status.publishedAt && (
            <span className="updater-release-date">Phát hành: {status.publishedAt}</span>
          )}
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
          <div className="bh-setting-row-copy">
            <span className="bh-setting-row-title">
              Đã tải xong{status.latestVersion ? ` v${status.latestVersion}` : ''} và xác thực chữ ký số thành công.
            </span>
            <span className="bh-setting-row-sub">
              Ứng dụng sẽ đóng sạch tiến trình nền và tự khởi động lại sang phiên bản mới.
            </span>
          </div>
        </div>
      )}

      {showIncomingReleaseNotes && (
        <div
          className="updater-release-card"
          role="region"
          aria-label="Chi tiết thay đổi bản cập nhật"
        >
          <span className="updater-release-title">
            Thay đổi trong bản cập nhật
            {status.latestVersion ? ` v${status.latestVersion}` : ''}
          </span>
          <ReleaseNotesBody markdown={status.releaseNotes} />
        </div>
      )}

      {status.state === 'restarting' && (
        <div className="updater-status-card" role="status">
          <p>{status.message ?? 'Đang đóng tiến trình nền và khởi động lại để cập nhật…'}</p>
        </div>
      )}

      {status.state === 'error' && (
        <div className="updater-status-card updater-status-card--error" role="alert">
          <div className="bh-setting-row-copy">
            <span className="bh-setting-row-title">
              <IconAlert size={14} /> Kiểm tra hoặc tải bản cập nhật chưa thành công
            </span>
            <span className="bh-setting-row-sub">
              {status.errorMessage ?? 'Đã xảy ra lỗi không xác định.'}
            </span>
          </div>
          <button
            type="button"
            className="overlay-btn-secondary"
            disabled={isBusy}
            onClick={() => {
              void onCheckForUpdates();
            }}
          >
            <IconRefresh size={13} />
            <span>Thử kiểm tra lại</span>
          </button>
        </div>
      )}

      <div
        className="updater-changelog-card"
        role="region"
        aria-label="Có gì mới ở phiên bản hiện tại"
      >
        <h3 className="bh-section-heading">
          <span className="bh-section-heading-text">
            Có gì mới ở phiên bản v{displayVersion}
          </span>
          <span className="bh-section-heading-line" aria-hidden="true" />
        </h3>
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
