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
  const [folderEditorOpen, setFolderEditorOpen] = useState(false);
  const [isSavingPack, setIsSavingPack] = useState(false);
  const [isUpdatingOutfit, setIsUpdatingOutfit] = useState(false);
  const archiveInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setPackPathInput('');
    setFolderEditorOpen(false);
  }, [character.character_id]);

  const outfitCount =
    character.vn_outfits?.length ?? readSummaryNumber(character.vn_rig_summary, 'outfit_count');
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
      setFolderEditorOpen(false);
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
    <section className="bh-char-section" aria-label="Trang phục & gói Visual Novel">
      <h3 className="bh-section-heading">
        <span className="bh-section-heading-text">trang phục &amp; gói visual novel</span>
        <span className="bh-section-heading-line" aria-hidden="true" />
      </h3>

      <div className="bh-hairline-row">
        <div className="bh-hairline-copy">
          <span className="bh-hairline-title">Gói đang dùng</span>
          <span className="bh-hairline-sub">
            {isVnMode
              ? `${character.vn_pack_folder_name ?? 'gói mặc định'} · ${outfitCount} trang phục`
              : 'Chưa cài gói mở rộng'}
          </span>
        </div>
        {isVnMode && (
          <button
            type="button"
            className="bh-text-action"
            disabled={isSavingPack || !onConfigureVnPackPath}
            onClick={() => void handleClearPack()}
          >
            gỡ
          </button>
        )}
      </div>

      {isVnMode && character.vn_outfits && character.vn_outfits.length > 0 && (
        <div className="bh-outfit-row" role="group" aria-label="Chọn trang phục">
          {character.vn_outfits.map((outfit) => {
            const isActive = !scheduleEnabled && activeOutfit === outfit.outfit_id;
            return (
              <button
                key={outfit.outfit_id}
                type="button"
                className={`bh-chip ${isActive ? 'is-active' : ''}`}
                aria-pressed={isActive}
                disabled={isUpdatingOutfit || !onSelectVnOutfit}
                onClick={() => void handleSelectOutfit(outfit.outfit_id)}
              >
                {outfit.label}
              </button>
            );
          })}
        </div>
      )}

      {isVnMode && (
        <div className="bh-hairline-row">
          <div className="bh-hairline-copy">
            <span className="bh-hairline-title">Tự đổi trang phục theo giờ</span>
            <span className="bh-hairline-sub">
              {scheduleEnabled
                ? 'sáng 6–12h · chiều 12–17h · hoàng hôn · đêm'
                : 'đang giữ cố định trang phục bạn chọn'}
            </span>
          </div>
          <label className="bh-switch-label">
            <input
              type="checkbox"
              role="switch"
              aria-checked={scheduleEnabled}
              aria-label="Tự đổi trang phục theo khung giờ"
              className="bh-switch-input"
              checked={scheduleEnabled}
              disabled={isUpdatingOutfit || !onSelectVnOutfit}
              onChange={(e) => void handleToggleSchedule(e.target.checked)}
            />
            <span
              className={`bh-switch-track ${scheduleEnabled ? 'is-on' : ''}`}
              aria-hidden="true"
            >
              <span className="bh-switch-thumb" />
            </span>
          </label>
        </div>
      )}

      <input
        ref={archiveInputRef}
        type="file"
        accept=".aicpack,.zip"
        hidden
        aria-label="Chọn file gói .aicpack hoặc .zip"
        onChange={(e) => void handleImportArchiveChange(e)}
      />

      <div className="bh-modpack-actions">
        <button
          type="button"
          className="bh-pill-outline"
          disabled={isSavingPack || !onImportVnPackArchive}
          onClick={() => archiveInputRef.current?.click()}
        >
          nhập gói .aicpack
        </button>
        <button
          type="button"
          className="bh-pill-subtle"
          aria-expanded={folderEditorOpen}
          disabled={isSavingPack}
          onClick={() => setFolderEditorOpen((prev) => !prev)}
        >
          chọn thư mục…
        </button>
      </div>

      {folderEditorOpen && (
        <div className="bh-inline-path-row">
          <input
            type="text"
            className="bh-line-input"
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
            className="bh-pill-outline"
            disabled={isSavingPack || packPathInput.trim().length === 0 || !onConfigureVnPackPath}
            onClick={() => void handleApplyPack()}
          >
            {isSavingPack ? 'đang nạp…' : 'áp dụng'}
          </button>
        </div>
      )}
    </section>
  );
};
