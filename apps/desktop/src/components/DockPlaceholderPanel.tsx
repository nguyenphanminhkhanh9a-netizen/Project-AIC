import React from 'react';
import type { CharacterSummary, DockTabId, PublicConfigResponse } from '../lib/types';

interface DockPlaceholderPanelProps {
  tab: Exclude<DockTabId, 'stage'>;
  character: CharacterSummary | null;
  config: PublicConfigResponse | null;
  onBackToStage: () => void;
}

const TAB_COPY: Record<
  Exclude<DockTabId, 'stage'>,
  { milestone: string; title: string; description: string }
> = {
  journal: {
    milestone: 'Milestone M1 — Conversation Pipeline',
    title: 'Nhật ký hội thoại',
    description:
      'Lịch sử trò chuyện song ngữ Nhật–Việt lưu trên SQLite cục bộ sẽ hiển thị tại đây sau khi kích hoạt luồng LLM BYOK ở Milestone M1.',
  },
  memory: {
    milestone: 'Milestone M2 — Automatic Memory & Relationship',
    title: 'Bảng điều khiển Ký ức',
    description:
      'Memory pipeline tự động nền (xem, chỉnh sửa, khóa, xuất dữ liệu) sẽ được mở ở Milestone M2. Không có bước duyệt thủ công từng ký ức.',
  },
  character: {
    milestone: 'Milestone M0 — Character Pack Foundation (Live Data)',
    title: 'Hồ sơ Nhân vật & Character Pack',
    description:
      'Thông tin nhân vật bên dưới được đọc trực tiếp từ GET /api/v1/characters do Python sidecar xác thực và cung cấp.',
  },
  settings: {
    milestone: 'Milestone M1 — BYOK & Windows Credential Vault',
    title: 'Cài đặt hệ thống & BYOK',
    description:
      'Cấu hình API key lưu trong Windows Credential Vault và tùy chỉnh ngôn ngữ, giọng nói sẽ được mở ở Milestone M1. M0 không lưu secret.',
  },
};

export const DockPlaceholderPanel: React.FC<DockPlaceholderPanelProps> = ({
  tab,
  character,
  config,
  onBackToStage,
}) => {
  const info = TAB_COPY[tab];

  return (
    <section className="dock-panel-overlay" aria-label={info.title}>
      <span className="panel-eyebrow">{info.milestone}</span>
      <h2 className="panel-heading">{info.title}</h2>
      <p className="panel-desc">{info.description}</p>

      {tab === 'character' && character && (
        <div className="character-meta-grid">
          <div className="meta-tile">
            <span className="meta-tile-label">Character ID</span>
            <span className="meta-tile-value">{character.character_id}</span>
          </div>
          <div className="meta-tile">
            <span className="meta-tile-label">Tên hiển thị</span>
            <span className="meta-tile-value">{character.display_name}</span>
          </div>
          <div className="meta-tile">
            <span className="meta-tile-label">Ngôn ngữ gốc</span>
            <span className="meta-tile-value">{character.default_locale}</span>
          </div>
          <div className="meta-tile">
            <span className="meta-tile-label">Số asset hợp lệ</span>
            <span className="meta-tile-value">{character.asset_count} core sprites</span>
          </div>
        </div>
      )}

      {tab === 'settings' && config && (
        <div className="character-meta-grid">
          <div className="meta-tile">
            <span className="meta-tile-label">AI Access Mode</span>
            <span className="meta-tile-value">{config.ai_access_mode}</span>
          </div>
          <div className="meta-tile">
            <span className="meta-tile-label">Output Locale</span>
            <span className="meta-tile-value">{config.default_output_language}</span>
          </div>
          <div className="meta-tile">
            <span className="meta-tile-label">Subtitles</span>
            <span className="meta-tile-value">{config.default_subtitle_languages.join(', ')}</span>
          </div>
          <div className="meta-tile">
            <span className="meta-tile-label">Sidecar Version</span>
            <span className="meta-tile-value">{config.version}</span>
          </div>
        </div>
      )}

      <div>
        <button type="button" className="overlay-btn" onClick={onBackToStage}>
          Quay lại Sân khấu
        </button>
      </div>
    </section>
  );
};
