import React, { useEffect, useRef, useState } from 'react';
import type { CharacterSummary } from '../lib/types';

export interface VnModPackNotice {
  variant: 'success' | 'error';
  title: string;
  subtitle?: string;
}

export interface VnModPackSectionProps {
  character: CharacterSummary;
  onConfigureVnPackPath?: (path: string | null) => Promise<CharacterSummary>;
  onImportVnPackArchive?: (file: File) => Promise<CharacterSummary>;
  onSelectVnOutfit?: (
    outfitId: string | null,
    scheduleEnabled?: boolean,
  ) => Promise<CharacterSummary>;
  onNotify: (notice: VnModPackNotice) => void;
}

function readSummaryNumber(summary: Record<string, unknown> | null | undefined, key: string): number {
  const val = summary?.[key];
  return typeof val === 'number' && Number.isFinite(val) ? val : 0;
}

function readSummaryString(summary: Record<string, unknown> | null | undefined, key: string): string | null {
  const val = summary?.[key];
  return typeof val === 'string' && val.trim() ? val.trim() : null;
}

export const VnModPackSection: React.FC<VnModPackSectionProps> = ({
  character,
  onConfigureVnPackPath,
  onImportVnPackArchive,
  onSelectVnOutfit,
  onNotify,
}) => {
  const isVnMode = character.render_mode === 'vn_layered';
  const [packPathInput, setPackPathInput] = useState('');
  const [isSavingPack, setIsSavingPack] = useState(false);
  const [isUpdatingOutfit, setIsUpdatingOutfit] = useState(false);
  const archiveInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setPackPathInput('');
  }, [character.character_id]);

  const outfitCount =
    character.vn_outfits?.length ?? readSummaryNumber(character.vn_rig_summary, 'outfit_count');
  const poseCount = readSummaryNumber(character.vn_rig_summary, 'pose_count');
  const defaultOutfit = readSummaryString(character.vn_rig_summary, 'default_outfit');
  const activeOutfit = character.active_vn_outfit ?? defaultOutfit;
  const scheduleEnabled = Boolean(character.vn_schedule_enabled);

  const handleApplyPack = async () => {
    const trimmed = packPathInput.trim();
    if (!trimmed || !onConfigureVnPackPath || isSavingPack) {
      return;
    }
    setIsSavingPack(true);
    try {
      const updated = await onConfigureVnPackPath(trimmed);
      setPackPathInput('');
      onNotify({
        variant: 'success',
        title: `Đã bật gói Visual Novel cho ${updated.display_name}.`,
        subtitle: updated.vn_pack_folder_name
          ? `Gói đang dùng: ${updated.vn_pack_folder_name}`
          : undefined,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Không thể nạp gói Visual Novel.';
      onNotify({
        variant: 'error',
        title: 'Không thể nạp gói Visual Novel',
        subtitle: msg,
      });
    } finally {
      setIsSavingPack(false);
    }
  };

  const handleClearPack = async () => {
    if (!onConfigureVnPackPath || isSavingPack) {
      return;
    }
    setIsSavingPack(true);
    try {
      const updated = await onConfigureVnPackPath(null);
      setPackPathInput('');
      onNotify({
        variant: 'success',
        title: `Đã gỡ gói Visual Novel cho ${updated.display_name}.`,
        subtitle: 'Nhân vật đã quay về chế độ ảnh tĩnh mặc định.',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Không thể gỡ gói Visual Novel.';
      onNotify({
        variant: 'error',
        title: 'Không thể gỡ gói Visual Novel',
        subtitle: msg,
      });
    } finally {
      setIsSavingPack(false);
    }
  };

  const handleImportArchiveChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file || !onImportVnPackArchive || isSavingPack) {
      event.target.value = '';
      return;
    }
    setIsSavingPack(true);
    try {
      const updated = await onImportVnPackArchive(file);
      onNotify({
        variant: 'success',
        title: `Đã nhập gói .aicpack cho ${updated.display_name}.`,
        subtitle: updated.vn_pack_folder_name
          ? `Gói đang dùng: ${updated.vn_pack_folder_name}`
          : undefined,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Không thể nhập gói .aicpack.';
      onNotify({
        variant: 'error',
        title: 'Không thể nhập gói .aicpack',
        subtitle: msg,
      });
    } finally {
      event.target.value = '';
      setIsSavingPack(false);
    }
  };

  const handleSelectOutfit = async (outfitId: string) => {
    if (!onSelectVnOutfit || isUpdatingOutfit) {
      return;
    }
    setIsUpdatingOutfit(true);
    try {
      await onSelectVnOutfit(outfitId, false);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Không thể đổi trang phục.';
      onNotify({
        variant: 'error',
        title: 'Không thể đổi trang phục',
        subtitle: msg,
      });
    } finally {
      setIsUpdatingOutfit(false);
    }
  };

  const handleToggleSchedule = async (checked: boolean) => {
    if (!onSelectVnOutfit || isUpdatingOutfit) {
      return;
    }
    setIsUpdatingOutfit(true);
    try {
      await onSelectVnOutfit(null, checked);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Không thể cập nhật lịch trang phục.';
      onNotify({
        variant: 'error',
        title: 'Không thể cập nhật lịch trang phục',
        subtitle: msg,
      });
    } finally {
      setIsUpdatingOutfit(false);
    }
  };

  return (
    <section className="vn-mod-pack-card" aria-label="Gói Visual Novel (Mod Pack)">
      <div className="vn-mod-pack-header">
        <div className="vn-mod-pack-title-row">
          <h3 className="settings-section-title">Gói Visual Novel (Mod Pack)</h3>
          <span
            className={`vn-mod-pack-badge ${
              isVnMode ? 'vn-mod-pack-badge--active' : 'vn-mod-pack-badge--static'
            }`}
          >
            {isVnMode ? 'VN 3 lớp · Đang bật' : 'Ảnh tĩnh mặc định'}
          </span>
        </div>

        {isVnMode && (
          <div className="vn-mod-pack-meta-chips">
            {character.vn_pack_folder_name && (
              <span className="vn-mod-pack-meta-chip">{character.vn_pack_folder_name}</span>
            )}
            <span className="vn-mod-pack-meta-chip">{outfitCount} trang phục</span>
            <span className="vn-mod-pack-meta-chip">{poseCount} tư thế</span>
          </div>
        )}
      </div>

      <div className="vn-mod-pack-input-row">
        <input
          type="text"
          className="settings-input vn-mod-pack-input"
          aria-label="Đường dẫn thư mục gói Visual Novel"
          placeholder="Ví dụ: D:\Characters\miku-vn-pack"
          value={packPathInput}
          disabled={isSavingPack}
          onChange={(e) => setPackPathInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              void handleApplyPack();
            }
          }}
        />
        <button
          type="button"
          className="btn-primary-sakura vn-mod-pack-apply-btn"
          disabled={isSavingPack || packPathInput.trim().length === 0 || !onConfigureVnPackPath}
          onClick={() => void handleApplyPack()}
        >
          {isSavingPack ? 'Đang nạp...' : 'Áp dụng gói VN'}
        </button>
        <input
          ref={archiveInputRef}
          type="file"
          accept=".aicpack,.zip"
          hidden
          aria-label="Chọn file gói .aicpack hoặc .zip"
          onChange={(e) => void handleImportArchiveChange(e)}
        />
        <button
          type="button"
          className="overlay-btn-secondary vn-mod-pack-import-btn"
          disabled={isSavingPack || !onImportVnPackArchive}
          onClick={() => archiveInputRef.current?.click()}
        >
          Nhập file .aicpack / .zip
        </button>
        {isVnMode && (
          <button
            type="button"
            className="overlay-btn-secondary vn-mod-pack-clear-btn"
            disabled={isSavingPack || !onConfigureVnPackPath}
            onClick={() => void handleClearPack()}
          >
            Gỡ gói VN
          </button>
        )}
      </div>

      {isVnMode && (
        <div className="vn-mod-pack-controls">
          {character.vn_outfits && character.vn_outfits.length > 0 && (
            <div className="vn-mod-pack-outfits-wrap">
              <div className="wardrobe-section-label">
                TRANG PHỤC ({character.vn_outfits.length} BỘ)
              </div>
              <div className="vn-mod-pack-outfits">
                {character.vn_outfits.map((outfit) => {
                  const isActive = !scheduleEnabled && activeOutfit === outfit.outfit_id;
                  return (
                    <button
                      key={outfit.outfit_id}
                      type="button"
                      className={`wardrobe-chip ${isActive ? 'wardrobe-chip--active' : ''}`}
                      aria-pressed={isActive}
                      disabled={isUpdatingOutfit || !onSelectVnOutfit}
                      onClick={() => void handleSelectOutfit(outfit.outfit_id)}
                    >
                      {outfit.label}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <label className="vn-toggle-switch">
            <input
              type="checkbox"
              className="vn-toggle-switch-input"
              checked={scheduleEnabled}
              disabled={isUpdatingOutfit || !onSelectVnOutfit}
              onChange={(e) => void handleToggleSchedule(e.target.checked)}
            />
            <span
              className={`vn-toggle-switch-track ${scheduleEnabled ? 'is-on' : ''}`}
              aria-hidden="true"
            >
              <span className="vn-toggle-switch-thumb" />
            </span>
            <span className="vn-toggle-switch-copy">
              <span className="vn-toggle-switch-title">Tự đổi trang phục theo khung giờ</span>
              <span className="vn-toggle-switch-sub">
                {scheduleEnabled
                  ? 'Sáng 6–12h · Chiều 12–17h · Hoàng hôn 17–20h · Đêm 20–6h'
                  : 'Đang giữ cố định trang phục bạn chọn'}
              </span>
            </span>
          </label>
        </div>
      )}
    </section>
  );
};
