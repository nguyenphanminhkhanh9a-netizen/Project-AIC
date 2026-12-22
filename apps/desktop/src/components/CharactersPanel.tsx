import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { resolveCharacterShortKanji } from '../lib/characterDisplay';
import type {
  ActiveMusicState,
  CharacterAssetSummary,
  CharacterSummary,
  EmotionKey,
  MoodPreset,
  MouthLevel,
  RelationshipProfilePublic,
  ScenePresetId,
  SidecarConnectionInfo,
  SongEntry,
  VnRenderState,
} from '../lib/types';
import { FloatingToastBanner } from './FloatingToast';
import { IconArrowLeft } from './Icons';
import { SongbookSection } from './SongbookSection';
import { VnLivePreviewCard } from './VnLivePreviewCard';
import { VnModPackSection } from './VnModPackSection';

export type OnnxVoicePackStatus = 'configured' | 'failed' | 'unconfigured';

export interface CharactersPanelProps {
  character: CharacterSummary | null;
  characters?: CharacterSummary[];
  activeCharacterId?: string;
  activeEmotion: EmotionKey;
  activePreset?: MoodPreset;
  activeAssetId?: string | null;
  activeScene?: ScenePresetId;
  relationshipProfile?: RelationshipProfilePublic | null;
  onnxVoicePackStatus: OnnxVoicePackStatus;
  onPreviewAsset?: (asset: CharacterAssetSummary) => void;
  onSelectEmotion?: (emotion: EmotionKey) => void;
  onSwitchCharacter?: (characterId: string) => void | Promise<void>;
  onSelectScene?: (scene: ScenePresetId) => void;
  onLoadThumbnail?: (characterId: string, assetId: string) => Promise<string | null>;
  onConfigureVnPackPath?: (path: string | null) => Promise<CharacterSummary>;
  onImportVnPackArchive?: (file: File) => Promise<CharacterSummary>;
  onSelectVnOutfit?: (
    outfitId: string | null,
    scheduleEnabled?: boolean,
  ) => Promise<CharacterSummary>;
  activeVnState?: VnRenderState | null;
  spriteUrl?: string | null;
  isSpeaking?: boolean;
  mouthLevel?: MouthLevel;
  loadVnAssetBlob?: (characterId: string, relPath: string) => Promise<Blob>;
  onCycleVnVariant?: () => void;
  connection?: SidecarConnectionInfo | null;
  activeMusic?: ActiveMusicState | null;
  onPlayMusicEntry?: (song: SongEntry) => void | Promise<void>;
  onStopMusic?: () => void;
  onMusicVolumeSync?: (volume: number) => void;
  onOpenSettings: () => void;
  onBackToStage: () => void;
}

interface StatusToastState {
  variant: 'info' | 'success';
  title: string;
  subtitle?: string;
  durationMs?: number;
}

const EMOTION_SLOTS: EmotionKey[] = ['neutral', 'happy', 'shy', 'pout', 'comforting'];
const VN_MOOD_EMOTION_SLOTS: EmotionKey[] = [
  'neutral',
  'happy',
  'shy',
  'pout',
  'comforting',
  'sad',
  'surprised',
  'thinking',
  'angry',
];

const EMOTION_LABELS_VI: Record<string, string> = {
  neutral: 'Bình tĩnh',
  shy: 'Ngại ngùng',
  happy: 'Vui vẻ',
  pout: 'Giận dỗi',
  comforting: 'An ủi',
  sad: 'Buồn bã',
  surprised: 'Ngạc nhiên',
  thinking: 'Suy nghĩ',
  angry: 'Tức giận',
};

const SCENE_OPTIONS: Array<{ id: ScenePresetId; label: string }> = [
  { id: 'default', label: 'Đêm hoa anh đào' },
  { id: 'cozy_study', label: 'Góc học tập đêm' },
  { id: 'sunset_warm', label: 'Hoàng hôn ấm' },
];

function formatVoiceChipLabel(status: OnnxVoicePackStatus): string {
  switch (status) {
    case 'configured':
      return 'Giọng nói: Sẵn sàng';
    case 'failed':
      return 'Giọng nói: Cần kiểm tra';
    default:
      return 'Giọng nói: Chưa cấu hình';
  }
}

function isVariantAsset(asset: CharacterAssetSummary): boolean {
  return asset.tags.includes('variant') || /_v\d+$/.test(asset.asset_id);
}

function resolveAvatarAssetForPack(pack: CharacterSummary): CharacterAssetSummary | null {
  const readyNeutral = pack.assets
    .filter((a) => a.emotion === 'neutral' && a.status === 'ready' && !isVariantAsset(a))
    .sort((a, b) => b.priority - a.priority);
  if (readyNeutral[0]) {
    return readyNeutral[0];
  }
  return (
    pack.assets.find((a) => a.asset_id === pack.default_asset_id) ?? pack.assets[0] ?? null
  );
}

export const CharactersPanel: React.FC<CharactersPanelProps> = ({
  character,
  characters,
  activeCharacterId,
  activeEmotion,
  activeScene = 'default',
  relationshipProfile = null,
  onnxVoicePackStatus,
  onSelectEmotion,
  onSwitchCharacter,
  onSelectScene,
  onLoadThumbnail,
  onConfigureVnPackPath,
  onImportVnPackArchive,
  onSelectVnOutfit,
  activeVnState = null,
  spriteUrl = null,
  isSpeaking = false,
  mouthLevel = 0,
  loadVnAssetBlob,
  onCycleVnVariant,
  connection = null,
  activeMusic = null,
  onPlayMusicEntry,
  onStopMusic,
  onMusicVolumeSync,
  onOpenSettings,
  onBackToStage,
}) => {
  const assets = useMemo(() => character?.assets ?? [], [character?.assets]);
  const availableCharacters = useMemo(() => {
    if (characters && characters.length > 0) {
      return characters;
    }
    return character ? [character] : [];
  }, [character, characters]);

  const currentCharacterId = activeCharacterId ?? character?.character_id ?? 'miku_nakano';
  const [switchingCharacterId, setSwitchingCharacterId] = useState<string | null>(null);
  const [statusToast, setStatusToast] = useState<StatusToastState | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [thumbnails, setThumbnails] = useState<Record<string, string>>({});

  useEffect(() => {
    setStatusToast(null);
    setErrorMessage(null);
  }, [character?.character_id]);

  const handleSongbookNotify = useCallback(
    (notice: { variant: 'info' | 'success' | 'error'; title: string; subtitle?: string }) => {
      if (notice.variant === 'error') {
        setErrorMessage(notice.subtitle ?? notice.title);
      } else {
        setErrorMessage(null);
        setStatusToast({
          variant: notice.variant,
          title: notice.title,
          subtitle: notice.subtitle,
        });
      }
    },
    [],
  );

  // Dynamically combine core emotion list with any extra emotions present in assets
  const dynamicEmotionList = useMemo(() => {
    const seen = new Set<string>(EMOTION_SLOTS);
    const list: EmotionKey[] = [...EMOTION_SLOTS];
    for (const asset of assets) {
      if (asset.emotion && !seen.has(asset.emotion)) {
        seen.add(asset.emotion);
        list.push(asset.emotion);
      }
    }
    return list;
  }, [assets]);

  // Load companion avatars for the switcher cards
  useEffect(() => {
    if (!onLoadThumbnail) {
      setThumbnails({});
      return;
    }

    let cancelled = false;
    const createdUrls: string[] = [];

    const loadAll = async () => {
      const requests: Array<{ key: string; charId: string; assetId: string }> = [];
      const seenKeys = new Set<string>();

      for (const pack of availableCharacters) {
        const avatarAsset = resolveAvatarAssetForPack(pack);
        if (avatarAsset) {
          const key = `${pack.character_id}:${avatarAsset.asset_id}`;
          if (!seenKeys.has(key)) {
            seenKeys.add(key);
            requests.push({
              key,
              charId: pack.character_id,
              assetId: avatarAsset.asset_id,
            });
          }
        }
      }

      const nextMap: Record<string, string> = {};
      await Promise.all(
        requests.map(async (req) => {
          const url = await onLoadThumbnail(req.charId, req.assetId);
          if (url) {
            createdUrls.push(url);
            nextMap[req.key] = url;
          }
        }),
      );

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
  }, [availableCharacters, onLoadThumbnail]);

  const activeBondLevel = relationshipProfile?.bond_level ?? 1;
  const activeBondXp = Math.max(0, Math.min(100, Math.round(relationshipProfile?.bond_xp ?? 0)));

  const handleSwitchCharacter = async (targetCharacterId: string) => {
    if (!onSwitchCharacter || targetCharacterId === currentCharacterId) {
      return;
    }
    setSwitchingCharacterId(targetCharacterId);
    setErrorMessage(null);
    try {
      await onSwitchCharacter(targetCharacterId);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Không thể chuyển nhân vật.');
    } finally {
      setSwitchingCharacterId(null);
    }
  };

  return (
    <section
      className="dock-panel-overlay characters-panel"
      aria-label="Hồ sơ nhân vật"
    >
      <div className="characters-panel-header">
        <div>
          <h2 className="characters-panel-title">Nhân vật &amp; Visual Novel Studio</h2>
          <p className="characters-panel-sub">
            Chọn người đồng hành, nạp gói Visual Novel và thử nhanh biểu cảm trực tiếp
          </p>
        </div>
        <div className="characters-header-actions">
          <button
            type="button"
            className={`voice-pack-pill status-${onnxVoicePackStatus}`}
            onClick={onOpenSettings}
          >
            {formatVoiceChipLabel(onnxVoicePackStatus)}
          </button>
          <button type="button" className="overlay-btn-secondary" onClick={onBackToStage}>
            <IconArrowLeft size={14} />
            <span>Quay lại Sân khấu</span>
          </button>
        </div>
      </div>

      {errorMessage && (
        <FloatingToastBanner
          toastId="characters-error-toast"
          variant="error"
          title="Không thể cập nhật nhân vật"
          subtitle={errorMessage}
          onDismiss={() => setErrorMessage(null)}
        />
      )}

      {statusToast && (
        <FloatingToastBanner
          toastId="characters-status-toast"
          variant={statusToast.variant}
          title={statusToast.title}
          subtitle={statusToast.subtitle}
          durationMs={statusToast.durationMs}
          onDismiss={() => setStatusToast(null)}
        />
      )}

      <div className="characters-studio-layout">
        <div className="characters-studio-left">
          <div className="wardrobe-top-card" aria-label="Bộ chọn nhân vật">
            <div className="wardrobe-section-label">NGƯỜI ĐỒNG HÀNH</div>
            <div className="companion-cards-grid">
              {availableCharacters.map((pack) => {
                const isSelected = pack.character_id === currentCharacterId;
                const isSwitching = switchingCharacterId === pack.character_id;
                const avatarAsset = resolveAvatarAssetForPack(pack);
                const avatarUrl = avatarAsset
                  ? thumbnails[`${pack.character_id}:${avatarAsset.asset_id}`]
                  : undefined;
                const initials = resolveCharacterShortKanji(pack.character_id, pack.display_name);
                const packBondLevel = isSelected ? activeBondLevel : 1;
                const packBondXp = isSelected ? activeBondXp : 0;

                return (
                  <article
                    key={pack.character_id}
                    className={`companion-card ${isSelected ? 'companion-card--active' : ''}`}
                    aria-label={`Thẻ nhân vật ${pack.display_name}`}
                  >
                    <div className="companion-card-top">
                      <div className="companion-avatar-box">
                        {avatarUrl ? (
                          <img
                            src={avatarUrl}
                            alt={pack.display_name}
                            className="companion-avatar-img"
                          />
                        ) : (
                          <span className="companion-avatar-fallback">{initials}</span>
                        )}
                      </div>
                      <div className="companion-identity">
                        <div className="companion-name-row">
                          <strong className="companion-name">{pack.display_name}</strong>
                          {isSelected ? (
                            <span className="character-active-badge">Đang chọn</span>
                          ) : (
                            onSwitchCharacter && (
                              <button
                                type="button"
                                className="companion-switch-btn"
                                disabled={switchingCharacterId !== null}
                                onClick={() => {
                                  void handleSwitchCharacter(pack.character_id);
                                }}
                              >
                                {isSwitching ? 'Đang chuyển…' : 'Chuyển sang'}
                              </button>
                            )
                          )}
                        </div>
                        <p className="companion-desc">{pack.description}</p>
                      </div>
                    </div>

                    <div className="companion-bond-row">
                      <span className="companion-bond-label">Thân thiết Lv.{packBondLevel}</span>
                      <div
                        className="bond-track companion-bond-track"
                        role="progressbar"
                        aria-label={`Độ thân thiết ${pack.display_name}`}
                        aria-valuenow={packBondXp}
                        aria-valuemin={0}
                        aria-valuemax={100}
                      >
                        <div className="bond-fill" style={{ width: `${packBondXp}%` }} />
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          </div>

          {character && (
            <div className="wardrobe-top-card wardrobe-controls-card">
              <div className="wardrobe-control-col">
                <div className="wardrobe-section-label">THỬ BIỂU CẢM</div>
                <div className="wardrobe-chip-grid">
                  {(character?.render_mode === 'vn_layered'
                    ? VN_MOOD_EMOTION_SLOTS
                    : dynamicEmotionList
                  ).map((emotionKey) => {
                    const isSelected = activeEmotion === emotionKey;
                    return (
                      <button
                        key={emotionKey}
                        type="button"
                        className={`wardrobe-chip ${isSelected ? 'wardrobe-chip--active' : ''}`}
                        aria-pressed={isSelected}
                        onClick={() => {
                          onSelectEmotion?.(emotionKey);
                        }}
                      >
                        {EMOTION_LABELS_VI[emotionKey] ?? emotionKey}
                      </button>
                    );
                  })}
                </div>
              </div>

              {onSelectScene && (
                <div className="wardrobe-control-col">
                  <div className="wardrobe-section-label">KHUNG CẢNH SÂN KHẤU</div>
                  <div className="bh-scene-swatch-grid">
                    {SCENE_OPTIONS.map((sceneOpt) => {
                      const isActiveScene = activeScene === sceneOpt.id;
                      return (
                        <button
                          key={sceneOpt.id}
                          type="button"
                          className={`bh-scene-swatch ${isActiveScene ? 'bh-scene-swatch--active' : ''}`}
                          aria-pressed={isActiveScene}
                          onClick={() => onSelectScene(sceneOpt.id)}
                        >
                          <span
                            className={`bh-scene-swatch-preview stage-scene--${sceneOpt.id}`}
                            aria-hidden="true"
                          />
                          <span className="bh-scene-swatch-label">{sceneOpt.label}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}

          {character && character.render_mode !== 'vn_layered' ? (
            <div className="wardrobe-static-fallback-card" aria-label="Chế độ ảnh tĩnh dự phòng">
              <h3 className="settings-section-title">Chế độ ảnh tĩnh dự phòng</h3>
              <p className="wardrobe-static-fallback-desc">
                Nhân vật hiện đang dùng bộ ảnh tĩnh mặc định. Hãy nạp gói Visual Novel (.aicpack
                hoặc thư mục) ở cột bên phải để mở khóa chớp mắt, nhép môi và 9 biểu cảm đầy đủ.
              </p>
            </div>
          ) : !character ? (
            <div className="journal-empty">
              Đang tải dữ liệu gói nhân vật từ Backend sidecar…
            </div>
          ) : null}
        </div>

        <div className="characters-studio-right">
          {character && (
            <VnModPackSection
              character={character}
              onConfigureVnPackPath={onConfigureVnPackPath}
              onImportVnPackArchive={onImportVnPackArchive}
              onSelectVnOutfit={onSelectVnOutfit}
              onNotify={(notice) => {
                if (notice.variant === 'error') {
                  setErrorMessage(notice.subtitle ?? notice.title);
                } else {
                  setErrorMessage(null);
                  setStatusToast({
                    variant: 'success',
                    title: notice.title,
                    subtitle: notice.subtitle,
                  });
                }
              }}
            />
          )}

          <SongbookSection
            characterId={currentCharacterId}
            connection={connection}
            activeMusic={activeMusic}
            onPlayMusicEntry={onPlayMusicEntry}
            onStopMusic={onStopMusic}
            onMusicVolumeSync={onMusicVolumeSync}
            onNotify={handleSongbookNotify}
          />

          <VnLivePreviewCard
            character={character}
            activeEmotion={activeEmotion}
            emotionLabel={EMOTION_LABELS_VI[activeEmotion] ?? activeEmotion}
            activeScene={activeScene}
            activeVnState={activeVnState}
            spriteUrl={spriteUrl}
            isSpeaking={isSpeaking}
            mouthLevel={mouthLevel}
            loadVnAssetBlob={loadVnAssetBlob}
            onCycleVnVariant={onCycleVnVariant}
            onBackToStage={onBackToStage}
          />
        </div>
      </div>
    </section>
  );
};
