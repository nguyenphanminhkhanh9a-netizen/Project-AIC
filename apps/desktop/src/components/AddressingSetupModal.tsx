import React, { useEffect, useMemo, useState } from 'react';
import { buildGreetingPreview } from '../lib/greetings';
import type { UserAddressingProfile, UserAddressingUpdateRequest } from '../lib/types';

export interface AddressingPreset {
  id: string;
  label: string;
  userPronoun: string;
  assistantPronoun: string;
}

export const ADDRESSING_QUICK_PRESETS: readonly AddressingPreset[] = [
  { id: 'cau-minh', label: 'Cậu – Mình', userPronoun: 'cậu', assistantPronoun: 'mình' },
  { id: 'anh-em', label: 'Anh – Em', userPronoun: 'anh', assistantPronoun: 'em' },
  { id: 'ban-minh', label: 'Bạn – Mình', userPronoun: 'bạn', assistantPronoun: 'mình' },
  { id: 'chi-em', label: 'Chị – Em', userPronoun: 'chị', assistantPronoun: 'em' },
];

export interface AddressingSetupModalProps {
  shortName: string;
  profile: UserAddressingProfile;
  isSaving?: boolean;
  errorMessage?: string | null;
  onSave: (patch: UserAddressingUpdateRequest) => Promise<boolean>;
  onDismiss: () => void;
}

export const AddressingSetupModal: React.FC<AddressingSetupModalProps> = ({
  shortName,
  profile,
  isSaving = false,
  errorMessage = null,
  onSave,
  onDismiss,
}) => {
  const [userName, setUserName] = useState(profile.user_name);
  const [userPronoun, setUserPronoun] = useState(profile.user_pronoun || 'cậu');
  const [assistantPronoun, setAssistantPronoun] = useState(profile.assistant_pronoun || 'mình');

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !isSaving) {
        onDismiss();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isSaving, onDismiss]);

  const trimmedUserPronoun = userPronoun.trim();
  const trimmedAssistantPronoun = assistantPronoun.trim();
  const canSave = !isSaving && trimmedUserPronoun.length > 0 && trimmedAssistantPronoun.length > 0;

  const previewGreeting = useMemo(
    () =>
      buildGreetingPreview({
        user_name: userName.trim(),
        user_pronoun: trimmedUserPronoun || 'cậu',
        assistant_pronoun: trimmedAssistantPronoun || 'mình',
        ja_honorific: profile.ja_honorific,
        has_configured: true,
      }),
    [profile.ja_honorific, trimmedAssistantPronoun, trimmedUserPronoun, userName],
  );

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    if (!canSave) {
      return;
    }
    void onSave({
      user_name: userName.trim(),
      user_pronoun: trimmedUserPronoun,
      assistant_pronoun: trimmedAssistantPronoun,
      has_configured: true,
    });
  };

  return (
    <div
      className="soul-setup-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="addressing-setup-modal-title"
    >
      <form className="soul-setup-modal" onSubmit={handleSubmit}>
        <div className="soul-setup-modal-header">
          <h2 id="addressing-setup-modal-title" className="soul-setup-modal-title">
            Cách {shortName} gọi bạn
          </h2>
        </div>

        <p className="soul-setup-modal-desc">
          Chọn gợi ý nhanh hoặc tự gõ cách xưng hô bạn muốn. Bạn có thể đổi lại bất cứ lúc nào
          trong Cài đặt hoặc nói trực tiếp với {shortName}.
        </p>

        <div className="bh-setting-row-copy" style={{ marginBottom: 10 }}>
          <span className="bh-setting-row-title">Gợi ý nhanh</span>
          <div
            className="bh-segmented-group"
            role="group"
            aria-label="Gợi ý nhanh"
            style={{ marginTop: 6, flexWrap: 'wrap' }}
          >
            {ADDRESSING_QUICK_PRESETS.map((preset) => {
              const active =
                trimmedUserPronoun.toLowerCase() === preset.userPronoun &&
                trimmedAssistantPronoun.toLowerCase() === preset.assistantPronoun;
              return (
                <button
                  key={preset.id}
                  type="button"
                  aria-pressed={active}
                  className={`bh-segmented-btn ${active ? 'active' : ''}`}
                  onClick={() => {
                    setUserPronoun(preset.userPronoun);
                    setAssistantPronoun(preset.assistantPronoun);
                  }}
                >
                  {preset.label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="bh-addressing-fields" style={{ display: 'grid', gap: 10, marginBottom: 12 }}>
          <label className="settings-field">
            <span className="bh-setting-row-title">Tên của bạn (tùy chọn)</span>
            <input
              type="text"
              className="settings-input"
              aria-label="Tên của bạn (tùy chọn)"
              placeholder="Ví dụ: Khánh"
              maxLength={40}
              value={userName}
              onChange={(e) => setUserName(e.target.value)}
            />
          </label>
          <label className="settings-field">
            <span className="bh-setting-row-title">Nhân vật gọi bạn là</span>
            <input
              type="text"
              className="settings-input"
              aria-label="Nhân vật gọi bạn là"
              placeholder="Ví dụ: anh, cậu, bạn…"
              maxLength={24}
              value={userPronoun}
              onChange={(e) => setUserPronoun(e.target.value)}
            />
          </label>
          <label className="settings-field">
            <span className="bh-setting-row-title">Nhân vật tự xưng là</span>
            <input
              type="text"
              className="settings-input"
              aria-label="Nhân vật tự xưng là"
              placeholder="Ví dụ: em, mình, tớ…"
              maxLength={24}
              value={assistantPronoun}
              onChange={(e) => setAssistantPronoun(e.target.value)}
            />
          </label>
        </div>

        <div
          className="bh-addressing-preview"
          aria-label="Xem trước câu chào"
          style={{
            padding: '10px 12px',
            borderRadius: 10,
            border: '1px solid var(--bh-line-subtle, rgba(236, 239, 244, 0.14))',
            background: 'rgba(15, 22, 36, 0.55)',
            marginBottom: 12,
          }}
        >
          <span className="bh-setting-row-sub" style={{ display: 'block', marginBottom: 4 }}>
            Xem trước câu chào
          </span>
          <p style={{ margin: 0, fontSize: 13.5, color: 'var(--text-primary, #eceff4)' }}>
            {previewGreeting.vi}
          </p>
        </div>

        {errorMessage && (
          <div className="soul-setup-modal-error" role="alert">
            <span>{errorMessage}</span>
          </div>
        )}

        <div className="soul-setup-modal-actions">
          <button type="submit" className="settings-primary-btn" disabled={!canSave}>
            {isSaving ? 'Đang lưu…' : 'Lưu cách xưng hô'}
          </button>
          <button
            type="button"
            className="overlay-btn-secondary"
            disabled={isSaving}
            onClick={onDismiss}
          >
            Để sau
          </button>
        </div>
      </form>
    </div>
  );
};
