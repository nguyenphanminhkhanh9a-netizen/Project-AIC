import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { resolveCharacterShortKanji, resolveCharacterShortName } from '../lib/characterDisplay';
import type {
  ActiveMusicState,
  CharacterAssetSummary,
  CharacterSummary,
  CustomSceneEntry,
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
  customScenes?: CustomSceneEntry[];
  activeCustomSceneId?: string | null;
  customSceneThumbUrls?: Record<string, string>;
  liveSceneMotionEnabled?: boolean;
  isUploadingScene?: boolean;
  scrollToScenesNonce?: number;
  relationshipProfile?: RelationshipProfilePublic | null;
  onnxVoicePackStatus: OnnxVoicePackStatus;
  onPreviewAsset?: (asset: CharacterAssetSummary) => void;
  onSelectEmotion?: (emotion: EmotionKey) => void;
  onSwitchCharacter?: (characterId: string) => void | Promise<void>;
  onSelectScene?: (scene: ScenePresetId) => void;
  onSelectCustomScene?: (sceneId: string) => void;
  onUploadCustomScene?: (file: File, title?: string) => Promise<CustomSceneEntry>;
  onDeleteCustomScene?: (sceneId: string) => Promise<void>;
  onToggleLiveSceneMotion?: (enabled: boolean) => void;
  onLoadThumbnail?: (characterId: string, assetId: string) => Promise<string | null>;
  characterAvatarUrls?: Record<string, string>;
  onUploadAvatar?: (characterId: string, file: File) => Promise<unknown>;
  onResetAvatar?: (characterId: string) => Promise<unknown>;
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

const EMOTION_LABELS_LOWER: Record<string, string> = {
  neutral: 'Bình tĩnh',
  shy: 'Ngại ngùng',
  happy: 'Vui vẻ',
  pout: 'Giận dỗi',
  comforting: 'An ủi',
  sad: 'Buồn',
  surprised: 'Ngạc nhiên',
  thinking: 'Suy nghĩ',
  angry: 'Tức giận',
};

const EMOTION_LABELS_PREVIEW: Record<string, string> = {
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
  { id: 'default', label: 'Giờ xanh' },
  { id: 'cozy_study', label: 'Sương mù' },
  { id: 'sunset_warm', label: 'Hoàng hôn' },
];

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
  customScenes = [],
  activeCustomSceneId = null,
  customSceneThumbUrls = {},
  liveSceneMotionEnabled = true,
  isUploadingScene = false,
  scrollToScenesNonce = 0,
  onnxVoicePackStatus,
  onSelectEmotion,
  onSwitchCharacter,
  onSelectScene,
  onSelectCustomScene,
  onUploadCustomScene,
  onDeleteCustomScene,
  onToggleLiveSceneMotion,
  onLoadThumbnail,
  characterAvatarUrls,
  onUploadAvatar,
  onResetAvatar,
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
  const currentShortName = resolveCharacterShortName(character?.display_name ?? 'Nakano Miku');
  const [switchingCharacterId, setSwitchingCharacterId] = useState<string | null>(null);
  const [statusToast, setStatusToast] = useState<StatusToastState | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [thumbnails, setThumbnails] = useState<Record<string, string>>({});
  const [avatarBusyCharId, setAvatarBusyCharId] = useState<string | null>(null);
  const avatarFileInputRef = useRef<HTMLInputElement | null>(null);
  const avatarTargetCharIdRef = useRef<string | null>(null);
  const sceneFileInputRef = useRef<HTMLInputElement | null>(null);
  const scenesSectionRef = useRef<HTMLElement | null>(null);

  const handleAvatarFileChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    const targetCharId = avatarTargetCharIdRef.current;
    event.target.value = '';
    avatarTargetCharIdRef.current = null;
    if (!file || !targetCharId || !onUploadAvatar) {
      return;
    }
    setAvatarBusyCharId(targetCharId);
    setErrorMessage(null);
    try {
      await onUploadAvatar(targetCharId, file);
    } catch (err) {
      setErrorMessage(
        err instanceof Error && err.message.trim()
          ? err.message
          : 'Không thể cập nhật ảnh đại diện.',
      );
    } finally {
      setAvatarBusyCharId(null);
    }
  };

  const handleResetAvatarClick = async (targetCharId: string) => {
    if (!onResetAvatar) {
      return;
    }
    setAvatarBusyCharId(targetCharId);
    setErrorMessage(null);
    try {
      await onResetAvatar(targetCharId);
    } catch (err) {
      setErrorMessage(
        err instanceof Error && err.message.trim()
          ? err.message
          : 'Không thể đặt lại ảnh đại diện.',
      );
    } finally {
      setAvatarBusyCharId(null);
    }
  };

  useEffect(() => {
    if (scrollToScenesNonce > 0) {
      scenesSectionRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    }
  }, [scrollToScenesNonce]);

  const activeCustomSceneEntry = useMemo(
    () =>
      activeCustomSceneId
        ? (customScenes.find((item) => item.scene_id === activeCustomSceneId) ?? null)
        : null,
    [activeCustomSceneId, customScenes],
  );
  const activeCustomSceneThumbUrl = activeCustomSceneEntry
    ? (customSceneThumbUrls[activeCustomSceneEntry.scene_id] ?? null)
    : null;

  const handleSceneFileChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || !onUploadCustomScene) {
      return;
    }
    try {
      setErrorMessage(null);
      const created = await onUploadCustomScene(file);
      setStatusToast({
        variant: 'success',
        title: 'Đã thêm hình nền mới.',
        subtitle: created.title,
      });
    } catch (err) {
      const msg =
        err instanceof Error && err.message.trim()
          ? err.message
          : 'Không thể thêm hình nền này. Vui lòng thử tệp khác.';
      setErrorMessage(msg);
    }
  };

  const handleDeleteSceneClick = async (entry: CustomSceneEntry) => {
    if (!onDeleteCustomScene) {
      return;
    }
    try {
      setErrorMessage(null);
      await onDeleteCustomScene(entry.scene_id);
      setStatusToast({
        variant: 'info',
        title: 'Đã xoá hình nền.',
        subtitle: entry.title,
      });
    } catch (err) {
      const msg =
        err instanceof Error && err.message.trim()
          ? err.message
          : 'Không thể xoá hình nền này.';
      setErrorMessage(msg);
    }
  };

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

  const dynamicEmotionList = useMemo(() => {
    const seen = new Set<string>(EMOTION_SLOTS);
    const list: EmotionKey[] = [...EMOTION_SLOTS];
    for (const asset of assets) {
      if (asset.emotion && !seen.has(asset.emotion)) {
        seen.add(asset.emotion);
        list.push(asset.emotion as EmotionKey);
      }
    }
    return list;
  }, [assets]);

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
      <header className="bh-page-head">
        <div className="bh-page-head-copy">
          <h2 className="bh-page-title">Nhân vật</h2>
          <p className="bh-page-sub">
            Chọn người đồng hành, thử biểu cảm, đổi trang phục, khung cảnh và hộp nhạc.
          </p>
        </div>
        <div className="bh-page-head-actions">
          <button type="button" className="bh-ghost-pill" onClick={onBackToStage}>
            <IconArrowLeft size={13} />
            <span>Về Trang chủ</span>
          </button>
        </div>
      </header>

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

      <div className="char-grid">
        <div className="char-left-col">
          <section className="bh-char-section" aria-label="Bộ chọn nhân vật">
            <h3 className="bh-section-heading">
              <span className="bh-section-heading-text">Người đồng hành</span>
              <span className="bh-section-heading-line" aria-hidden="true" />
            </h3>

            <input
              ref={avatarFileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              className="sr-only"
              aria-label="Chọn ảnh đại diện nhân vật"
              onChange={(event) => {
                void handleAvatarFileChange(event);
              }}
            />

            <div className="bh-char-cards-grid">
              {availableCharacters.map((pack) => {
                const isSelected = pack.character_id === currentCharacterId;
                const isSwitching = switchingCharacterId === pack.character_id;
                const isAvatarBusy = avatarBusyCharId === pack.character_id;
                const avatarAsset = resolveAvatarAssetForPack(pack);
                const fallbackThumb = avatarAsset
                  ? thumbnails[`${pack.character_id}:${avatarAsset.asset_id}`]
                  : undefined;
                const cardAvatarUrl = characterAvatarUrls?.[pack.character_id] ?? fallbackThumb;
                const initials = resolveCharacterShortKanji(pack.character_id, pack.display_name);
                const voiceReady = isSelected && onnxVoicePackStatus === 'configured';

                return (
                  <article
                    key={pack.character_id}
                    className={`bh-char-card ${isSelected ? 'is-active' : ''}`}
                    aria-label={`Thẻ nhân vật ${pack.display_name}`}
                  >
                    <div className="bh-char-portrait">
                      {cardAvatarUrl ? (
                        <img
                          src={cardAvatarUrl}
                          alt={pack.display_name}
                          className="bh-char-portrait-img"
                        />
                      ) : (
                        <span className="bh-char-portrait-kanji">{initials}</span>
                      )}
                      {(onUploadAvatar || (onResetAvatar && pack.has_custom_avatar)) && (
                        <div className="bh-char-avatar-actions">
                          {onUploadAvatar && (
                            <button
                              type="button"
                              className="bh-char-avatar-btn"
                              disabled={avatarBusyCharId !== null}
                              onClick={() => {
                                avatarTargetCharIdRef.current = pack.character_id;
                                avatarFileInputRef.current?.click();
                              }}
                            >
                              {isAvatarBusy ? 'Đang lưu…' : 'Đổi ảnh'}
                            </button>
                          )}
                          {onResetAvatar && pack.has_custom_avatar && (
                            <button
                              type="button"
                              className="bh-char-avatar-btn bh-char-avatar-btn--reset"
                              disabled={avatarBusyCharId !== null}
                              onClick={() => {
                                void handleResetAvatarClick(pack.character_id);
                              }}
                            >
                              Mặc định
                            </button>
                          )}
                        </div>
                      )}
                    </div>

                    <div className="bh-char-card-body">
                      <strong className="bh-char-card-name">{pack.display_name}</strong>

                      {isSelected ? (
                        <span className="bh-char-card-status">Đang ở cùng bạn</span>
                      ) : onSwitchCharacter ? (
                        <button
                          type="button"
                          className="bh-char-switch-btn"
                          disabled={switchingCharacterId !== null}
                          onClick={() => {
                            void handleSwitchCharacter(pack.character_id);
                          }}
                        >
                          {isSwitching ? 'Đang chuyển…' : 'Nhấn để chuyển sang'}
                        </button>
                      ) : (
                        <span className="bh-char-card-status">Chưa gặp</span>
                      )}

                      <button
                        type="button"
                        className={`bh-char-voice-line ${voiceReady ? 'is-ready' : 'is-warn'}`}
                        onClick={onOpenSettings}
                      >
                        <span aria-hidden="true">●</span>
                        <span>
                          {voiceReady ? 'Giọng nói sẵn sàng' : 'Giọng nói cần kiểm tra'}
                        </span>
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
          </section>

          {character ? (
            <section className="bh-char-section" aria-label="Thử biểu cảm">
              <h3 className="bh-section-heading">
                <span className="bh-section-heading-text">Thử biểu cảm</span>
                <span className="bh-section-heading-line" aria-hidden="true" />
              </h3>

              <div className="bh-emotion-chips">
                {(character.render_mode === 'vn_layered'
                  ? VN_MOOD_EMOTION_SLOTS
                  : dynamicEmotionList
                ).map((emotionKey) => {
                  const isSelected = activeEmotion === emotionKey;
                  return (
                    <button
                      key={emotionKey}
                      type="button"
                      className={`bh-chip ${isSelected ? 'is-active' : ''}`}
                      aria-pressed={isSelected}
                      onClick={() => {
                        onSelectEmotion?.(emotionKey);
                      }}
                    >
                      {EMOTION_LABELS_LOWER[emotionKey] ?? emotionKey}
                    </button>
                  );
                })}
              </div>
            </section>
          ) : (
            <p className="mem-muted-copy">Đang tải dữ liệu gói nhân vật từ Backend sidecar…</p>
          )}

          {character && onSelectScene && (
            <section
              ref={scenesSectionRef}
              id="bh-scenes-section"
              className="bh-char-section"
              aria-label="Khung cảnh nền"
            >
              <h3 className="bh-section-heading">
                <span className="bh-section-heading-text">Khung cảnh nền</span>
                <span className="bh-section-heading-line" aria-hidden="true" />
              </h3>

              <div className="bh-scene-swatches">
                {SCENE_OPTIONS.map((sceneOpt) => {
                  const isActiveScene = !activeCustomSceneId && activeScene === sceneOpt.id;
                  return (
                    <button
                      key={sceneOpt.id}
                      type="button"
                      className={`bh-scene-card stage-scene--${sceneOpt.id} ${
                        isActiveScene ? 'is-active' : ''
                      }`}
                      aria-pressed={isActiveScene}
                      onClick={() => onSelectScene(sceneOpt.id)}
                    >
                      <span className="bh-scene-card-label">{sceneOpt.label}</span>
                    </button>
                  );
                })}

                {customScenes.map((entry) => {
                  const isActiveCustom = activeCustomSceneId === entry.scene_id;
                  const thumbUrl = customSceneThumbUrls[entry.scene_id] ?? null;
                  return (
                    <div key={entry.scene_id} className="bh-scene-card-wrap">
                      <button
                        type="button"
                        className={`bh-scene-card bh-scene-card--custom ${
                          isActiveCustom ? 'is-active' : ''
                        }`}
                        aria-pressed={isActiveCustom}
                        onClick={() => onSelectCustomScene?.(entry.scene_id)}
                      >
                        {thumbUrl && (
                          <img
                            className="bh-scene-card-img"
                            src={thumbUrl}
                            alt=""
                            aria-hidden="true"
                          />
                        )}
                        <span className="bh-scene-card-scrim" aria-hidden="true" />
                        {entry.kind === 'video' && (
                          <span className="bh-scene-video-badge">ĐỘNG</span>
                        )}
                        <span className="bh-scene-card-label">{entry.title}</span>
                      </button>
                      {onDeleteCustomScene && !entry.is_builtin && (
                        <button
                          type="button"
                          className="bh-scene-delete-btn"
                          aria-label={`Xoá hình nền ${entry.title}`}
                          title={`Xoá ${entry.title}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleDeleteSceneClick(entry);
                          }}
                        >
                          ×
                        </button>
                      )}
                    </div>
                  );
                })}

                {onUploadCustomScene && (
                  <>
                    <button
                      type="button"
                      className="bh-scene-card bh-scene-add-card"
                      disabled={isUploadingScene}
                      onClick={() => sceneFileInputRef.current?.click()}
                    >
                      <span className="bh-scene-add-plus" aria-hidden="true">+</span>
                      <span className="bh-scene-add-title">
                        {isUploadingScene ? 'Đang thêm hình nền…' : 'Thêm hình nền'}
                      </span>
                      <span className="bh-scene-add-sub">Ảnh · Video MP4/WebM</span>
                    </button>
                    <input
                      ref={sceneFileInputRef}
                      type="file"
                      accept=".png,.jpg,.jpeg,.webp,.mp4,.webm,image/png,image/jpeg,image/webp,video/mp4,video/webm"
                      hidden
                      aria-label="Chọn tệp hình nền"
                      onChange={(e) => {
                        void handleSceneFileChange(e);
                      }}
                    />
                  </>
                )}
              </div>

              {onToggleLiveSceneMotion && (
                <div className="bh-scene-motion-row">
                  <div className="bh-scene-motion-copy">
                    <span className="bh-scene-motion-title">Phát hình nền động</span>
                    <span className="bh-scene-motion-sub">
                      Tắt để đứng yên khung hình như ảnh tĩnh, giúp nhẹ máy hơn
                    </span>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={liveSceneMotionEnabled}
                    aria-label="Phát hình nền động"
                    className={`bh-switch-btn ${liveSceneMotionEnabled ? 'is-on' : ''}`}
                    onClick={() => onToggleLiveSceneMotion(!liveSceneMotionEnabled)}
                  >
                    <span className="bh-switch-thumb" aria-hidden="true" />
                  </button>
                </div>
              )}
            </section>
          )}
        </div>

        <div className="char-right-col">
          <VnLivePreviewCard
            character={character}
            activeEmotion={activeEmotion}
            emotionLabel={EMOTION_LABELS_PREVIEW[activeEmotion] ?? activeEmotion}
            activeScene={activeScene}
            activeCustomScene={activeCustomSceneEntry}
            customSceneThumbUrl={activeCustomSceneThumbUrl}
            activeVnState={activeVnState}
            spriteUrl={spriteUrl}
            isSpeaking={isSpeaking}
            mouthLevel={mouthLevel}
            loadVnAssetBlob={loadVnAssetBlob}
            onCycleVnVariant={onCycleVnVariant}
            onBackToStage={onBackToStage}
          />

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
            characterShortName={currentShortName}
            connection={connection}
            activeMusic={activeMusic}
            onPlayMusicEntry={onPlayMusicEntry}
            onStopMusic={onStopMusic}
            onMusicVolumeSync={onMusicVolumeSync}
            onNotify={handleSongbookNotify}
          />
        </div>
      </div>
    </section>
  );
};
