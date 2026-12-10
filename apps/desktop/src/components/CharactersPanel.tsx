import React, { useEffect, useRef, useState } from 'react';
import type {
  BgRemovalEngine,
  CharacterAssetSummary,
  CharacterSummary,
  CustomAssetImportResponse,
  EmotionKey,
  MoodPreset,
  RelationshipProfilePublic,
  ScenePresetId,
} from '../lib/types';

export type OnnxVoicePackStatus = 'configured' | 'failed' | 'unconfigured';

export interface CharactersPanelProps {
  character: CharacterSummary | null;
  characters?: CharacterSummary[];
  activeCharacterId?: string;
  activeEmotion: EmotionKey;
  activePreset?: MoodPreset;
  activeAssetId: string | null;
  activeScene?: ScenePresetId;
  relationshipProfile?: RelationshipProfilePublic | null;
  onnxVoicePackStatus: OnnxVoicePackStatus;
  onPreviewAsset: (asset: CharacterAssetSummary) => void;
  onSelectEmotion?: (emotion: EmotionKey) => void;
  onSwitchCharacter?: (characterId: string) => void | Promise<void>;
  onSelectScene?: (scene: ScenePresetId) => void;
  onImportCustomAsset?: (
    emotion: EmotionKey,
    file: File,
    removeBackground: boolean,
  ) => Promise<CustomAssetImportResponse>;
  onAutoDiscoverAsset?: (
    emotion: EmotionKey,
    removeBackground: boolean,
  ) => Promise<CustomAssetImportResponse>;
  onDeleteCustomAsset?: (assetId: string) => Promise<void>;
  onLoadThumbnail?: (characterId: string, assetId: string) => Promise<string | null>;
  onOpenSettings: () => void;
  onBackToStage: () => void;
}

const EMOTION_SLOTS: EmotionKey[] = ['neutral', 'happy', 'shy', 'pout', 'comforting'];
const QUICK_EMOTION_ORDER: EmotionKey[] = ['neutral', 'shy', 'happy', 'pout'];

const EMOTION_LABELS_VI: Record<string, string> = {
  neutral: 'Bình tĩnh',
  shy: 'Ngại ngùng',
  happy: 'Vui vẻ',
  pout: 'Giận dỗi',
  comforting: 'An ủi',
};

const SCENE_OPTIONS: Array<{ id: ScenePresetId; label: string }> = [
  { id: 'default', label: 'Đêm Anh Đào' },
  { id: 'cozy_study', label: 'Góc Học Tập Đêm' },
  { id: 'sunset_warm', label: 'Hoàng Hôn Ấm' },
];

function formatOnnxStatusLabel(status: OnnxVoicePackStatus): string {
  switch (status) {
    case 'configured':
      return 'ONNX Voice Pack: Sẵn sàng';
    case 'failed':
      return 'ONNX Voice Pack: Cần kiểm tra';
    default:
      return 'ONNX Voice Pack: Chưa cấu hình';
  }
}

function formatEngineLabel(engine: BgRemovalEngine): string {
  switch (engine) {
    case 'isnet_directml':
      return 'IS-Net DirectML (GPU)';
    case 'isnet_cpu':
      return 'IS-Net CPU';
    case 'heuristic_fallback':
      return 'Heuristic Fallback (chưa có weights ONNX)';
    case 'skipped':
      return 'Bỏ qua tách nền';
  }
}

function resolveHighestPriorityAssetForEmotion(
  assets: CharacterAssetSummary[],
  emotion: EmotionKey,
): CharacterAssetSummary | null {
  const matching = assets
    .filter((asset) => asset.emotion === emotion && asset.status === 'ready')
    .sort((a, b) => b.priority - a.priority);
  return matching[0] ?? null;
}

function isCustomAsset(asset: CharacterAssetSummary | null): boolean {
  if (!asset) {
    return false;
  }
  return !asset.is_core || asset.tags.includes('custom') || asset.asset_id.startsWith('custom_');
}

function countEmotionVariants(assets: CharacterAssetSummary[], emotion: EmotionKey): number {
  return assets.filter(
    (asset) =>
      asset.emotion === emotion &&
      asset.status === 'ready' &&
      (asset.tags.includes('variant') ||
        asset.asset_id.endsWith('_v1') ||
        asset.asset_id.endsWith('_v2')),
  ).length;
}

function resolveCharacterShortKanji(characterId?: string, displayName?: string): string {
  if (characterId === 'miku_nakano') {
    return '三玖';
  }
  if (characterId === 'sora_kurosaki') {
    return '蒼';
  }
  const trimmed = (displayName ?? characterId ?? 'AIC').trim();
  return trimmed.slice(0, 2).toUpperCase();
}

export const CharactersPanel: React.FC<CharactersPanelProps> = ({
  character,
  characters,
  activeCharacterId,
  activeEmotion,
  activePreset,
  activeAssetId,
  activeScene = 'default',
  relationshipProfile = null,
  onnxVoicePackStatus,
  onPreviewAsset,
  onSelectEmotion,
  onSwitchCharacter,
  onSelectScene,
  onImportCustomAsset,
  onAutoDiscoverAsset,
  onDeleteCustomAsset,
  onLoadThumbnail,
  onOpenSettings,
  onBackToStage,
}) => {
  const assets = character?.assets ?? [];
  const availableCharacters = characters ?? [];
  const currentCharacterId = activeCharacterId ?? character?.character_id ?? 'miku_nakano';
  const [removeBackground, setRemoveBackground] = useState(true);
  const [busyEmotion, setBusyEmotion] = useState<EmotionKey | null>(null);
  const [switchingCharacterId, setSwitchingCharacterId] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [thumbnails, setThumbnails] = useState<Record<string, string>>({});
  const fileInputRefs = useRef<Record<string, HTMLInputElement | null>>({});

  useEffect(() => {
    setStatusMessage(null);
    setErrorMessage(null);
  }, [character?.character_id]);

  useEffect(() => {
    if (!character || !onLoadThumbnail) {
      setThumbnails({});
      return;
    }

    let cancelled = false;
    const createdUrls: string[] = [];

    const loadAll = async () => {
      const nextMap: Record<string, string> = {};
      for (const emotion of EMOTION_SLOTS) {
        const asset = resolveHighestPriorityAssetForEmotion(character.assets, emotion);
        if (!asset) {
          continue;
        }
        const url = await onLoadThumbnail(character.character_id, asset.asset_id);
        if (url) {
          createdUrls.push(url);
          nextMap[asset.asset_id] = url;
        }
      }
      if (cancelled) {
        for (const url of createdUrls) {
          URL.revokeObjectURL(url);
        }
        return;
      }
      setThumbnails(nextMap);
    };

    void loadAll();

    return () => {
      cancelled = true;
      for (const url of createdUrls) {
        URL.revokeObjectURL(url);
      }
    };
  }, [character, onLoadThumbnail]);

  const handleFileChange = async (
    emotion: EmotionKey,
    event: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || !onImportCustomAsset) {
      return;
    }

    setBusyEmotion(emotion);
    setErrorMessage(null);
    setStatusMessage(
      removeBackground
        ? `Đang tách nền AI & chuẩn hóa 1024×1536 cho biểu cảm "${EMOTION_LABELS_VI[emotion]}"…`
        : `Đang chuẩn hóa 1024×1536 cho biểu cảm "${EMOTION_LABELS_VI[emotion]}"…`,
    );

    try {
      const result = await onImportCustomAsset(emotion, file, removeBackground);
      setStatusMessage(
        `Đã nạp ảnh anime cho "${EMOTION_LABELS_VI[emotion]}" (${result.width}×${result.height} · Engine: ${formatEngineLabel(result.bg_removal_engine)}).`,
      );
    } catch (err) {
      setStatusMessage(null);
      setErrorMessage(err instanceof Error ? err.message : 'Không thể nạp ảnh anime.');
    } finally {
      setBusyEmotion(null);
    }
  };

  const handleAutoDiscover = async (emotion: EmotionKey) => {
    if (!onAutoDiscoverAsset) {
      return;
    }
    setBusyEmotion(emotion);
    setErrorMessage(null);
    setStatusMessage(`Đang tự tìm & tách nền ảnh "${EMOTION_LABELS_VI[emotion]}"…`);
    try {
      const result = await onAutoDiscoverAsset(emotion, removeBackground);
      setStatusMessage(
        `Đã tự tìm & nạp ảnh "${EMOTION_LABELS_VI[emotion]}" (Engine: ${formatEngineLabel(result.bg_removal_engine)}).`,
      );
    } catch (err) {
      setStatusMessage(null);
      setErrorMessage(err instanceof Error ? err.message : 'Không thể tự tìm ảnh biểu cảm.');
    } finally {
      setBusyEmotion(null);
    }
  };

  const handleDeleteCustom = async (emotion: EmotionKey, assetId: string) => {
    if (!onDeleteCustomAsset) {
      return;
    }
    setBusyEmotion(emotion);
    setErrorMessage(null);
    try {
      await onDeleteCustomAsset(assetId);
      setStatusMessage(
        `Đã xóa ảnh custom "${EMOTION_LABELS_VI[emotion]}" và quay về placeholder mặc định.`,
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Không thể xóa ảnh custom.');
    } finally {
      setBusyEmotion(null);
    }
  };

  const handleSwitchCharacter = async (targetCharacterId: string) => {
    if (!onSwitchCharacter || targetCharacterId === currentCharacterId) {
      return;
    }
    setSwitchingCharacterId(targetCharacterId);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      await onSwitchCharacter(targetCharacterId);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Không thể chuyển nhân vật.');
    } finally {
      setSwitchingCharacterId(null);
    }
  };

  const thumbFallbackLabel = resolveCharacterShortKanji(
    character?.character_id,
    character?.display_name,
  );

  return (
    <section
      className="dock-panel-overlay characters-panel"
      aria-label="Hồ sơ nhân vật"
    >
      <div className="characters-panel-header">
        <div>
          <span className="panel-eyebrow">Character Pack · M6</span>
          <h2 className="characters-panel-title">
            {character?.display_name ?? 'Nakano Miku'}
          </h2>
          <p className="characters-panel-sub">
            {character?.description ||
              'Nhân vật đồng hành trung tâm, đồng bộ biểu cảm hai cửa sổ qua SessionHub.'}
          </p>
        </div>
        <button type="button" className="btn-glass-pink" onClick={onBackToStage}>
          ← Quay lại Sân khấu
        </button>
      </div>

      {availableCharacters.length > 0 && (
        <div className="character-switcher-section" aria-label="Bộ chọn nhân vật">
          <div className="expression-gallery-head">
            <h3>Bộ chuyển đổi Nhân vật (Character Pack Switcher)</h3>
            <span className="gallery-hint">
              {availableCharacters.length} gói nhân vật · Dữ liệu tách biệt hoàn toàn
            </span>
          </div>
          <div className="character-switcher-grid">
            {availableCharacters.map((pack) => {
              const isSelected = pack.character_id === currentCharacterId;
              const isSwitching = switchingCharacterId === pack.character_id;
              return (
                <article
                  key={pack.character_id}
                  className={`character-switcher-card ${
                    isSelected ? 'character-switcher-card--active' : ''
                  }`}
                  aria-label={`Thẻ nhân vật ${pack.display_name}`}
                >
                  <div className="character-switcher-card-top">
                    <div className="character-switcher-heading">
                      <strong className="character-switcher-name">{pack.display_name}</strong>
                      <span className="character-switcher-id">
                        {pack.character_id} · {pack.asset_count} sprites
                      </span>
                    </div>
                    {isSelected && <span className="character-active-badge">Đang chọn</span>}
                  </div>
                  <p className="character-switcher-desc">{pack.description}</p>
                  {onSwitchCharacter && (
                    <button
                      type="button"
                      className={
                        isSelected
                          ? 'btn-glass-subtle character-switch-btn'
                          : 'btn-glass-pink character-switch-btn'
                      }
                      disabled={isSelected || switchingCharacterId !== null}
                      onClick={() => {
                        void handleSwitchCharacter(pack.character_id);
                      }}
                    >
                      {isSelected
                        ? 'Đang hoạt động'
                        : isSwitching
                          ? 'Đang chuyển…'
                          : 'Chọn nhân vật'}
                    </button>
                  )}
                </article>
              );
            })}
          </div>
        </div>
      )}

      {character ? (
        <>
          <div className="character-meta-grid">
            <div className="character-meta-card">
              <span className="meta-label">Mã nhân vật</span>
              <strong className="meta-value">{character.character_id}</strong>
            </div>
            <div className="character-meta-card">
              <span className="meta-label">Ngôn ngữ gốc</span>
              <strong className="meta-value">{character.default_locale}</strong>
            </div>
            <div className="character-meta-card">
              <span className="meta-label">Trang phục mặc định</span>
              <strong className="meta-value">{character.default_outfit}</strong>
            </div>
            <div className="character-meta-card">
              <span className="meta-label">Số lượng biểu cảm</span>
              <strong className="meta-value">{character.asset_count} sprites</strong>
            </div>
          </div>

          <div className="character-voice-pack-row">
            <span className={`voice-pack-pill status-${onnxVoicePackStatus}`}>
              {formatOnnxStatusLabel(onnxVoicePackStatus)}
            </span>
            <button
              type="button"
              className="btn-glass-subtle"
              onClick={onOpenSettings}
            >
              Mở Cài đặt Giọng nói
            </button>
          </div>

          <div className="character-mood-section" aria-label="Tâm trạng hiện tại và Độ thân thiết">
            <div className="expression-gallery-head">
              <h3>Tâm trạng hiện tại</h3>
              <span className="mood-badge">
                {activePreset?.badgeText ?? EMOTION_LABELS_VI[activeEmotion] ?? 'Bình tĩnh'}
              </span>
            </div>
            <div>
              <div className="bond-row">
                <span>Độ thân thiết · Bond Lv.{relationshipProfile?.bond_level ?? 1}</span>
                <span className="bond-percent">
                  {Math.max(0, Math.min(100, Math.round(relationshipProfile?.bond_xp ?? 0)))}%
                </span>
              </div>
              <div
                className="bond-track"
                role="progressbar"
                aria-valuenow={Math.max(0, Math.min(100, Math.round(relationshipProfile?.bond_xp ?? 0)))}
                aria-valuemin={0}
                aria-valuemax={100}
              >
                <div
                  className="bond-fill"
                  style={{
                    width: `${Math.max(0, Math.min(100, Math.round(relationshipProfile?.bond_xp ?? 0)))}%`,
                  }}
                />
              </div>
            </div>
            {onSelectEmotion && (
              <div className="emotion-grid">
                {QUICK_EMOTION_ORDER.map((emotionKey) => {
                  const isSelected = activeEmotion === emotionKey;
                  return (
                    <button
                      key={emotionKey}
                      type="button"
                      className={`emotion-btn ${isSelected ? 'emotion-btn--active' : ''}`}
                      aria-pressed={isSelected}
                      onClick={() => onSelectEmotion(emotionKey)}
                    >
                      {EMOTION_LABELS_VI[emotionKey]}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {onSelectScene && (
            <div className="character-scene-section">
              <div className="expression-gallery-head">
                <h3>Cảnh nền Sân khấu (Main Window)</h3>
                <span className="gallery-hint">Overlay luôn giữ trong suốt</span>
              </div>
              <div className="scene-grid">
                {SCENE_OPTIONS.map((sceneOpt) => (
                  <button
                    key={sceneOpt.id}
                    type="button"
                    className={`scene-btn ${activeScene === sceneOpt.id ? 'scene-btn--active' : ''}`}
                    aria-pressed={activeScene === sceneOpt.id}
                    onClick={() => onSelectScene(sceneOpt.id)}
                  >
                    {sceneOpt.label}
                  </button>
                ))}
              </div>
            </div>
          )}

          {(onImportCustomAsset || onAutoDiscoverAsset) && (
            <div className="custom-import-section">
              <div className="expression-gallery-head">
                <h3>Nâng cấp Ảnh Anime AI (IS-Net · 1024×1536)</h3>
                <label className="remove-bg-toggle">
                  <input
                    type="checkbox"
                    checked={removeBackground}
                    onChange={(e) => setRemoveBackground(e.target.checked)}
                  />
                  <span>Tự động tách nền AI (IS-Net)</span>
                </label>
              </div>

              {statusMessage && (
                <p className="import-status-banner" role="status">
                  {statusMessage}
                </p>
              )}
              {errorMessage && (
                <p className="import-error-banner" role="alert">
                  {errorMessage}
                </p>
              )}

              <div className="custom-slots-grid">
                {EMOTION_SLOTS.map((emotion) => {
                  const resolved = resolveHighestPriorityAssetForEmotion(assets, emotion);
                  const custom = isCustomAsset(resolved);
                  const variantCount = countEmotionVariants(assets, emotion);
                  const thumbUrl = resolved ? thumbnails[resolved.asset_id] : undefined;
                  const isBusy = busyEmotion === emotion;

                  return (
                    <div key={emotion} className="custom-slot-card">
                      <div className="custom-slot-top">
                        <div className="custom-slot-thumb">
                          {thumbUrl ? (
                            <img
                              src={thumbUrl}
                              alt={`${EMOTION_LABELS_VI[emotion]} thumbnail`}
                              className="custom-slot-thumb-img"
                            />
                          ) : (
                            <span className="custom-slot-thumb-fallback">{thumbFallbackLabel}</span>
                          )}
                        </div>
                        <div className="custom-slot-info">
                          <span className="expression-emotion-pill">
                            {EMOTION_LABELS_VI[emotion]}
                          </span>
                          <span
                            className={`source-badge ${
                              custom ? 'source-badge--custom' : 'source-badge--core'
                            }`}
                          >
                            {custom ? 'Ảnh Anime Custom' : 'Placeholder mặc định'}
                          </span>
                          <span className="variant-pool-badge">
                            {`1 mặc định + ${variantCount} biến thể`}
                          </span>
                        </div>
                      </div>

                      <div className="custom-slot-actions">
                        {onImportCustomAsset && (
                          <>
                            <input
                              ref={(el) => {
                                fileInputRefs.current[emotion] = el;
                              }}
                              type="file"
                              accept="image/png,image/jpeg,image/webp"
                              aria-label={`Chọn file ảnh anime cho ${EMOTION_LABELS_VI[emotion]}`}
                              className="sr-only-file-input"
                              onChange={(e) => {
                                void handleFileChange(emotion, e);
                              }}
                            />
                            <button
                              type="button"
                              className="btn-glass-pink btn-slot-action"
                              disabled={busyEmotion !== null}
                              onClick={() => fileInputRefs.current[emotion]?.click()}
                            >
                              {isBusy ? 'Đang xử lý…' : 'Tải ảnh anime (AI tự tách nền)'}
                            </button>
                          </>
                        )}

                        {onAutoDiscoverAsset && (
                          <button
                            type="button"
                            className="btn-glass-subtle btn-slot-action"
                            disabled={busyEmotion !== null}
                            onClick={() => {
                              void handleAutoDiscover(emotion);
                            }}
                          >
                            {custom ? 'Tìm lại ảnh khác' : 'Tự tìm ảnh biểu cảm'}
                          </button>
                        )}

                        {custom && resolved && onDeleteCustomAsset && (
                          <button
                            type="button"
                            className="btn-glass-danger btn-slot-action"
                            disabled={busyEmotion !== null}
                            onClick={() => {
                              void handleDeleteCustom(emotion, resolved.asset_id);
                            }}
                          >
                            Xóa ảnh custom
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          <div className="expression-gallery-section">
            <div className="expression-gallery-head">
              <h3>Bộ sưu tập Biểu cảm (Expression Gallery)</h3>
              <span className="gallery-hint">
                Bấm để xem trước đồng bộ trên Sân khấu & Overlay
              </span>
            </div>

            {assets.length === 0 ? (
              <p className="gallery-empty">
                Character Pack chưa khai báo sprite nào trong manifest.
              </p>
            ) : (
              <div className="expression-gallery-grid">
                {assets.map((asset) => {
                  const isActive = activeAssetId
                    ? activeAssetId === asset.asset_id
                    : asset.emotion === activeEmotion;
                  const emotionVi = EMOTION_LABELS_VI[asset.emotion] ?? asset.emotion;
                  const isReady = asset.status === 'ready';

                  return (
                    <button
                      key={asset.asset_id}
                      type="button"
                      disabled={!isReady}
                      className={`expression-card ${isActive ? 'is-active' : ''}`}
                      onClick={() => onPreviewAsset(asset)}
                    >
                      <div className="expression-card-top">
                        <span className="expression-emotion-pill">{emotionVi}</span>
                        {asset.is_core ? (
                          <span className="expression-core-tag">Core</span>
                        ) : (
                          <span className="expression-core-tag">Custom</span>
                        )}
                      </div>
                      <strong className="expression-asset-id">{asset.asset_id}</strong>
                      <span className="expression-card-meta">
                        {asset.state} · {asset.outfit} · {isReady ? 'Sẵn sàng' : asset.status}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </>
      ) : (
        <div className="gallery-empty">
          Đang chờ backend nạp thông tin Character Pack từ <code>/api/v1/characters</code>…
        </div>
      )}
    </section>
  );
};
