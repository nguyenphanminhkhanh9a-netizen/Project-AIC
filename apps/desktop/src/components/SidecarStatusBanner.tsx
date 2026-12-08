import React from 'react';
import type { SidecarStatus } from '../lib/types';

interface SidecarStatusBannerProps {
  status: SidecarStatus;
  isLoading: boolean;
  onRetry: () => void;
}

export const SidecarStatusBanner: React.FC<SidecarStatusBannerProps> = ({
  status,
  isLoading,
  onRetry,
}) => {
  if (status.state === 'ready') {
    return null;
  }

  const isStarting = status.state === 'starting' || isLoading;
  const message = isStarting
    ? 'Đang khởi chạy Python sidecar cục bộ và kiểm tra health handshake…'
    : status.errorMessage ?? 'Không thể kết nối Python sidecar.';

  return (
    <div
      className={`sidecar-banner ${isStarting ? 'sidecar-banner--warn' : ''}`}
      role="alert"
    >
      <span>{message}</span>
      {!isStarting && (
        <button type="button" className="banner-btn" onClick={onRetry}>
          Khởi động lại Sidecar
        </button>
      )}
    </div>
  );
};
