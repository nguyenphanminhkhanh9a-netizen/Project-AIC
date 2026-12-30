import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { resolveCharacterShortKanji } from '../lib/characterDisplay';
import {
  analyzeImageElementLuminance,
  computeAdaptiveLightingProfile,
  DEFAULT_OUTFIT_METRICS,
  type OutfitLuminanceMetrics,
} from '../lib/sceneLighting';
import {
  DIALOGUE_FONT_CSS_MAP,
  DIALOGUE_FONT_OPTIONS,
  STAGE_DIALOGUE_STYLE_OPTIONS,
  type DialogueFontId,
  type StageDialogueStyle,
} from '../lib/stageAppearance';
import type { CustomSceneEntry, ScenePresetId, VnRenderState } from '../lib/types';
import { BlueHourSceneBackdrop } from './BlueHourSceneBackdrop';
import { FloatingToastBanner } from './FloatingToast';
import { IconArrowLeft } from './Icons';
import { VnLayeredSprite } from './VnLayeredSprite';

export interface ScenesPanelProps {
  characterId: string;
  characterDisplayName: string;
  characterShortName: string;
  activeScene: ScenePresetId;
  customScenes: CustomSceneEntry[];
  activeCustomSceneId: string | null;
  customSceneThumbUrls: Record<string, string>;
  activeCustomSceneMediaUrl?: string | null;
  liveSceneMotionEnabled: boolean;
  isUploadingScene?: boolean;
  scrimOpacity: number;
  adaptiveLightingEnabled: boolean;
  dialogueStyle: StageDialogueStyle;
  dialogueFont: DialogueFontId;
  spriteUrl?: string | null;
  characterAvatarUrl?: string | null;
  activeVnState?: VnRenderState | null;
  preferVnLayered?: boolean;
  loadVnAssetBlob?: (characterId: string, relPath: string) => Promise<Blob>;
  onSelectScene: (scene: ScenePresetId) => void;
  onSelectCustomScene: (sceneId: string) => void;
  onUploadCustomScene: (file: File, title?: string) => Promise<CustomSceneEntry>;
  onDeleteCustomScene: (sceneId: string) => Promise<void>;
  onToggleLiveSceneMotion: (enabled: boolean) => void;
  onChangeScrimOpacity: (opacity: number) => void;
  onToggleAdaptiveLighting: (enabled: boolean) => void;
  onChangeDialogueStyle: (style: StageDialogueStyle) => void;
  onChangeDialogueFont: (font: DialogueFontId) => void;
  onBackToStage: () => void;
}

const PRESET_SCENES: Array<{ id: ScenePresetId; label: string }> = [
  { id: 'default', label: 'Giờ xanh' },
  { id: 'cozy_study', label: 'Sương mù' },
  { id: 'sunset_warm', label: 'Hoàng hôn' },
];

const SAMPLE_SUBTITLE_TEXT =
  'Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt.';

export const ScenesPanel: React.FC<ScenesPanelProps> = ({
  characterId,
  characterDisplayName,
  characterShortName,
  activeScene,
  customScenes,
  activeCustomSceneId,
  customSceneThumbUrls,
  activeCustomSceneMediaUrl = null,
  liveSceneMotionEnabled,
  isUploadingScene = false,
  scrimOpacity,
  adaptiveLightingEnabled,
  dialogueStyle,
  dialogueFont,
  spriteUrl = null,
  characterAvatarUrl = null,
  activeVnState = null,
  preferVnLayered = false,
  loadVnAssetBlob,
  onSelectScene,
  onSelectCustomScene,
  onUploadCustomScene,
  onDeleteCustomScene,
  onToggleLiveSceneMotion,
  onChangeScrimOpacity,
  onToggleAdaptiveLighting,
  onChangeDialogueStyle,
  onChangeDialogueFont,
  onBackToStage,
}) => {
  const [showPreviewCharacter, setShowPreviewCharacter] = useState(true);
  const [prefersReducedMotion, setPrefersReducedMotion] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return false;
    }
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  });
  const previewVideoRef = useRef<HTMLVideoElement | null>(null);
  const previewWakeupCleanupRef = useRef<(() => void) | null>(null);
  const [outfitMetrics, setOutfitMetrics] = useState<OutfitLuminanceMetrics | null>(null);
  const lastLightingSourceRef = useRef<{ img: HTMLImageElement; cacheKey: string } | null>(null);
  const rawId = useId();
  const lightingFilterId = `bh-scenes-preview-lighting-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const [statusToast, setStatusToast] = useState<{
    variant: 'info' | 'success';
    title: string;
    subtitle?: string;
  } | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const activeCustomEntry = useMemo(
    () =>
      activeCustomSceneId
        ? (customScenes.find((item) => item.scene_id === activeCustomSceneId) ?? null)
        : null,
    [activeCustomSceneId, customScenes],
  );
  const activeCustomThumb = activeCustomEntry
    ? (customSceneThumbUrls[activeCustomEntry.scene_id] ?? null)
    : null;
  const shouldPlayPreviewVideo = Boolean(
    liveSceneMotionEnabled && !prefersReducedMotion && activeCustomSceneMediaUrl,
  );
  const shouldPlayPreviewVideoRef = useRef(shouldPlayPreviewVideo);
  shouldPlayPreviewVideoRef.current = shouldPlayPreviewVideo;

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const handleChange = () => setPrefersReducedMotion(mq.matches);
    mq.addEventListener?.('change', handleChange);
    return () => mq.removeEventListener?.('change', handleChange);
  }, []);

  const clearPreviewWakeupListeners = useCallback(() => {
    if (previewWakeupCleanupRef.current) {
      previewWakeupCleanupRef.current();
      previewWakeupCleanupRef.current = null;
    }
  }, []);

  const attachPreviewWakeupListeners = useCallback(
    (videoEl: HTMLVideoElement) => {
      clearPreviewWakeupListeners();
      const handleWakeup = () => {
        clearPreviewWakeupListeners();
        if (shouldPlayPreviewVideoRef.current && previewVideoRef.current === videoEl) {
          const retryPromise = videoEl.play?.();
          if (retryPromise && typeof retryPromise.catch === 'function') {
            retryPromise.catch(() => {});
          }
        }
      };
      window.addEventListener('pointerdown', handleWakeup, { once: true });
      window.addEventListener('keydown', handleWakeup, { once: true });
      previewWakeupCleanupRef.current = () => {
        window.removeEventListener('pointerdown', handleWakeup);
        window.removeEventListener('keydown', handleWakeup);
      };
    },
    [clearPreviewWakeupListeners],
  );

  const tryPlayPreviewVideo = useCallback(
    (videoEl: HTMLVideoElement) => {
      const playPromise = videoEl.play?.();
      if (playPromise && typeof playPromise.then === 'function') {
        playPromise.then(
          () => {
            clearPreviewWakeupListeners();
          },
          () => {
            if (shouldPlayPreviewVideoRef.current && previewVideoRef.current === videoEl) {
              attachPreviewWakeupListeners(videoEl);
            }
          },
        );
      }
    },
    [attachPreviewWakeupListeners, clearPreviewWakeupListeners],
  );

  const activeCustomEntryKind = activeCustomEntry?.kind ?? null;
  const activeCustomEntryId = activeCustomEntry?.scene_id ?? null;

  useEffect(() => {
    const videoEl = previewVideoRef.current;
    if (activeCustomEntryKind !== 'video' || !videoEl) {
      clearPreviewWakeupListeners();
      return;
    }
    if (shouldPlayPreviewVideo) {
      tryPlayPreviewVideo(videoEl);
    } else {
      clearPreviewWakeupListeners();
      videoEl.pause?.();
    }
    return () => {
      clearPreviewWakeupListeners();
      videoEl.pause?.();
    };
  }, [
    shouldPlayPreviewVideo,
    activeCustomSceneMediaUrl,
    activeCustomEntryId,
    activeCustomEntryKind,
    tryPlayPreviewVideo,
    clearPreviewWakeupListeners,
  ]);
  const presetLabel = PRESET_SCENES.find((p) => p.id === activeScene)?.label ?? 'Giờ xanh';
  const activeTitle = activeCustomEntry?.title ?? presetLabel;
  const activeKindLabel =
    activeCustomEntry?.kind === 'video' ? 'Hình nền động' : 'Nền tĩnh';

  const activeSpecText = useMemo(() => {
    if (!activeCustomEntry) {
      return `${presetLabel} · Nền mặc định`;
    }
    const parts = [activeCustomEntry.title];
    if (activeCustomEntry.kind === 'video') {
      parts.push(activeCustomEntry.mime_type === 'video/webm' ? 'Video WebM' : 'Video MP4');
    } else {
      parts.push('Ảnh tĩnh');
    }
    if (activeCustomEntry.width && activeCustomEntry.height) {
      parts.push(`${activeCustomEntry.width}×${activeCustomEntry.height}`);
    }
    if (activeCustomEntry.duration_s && activeCustomEntry.duration_s > 0) {
      parts.push(`${Math.round(activeCustomEntry.duration_s)}s`);
    }
    return parts.join(' · ');
  }, [activeCustomEntry, presetLabel]);

  const lightingMeta = !adaptiveLightingEnabled
    ? 'giữ màu gốc'
    : activeCustomEntry
      ? activeCustomEntry.luminance >= 0.65
        ? 'nền sáng · giữ màu gốc'
        : 'tản đều · tự động'
      : activeScene === 'cozy_study'
        ? 'tản sương · tự động'
        : activeScene === 'sunset_warm'
          ? 'chiều tà · tự động'
          : 'ánh trăng · tự động';

  const scrimPercent = Math.round(scrimOpacity * 100);
  const previewFontCss = DIALOGUE_FONT_CSS_MAP[dialogueFont];
  const shortKanji = resolveCharacterShortKanji(characterId, characterDisplayName);

  const updateMetricsIfChanged = useCallback((next: OutfitLuminanceMetrics) => {
    setOutfitMetrics((prev) => {
      if (
        prev &&
        prev.isMeasured === next.isMeasured &&
        Math.abs(prev.highlightShare - next.highlightShare) < 0.001 &&
        Math.abs(prev.darkShare - next.darkShare) < 0.001 &&
        Math.abs(prev.p85Luminance - next.p85Luminance) < 0.001
      ) {
        return prev;
      }
      return next;
    });
  }, []);

  const handleLightingSourceReady = useCallback(
    (img: HTMLImageElement, cacheKey: string) => {
      lastLightingSourceRef.current = { img, cacheKey };
      if (!adaptiveLightingEnabled) {
        return;
      }
      const next = analyzeImageElementLuminance(img, cacheKey);
      updateMetricsIfChanged(next);
    },
    [adaptiveLightingEnabled, updateMetricsIfChanged],
  );

  useEffect(() => {
    if (!adaptiveLightingEnabled) {
      return;
    }
    const last = lastLightingSourceRef.current;
    if (last && last.img.complete && last.img.naturalWidth > 0) {
      const next = analyzeImageElementLuminance(last.img, last.cacheKey);
      updateMetricsIfChanged(next);
    }
  }, [adaptiveLightingEnabled, updateMetricsIfChanged]);

  useEffect(() => {
    if (!activeVnState && !spriteUrl) {
      lastLightingSourceRef.current = null;
      setOutfitMetrics(null);
    }
  }, [activeVnState, spriteUrl]);

  const lightingProfile = useMemo(
    () =>
      computeAdaptiveLightingProfile(
        activeCustomEntry ? 'default' : activeScene,
        outfitMetrics ?? DEFAULT_OUTFIT_METRICS,
        {
          backdropLuminance: activeCustomEntry ? activeCustomEntry.luminance : null,
          lightDirectionOverride: activeCustomEntry ? 'ambient' : null,
        },
      ),
    [activeScene, outfitMetrics, activeCustomEntry],
  );
  const isLightingActive = adaptiveLightingEnabled && lightingProfile.strength > 0.001;

  const handleFileChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) {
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
      setErrorMessage(
        err instanceof Error && err.message.trim()
          ? err.message
          : 'Không thể thêm hình nền này. Vui lòng thử tệp khác.',
      );
    }
  };

  const handleDeleteClick = async (entry: CustomSceneEntry) => {
    try {
      setErrorMessage(null);
      await onDeleteCustomScene(entry.scene_id);
      setStatusToast({
        variant: 'info',
        title: 'Đã xoá hình nền.',
        subtitle: entry.title,
      });
    } catch (err) {
      setErrorMessage(
        err instanceof Error && err.message.trim()
          ? err.message
          : 'Không thể xoá hình nền này.',
      );
    }
  };

  const renderPreviewAvatar = (sizePx: 16 | 18 | 20) => (
    <span className={`bh-stage-avatar bh-stage-avatar--${sizePx}`} aria-hidden="true">
      {characterAvatarUrl ? (
        <img src={characterAvatarUrl} alt="" className="bh-stage-avatar-img" />
      ) : (
        <span className="bh-stage-avatar-fallback">{shortKanji}</span>
      )}
    </span>
  );

  const renderSampleSubtitle = () => {
    if (dialogueStyle === 'glass_card') {
      return (
        <div className="bh-glass-card" data-dialogue-style="glass_card">
          <div className="bh-glass-head">
            <div className="bh-glass-identity">
              {renderPreviewAvatar(20)}
              <span className="stage-subtitle-speaker bh-stage-name">{characterShortName}</span>
              <span className="bh-sub-dot" aria-hidden="true">·</span>
              <span className="stage-subtitle-emotion bh-stage-emotion">bình tĩnh</span>
            </div>
            <span className="bh-glass-user-echo">Bạn: Lorem ipsum dolor sit amet</span>
          </div>
          <div className="bh-glass-body">
            <p className="stage-subtitle-text bh-glass-text">{SAMPLE_SUBTITLE_TEXT}</p>
          </div>
        </div>
      );
    }
    if (dialogueStyle === 'live_stream') {
      return (
        <div className="bh-live-stream-dock" data-dialogue-style="live_stream">
          <div className="bh-stream-bubble bh-stream-bubble--user bh-stream-depth--0">
            <p className="bh-stream-user-text">Lorem ipsum dolor sit amet</p>
          </div>
          <div className="bh-stream-bubble bh-stream-bubble--miku bh-stream-bubble--miku-latest bh-stream-depth--0">
            <div className="bh-stream-miku-head">
              {renderPreviewAvatar(18)}
              <span className="bh-stage-name">{characterShortName}</span>
              <span className="bh-sub-dot" aria-hidden="true">·</span>
              <span className="bh-stage-emotion">bình tĩnh</span>
            </div>
            <p className="bh-stream-miku-text">{SAMPLE_SUBTITLE_TEXT}</p>
          </div>
        </div>
      );
    }
    return (
      <div className="bh-cap-wrap" data-dialogue-style="capsule_pill">
        <div className="bh-cap-identity">
          {renderPreviewAvatar(16)}
          <span className="stage-subtitle-speaker bh-stage-name">{characterShortName}</span>
          <span className="bh-sub-dot" aria-hidden="true">·</span>
          <span className="stage-subtitle-emotion bh-stage-emotion">bình tĩnh</span>
        </div>
        <div className="bh-cap-pill">
          <p className="stage-subtitle-text bh-cap-text">{SAMPLE_SUBTITLE_TEXT}</p>
        </div>
      </div>
    );
  };

  return (
    <section
      className="dock-panel-overlay characters-panel scenes-panel--balanced"
      aria-label="Khung cảnh"
    >
      <header className="bh-page-head">
        <div className="bh-page-head-copy">
          <h2 className="bh-page-title">Khung cảnh</h2>
          <p className="bh-page-sub">
            Chọn cảnh nền, cân chỉnh ánh sáng, kiểu lời thoại và kiểu chữ hiển thị ngoài Trang chủ.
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
          toastId="scenes-error-toast"
          variant="error"
          title="Không thể cập nhật khung cảnh"
          subtitle={errorMessage}
          onDismiss={() => setErrorMessage(null)}
        />
      )}

      {statusToast && (
        <FloatingToastBanner
          toastId="scenes-status-toast"
          variant={statusToast.variant}
          title={statusToast.title}
          subtitle={statusToast.subtitle}
          onDismiss={() => setStatusToast(null)}
        />
      )}

      <div className="bh-scenes-hero">
        <aside className="bh-preview-section" aria-label="Xem trước sân khấu">
          <h3 className="bh-section-heading">
            <span className="bh-section-heading-text">Xem trước sân khấu</span>
            <span className="bh-section-heading-line" aria-hidden="true" />
          </h3>

          <div className="bh-preview-frame">
            <div className={`bh-preview-viewport stage-scene--${activeScene}`}>
              {!activeCustomEntry ? (
                <BlueHourSceneBackdrop sceneId={activeScene} />
              ) : activeCustomEntry.kind === 'video' && activeCustomSceneMediaUrl ? (
                <video
                  key={activeCustomEntry.scene_id}
                  ref={previewVideoRef}
                  className="bh-preview-custom-bg"
                  src={activeCustomSceneMediaUrl}
                  poster={activeCustomThumb ?? undefined}
                  autoPlay={shouldPlayPreviewVideo}
                  muted
                  loop
                  playsInline
                  preload={shouldPlayPreviewVideo ? 'auto' : 'metadata'}
                  aria-hidden="true"
                  onLoadedData={(e) => {
                    if (shouldPlayPreviewVideo && e.currentTarget.paused) {
                      tryPlayPreviewVideo(e.currentTarget);
                    }
                  }}
                  onCanPlay={(e) => {
                    if (shouldPlayPreviewVideo && e.currentTarget.paused) {
                      tryPlayPreviewVideo(e.currentTarget);
                    }
                  }}
                />
              ) : (
                activeCustomThumb && (
                  <img
                    className="bh-preview-custom-bg"
                    src={activeCustomThumb}
                    alt=""
                    aria-hidden="true"
                  />
                )
              )}
              <div
                className="bh-scene-preview-scrim"
                style={{ opacity: scrimOpacity }}
                aria-hidden="true"
              />

              {isLightingActive && (
                <svg
                  className="bh-lighting-svg-defs"
                  width="0"
                  height="0"
                  aria-hidden="true"
                  focusable="false"
                >
                  <defs>
                    <filter
                      id={lightingFilterId}
                      x="-12%"
                      y="-12%"
                      width="124%"
                      height="124%"
                      colorInterpolationFilters="sRGB"
                    >
                      <feComponentTransfer in="SourceGraphic" result="graded">
                        <feFuncR type="table" tableValues={lightingProfile.tableR} />
                        <feFuncG type="table" tableValues={lightingProfile.tableG} />
                        <feFuncB type="table" tableValues={lightingProfile.tableB} />
                        <feFuncA type="identity" />
                      </feComponentTransfer>
                      <feOffset
                        in="SourceAlpha"
                        dx={lightingProfile.rimDx}
                        dy={lightingProfile.rimDy}
                        result="shiftedAlpha"
                      />
                      <feComposite
                        in="SourceAlpha"
                        in2="shiftedAlpha"
                        operator="out"
                        result="rimEdge"
                      />
                      <feGaussianBlur
                        in="rimEdge"
                        stdDeviation={lightingProfile.rimBlur}
                        result="rimSoft"
                      />
                      <feFlood
                        floodColor={lightingProfile.rimColor}
                        floodOpacity={lightingProfile.rimOpacity}
                        result="rimTint"
                      />
                      <feComposite
                        in="rimTint"
                        in2="rimSoft"
                        operator="in"
                        result="coloredRim"
                      />
                      <feBlend in="graded" in2="coloredRim" mode="screen" result="withRim" />
                      <feDropShadow
                        in="withRim"
                        dx="0"
                        dy="6"
                        stdDeviation="8"
                        floodColor={lightingProfile.dropShadowColor}
                        floodOpacity={lightingProfile.dropShadowOpacity}
                      />
                    </filter>
                  </defs>
                </svg>
              )}

              <span className="bh-scene-preview-tag">
                {activeTitle} · {activeKindLabel}
              </span>

              <div className="bh-scene-preview-top-right">
                <button
                  type="button"
                  className="bh-scene-preview-char-btn"
                  aria-pressed={!showPreviewCharacter}
                  onClick={() => setShowPreviewCharacter((prev) => !prev)}
                >
                  {showPreviewCharacter ? 'Ẩn nhân vật' : 'Hiện nhân vật'}
                </button>
                <span className="bh-preview-sync-pill">
                  <span className="bh-preview-sync-dot" aria-hidden="true" />
                  <span>Đồng bộ Trang chủ</span>
                </span>
              </div>

              {showPreviewCharacter && (
                <>
                  <div
                    className={`bh-stage-character-halo ${isLightingActive ? 'is-active' : ''}`}
                    aria-hidden="true"
                    style={{
                      background: lightingProfile.haloBackground,
                      opacity: isLightingActive ? lightingProfile.haloOpacity : 0,
                    }}
                  />
                  {preferVnLayered && activeVnState && loadVnAssetBlob ? (
                    <div
                      className={`bh-scene-preview-wide-vn${isLightingActive ? ' has-adaptive-lighting' : ''}`}
                      data-adaptive-lighting={isLightingActive ? 'auto' : 'off'}
                      style={
                        isLightingActive
                          ? ({ '--bh-preview-lighting-filter': `url(#${lightingFilterId})` } as React.CSSProperties)
                          : undefined
                      }
                    >
                      <VnLayeredSprite
                        characterId={characterId}
                        characterName={characterDisplayName}
                        emotionLabel="Bình tĩnh"
                        vnState={activeVnState}
                        isSpeaking={false}
                        mouthLevel={0}
                        className="vn-live-preview-layered"
                        lightingProfile={isLightingActive ? lightingProfile : null}
                        adaptiveLightingActive={isLightingActive}
                        enableBakedLighting={true}
                        bakedBottomMask="preview"
                        loadVnAssetBlob={loadVnAssetBlob}
                        onLightingSourceReady={handleLightingSourceReady}
                      />
                    </div>
                  ) : spriteUrl ? (
                    <div
                      className={`bh-scene-preview-wide-sprite-wrap${isLightingActive ? ' has-adaptive-lighting' : ''}`}
                      data-adaptive-lighting={isLightingActive ? 'auto' : 'off'}
                      style={
                        isLightingActive
                          ? ({ '--bh-preview-lighting-filter': `url(#${lightingFilterId})` } as React.CSSProperties)
                          : undefined
                      }
                    >
                      <img
                        src={spriteUrl}
                        alt={characterDisplayName}
                        className="bh-scene-preview-wide-sprite"
                        draggable={false}
                        onLoad={(e) => handleLightingSourceReady(e.currentTarget, spriteUrl)}
                      />
                    </div>
                  ) : null}
                </>
              )}

              <div
                className={`bh-scene-preview-sub${dialogueStyle === 'live_stream' ? ' bh-scene-preview-sub--stream' : ''}`}
                data-dialogue-style={dialogueStyle}
                style={{ '--font-dialogue': previewFontCss } as React.CSSProperties}
              >
                {renderSampleSubtitle()}
              </div>
            </div>
          </div>
        </aside>

        <div className="bh-scenes-hero-right">
          <section className="bh-char-section" aria-label="Ánh sáng và hiển thị sân khấu">
            <h3 className="bh-section-heading">
              <span className="bh-section-heading-text">Ánh sáng &amp; hiển thị</span>
              <span className="bh-section-heading-line" aria-hidden="true" />
            </h3>

            <div className="bh-hairline-row">
              <div className="bh-hairline-copy">
                <span className="bh-hairline-title">Phát hình nền động</span>
                <span className="bh-hairline-sub">{activeSpecText}</span>
              </div>
              <label className="bh-switch-label">
                <input
                  type="checkbox"
                  role="switch"
                  aria-checked={liveSceneMotionEnabled}
                  aria-label="Phát hình nền động"
                  className="bh-switch-input"
                  checked={liveSceneMotionEnabled}
                  onChange={(e) => onToggleLiveSceneMotion(e.target.checked)}
                />
              </label>
            </div>

            <div className="bh-hairline-row">
              <span className="bh-hairline-title">Lớp phủ bảo vệ</span>
              <div className="bh-song-volume-inline">
                <input
                  type="range"
                  aria-label="Lớp phủ bảo vệ"
                  className="bh-mono-range"
                  min={0}
                  max={70}
                  step={5}
                  value={scrimPercent}
                  onChange={(e) => onChangeScrimOpacity(Number(e.target.value) / 100)}
                />
                <span className="bh-song-volume-pct">{scrimPercent}%</span>
              </div>
            </div>

            <div className="bh-scene-ctrl-block">
              <div className="bh-scene-ctrl-head">
                <span className="bh-hairline-title">Hoà ánh sáng nhân vật</span>
                <span className="bh-hairline-sub">{lightingMeta}</span>
              </div>
              <div className="bh-lighting-seg" role="group" aria-label="Hoà ánh sáng nhân vật">
                <button
                  type="button"
                  className={`bh-lighting-seg-btn ${adaptiveLightingEnabled ? 'is-active' : ''}`}
                  aria-pressed={adaptiveLightingEnabled}
                  onClick={() => onToggleAdaptiveLighting(true)}
                >
                  Tự động
                </button>
                <button
                  type="button"
                  className={`bh-lighting-seg-btn ${!adaptiveLightingEnabled ? 'is-active' : ''}`}
                  aria-pressed={!adaptiveLightingEnabled}
                  onClick={() => onToggleAdaptiveLighting(false)}
                >
                  Tắt
                </button>
              </div>
            </div>

            <div className="bh-scene-ctrl-block">
              <span className="bh-hairline-title">Kiểu lời thoại</span>
              <div
                className="bh-lighting-seg bh-lighting-seg--3col"
                role="group"
                aria-label="Kiểu lời thoại"
              >
                {STAGE_DIALOGUE_STYLE_OPTIONS.map((opt) => {
                  const isActive = dialogueStyle === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      className={`bh-lighting-seg-btn ${isActive ? 'is-active' : ''}`}
                      aria-pressed={isActive}
                      onClick={() => onChangeDialogueStyle(opt.id)}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="bh-scene-ctrl-block">
              <span className="bh-hairline-title">Kiểu chữ</span>
              <div
                className="bh-lighting-seg bh-lighting-seg--2x2"
                role="group"
                aria-label="Kiểu chữ"
              >
                {DIALOGUE_FONT_OPTIONS.map((opt) => {
                  const isActive = dialogueFont === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      className={`bh-lighting-seg-btn ${isActive ? 'is-active' : ''}`}
                      style={{ fontFamily: DIALOGUE_FONT_CSS_MAP[opt.id] }}
                      aria-pressed={isActive}
                      onClick={() => onChangeDialogueFont(opt.id)}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>
          </section>
        </div>
      </div>

      <section
        id="bh-scenes-section"
        className="bh-char-section"
        aria-label="Khung cảnh nền"
      >
        <h3 className="bh-section-heading">
          <span className="bh-section-heading-text">Thư viện khung cảnh</span>
          <span className="bh-section-heading-line" aria-hidden="true" />
          <span className="bh-section-heading-meta">
            {PRESET_SCENES.length + customScenes.length} khung cảnh
          </span>
        </h3>

        <div className="bh-scenes-gallery-grid">
          {PRESET_SCENES.map((sceneOpt) => {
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
                  onClick={() => onSelectCustomScene(entry.scene_id)}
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
                {!entry.is_builtin && (
                  <button
                    type="button"
                    className="bh-scene-delete-btn"
                    aria-label={`Xoá hình nền ${entry.title}`}
                    title={`Xoá ${entry.title}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      void handleDeleteClick(entry);
                    }}
                  >
                    ×
                  </button>
                )}
              </div>
            );
          })}

          <button
            type="button"
            className="bh-scene-card bh-scene-add-card"
            disabled={isUploadingScene}
            onClick={() => fileInputRef.current?.click()}
          >
            <span className="bh-scene-add-plus" aria-hidden="true">+</span>
            <span className="bh-scene-add-title">
              {isUploadingScene ? 'Đang thêm hình nền…' : 'Thêm hình nền'}
            </span>
            <span className="bh-scene-add-sub">Ảnh · Video MP4/WebM</span>
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept=".png,.jpg,.jpeg,.webp,.mp4,.webm,image/png,image/jpeg,image/webp,video/mp4,video/webm"
            hidden
            aria-label="Chọn tệp hình nền"
            onChange={(e) => {
              void handleFileChange(e);
            }}
          />
        </div>
      </section>
    </section>
  );
};
