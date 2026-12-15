import React, { useEffect, useMemo, useRef, useState } from 'react';
import { resolveCharacterShortKanji } from '../lib/characterDisplay';
import type {
  CharacterAssetSummary,
  CharacterSummary,
  CustomAssetImportResponse,
  CustomAssetSlot,
  DeleteCustomAssetResponse,
  EmotionKey,
  MoodPreset,
  MouthLevel,
  RelationshipProfilePublic,
  ResetDiscoveryHistoryResponse,
  RotateVariantsResponse,
  RotationSettingsResponse,
  ScenePresetId,
  UndoCustomAssetResponse,
  UpdateRotationSettingsRequest,
  VnRenderState,
} from '../lib/types';
import { FloatingToastBanner } from './FloatingToast';
import {
  IconArrowLeft,
  IconClock,
  IconLock,
  IconRefresh,
  IconTrash,
  IconUndo,
  IconUpload,
  IconWand,
} from './Icons';
import { VnLivePreviewCard } from './VnLivePreviewCard';
import { VnModPackSection } from './VnModPackSection';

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
    slot?: CustomAssetSlot,
  ) => Promise<CustomAssetImportResponse>;
  onAutoDiscoverAsset?: (
    emotion: EmotionKey,
    removeBackground: boolean,
    slot?: CustomAssetSlot,
  ) => Promise<CustomAssetImportResponse>;
  onRotateVariants?: () => Promise<RotateVariantsResponse | void>;
  onDeleteCustomAsset?: (
    assetId: string,
    options?: { autoRefill?: boolean; removeBackground?: boolean },
  ) => Promise<DeleteCustomAssetResponse | void>;
  undoCount?: number;
  onUndoLastAsset?: () => Promise<UndoCustomAssetResponse>;
  onResetDiscoveryHistory?: () => Promise<ResetDiscoveryHistoryResponse>;
  onUpdateRotationSettings?: (
    payload: UpdateRotationSettingsRequest,
  ) => Promise<RotationSettingsResponse>;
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
  onOpenSettings: () => void;
  onBackToStage: () => void;
}

interface WardrobeToastState {
  variant: 'info' | 'success';
  title: string;
  subtitle?: string;
  showUndo: boolean;
  durationMs?: number;
}

const REFILL_TIMEOUT_MS = 90_000;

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

function isCustomAsset(asset: CharacterAssetSummary | null): boolean {
  if (!asset) {
    return false;
  }
  return !asset.is_core || asset.tags.includes('custom') || asset.asset_id.startsWith('custom_');
}

function getVariantSlotSuffix(asset: CharacterAssetSummary): string | null {
  const match = /_v(\d+)$/.exec(asset.asset_id);
  if (match) {
    return `v${match[1]}`;
  }
  return null;
}

function isVariantAsset(asset: CharacterAssetSummary): boolean {
  return asset.tags.includes('variant') || /_v\d+$/.test(asset.asset_id);
}

interface WardrobeSlotCardData {
  slotKey: string;
  uploadSlot: CustomAssetSlot | null;
  badgeLabel: string;
  footerTitle: string;
  footerHint: string;
  asset: CharacterAssetSummary | null;
  hasCustomDefault: boolean;
  isDefaultSlot: boolean;
}

function buildWardrobeSlots(
  assets: CharacterAssetSummary[],
  emotion: EmotionKey,
): WardrobeSlotCardData[] {
  const readyForEmotion = assets
    .filter((a) => a.emotion === emotion && a.status === 'ready')
    .sort((a, b) => b.priority - a.priority);

  const nonVariantCustom =
    readyForEmotion.find((a) => isCustomAsset(a) && !isVariantAsset(a)) ?? null;
  const coreFallback =
    readyForEmotion.find((a) => !isCustomAsset(a) && !isVariantAsset(a)) ??
    readyForEmotion.find((a) => !isVariantAsset(a)) ??
    null;
  const defaultAsset = nonVariantCustom ?? coreFallback;

  const variantsBySlot = new Map<string, CharacterAssetSummary>();
  for (const asset of readyForEmotion) {
    if (!isVariantAsset(asset)) {
      continue;
    }
    const suffix = getVariantSlotSuffix(asset);
    if (suffix && !variantsBySlot.has(suffix)) {
      variantsBySlot.set(suffix, asset);
    }
  }

  const extraVariantSlots = Array.from(variantsBySlot.keys())
    .filter((s) => s !== 'v1' && s !== 'v2')
    .sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));

  const emotionLabel = EMOTION_LABELS_VI[emotion] ?? emotion;
  const slots: WardrobeSlotCardData[] = [
    {
      slotKey: 'default',
      uploadSlot: 'default',
      badgeLabel: 'Mặc định',
      footerTitle: `Ảnh chính · ${emotionLabel}`,
      footerHint: 'Giữ cố định',
      asset: defaultAsset,
      hasCustomDefault: nonVariantCustom !== null,
      isDefaultSlot: true,
    },
  ];

  const variantSlotNames = ['v1', 'v2', ...extraVariantSlots];
  for (const slotName of variantSlotNames) {
    const variantAsset = variantsBySlot.get(slotName) ?? null;
    const slotNum = slotName.slice(1);
    const isUserUploaded = Boolean(variantAsset?.tags.includes('user_uploaded'));
    const uploadSlot: CustomAssetSlot | null =
      slotName === 'v1' || slotName === 'v2' ? slotName : null;
    slots.push({
      slotKey: slotName,
      uploadSlot,
      badgeLabel: `Biến thể ${slotNum}`,
      footerTitle: `Biến thể ${slotName}`,
      footerHint: variantAsset
        ? isUserUploaded
          ? 'Ảnh bạn tự tải'
          : 'Tự tìm ảnh mới khi rảnh'
        : 'Chưa có ảnh',
      asset: variantAsset,
      hasCustomDefault: false,
      isDefaultSlot: false,
    });
  }

  return slots;
}

function countReadyImagesForEmotion(assets: CharacterAssetSummary[], emotion: EmotionKey): number {
  const ready = assets.filter((a) => a.emotion === emotion && a.status === 'ready');
  const hasDefault = ready.some((a) => !isVariantAsset(a));
  const variantIds = new Set(
    ready.filter((a) => isVariantAsset(a)).map((a) => getVariantSlotSuffix(a) ?? a.asset_id),
  );
  return (hasDefault ? 1 : 0) + variantIds.size;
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
  onRotateVariants,
  onDeleteCustomAsset,
  undoCount = 0,
  onUndoLastAsset,
  onResetDiscoveryHistory,
  onUpdateRotationSettings,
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
  const [selectedEmotion, setSelectedEmotion] = useState<EmotionKey>(activeEmotion);
  const [removeBackground, setRemoveBackground] = useState(true);
  const [busySlotKey, setBusySlotKey] = useState<string | null>(null);
  const [isRotatingVariants, setIsRotatingVariants] = useState(false);
  const [isUndoing, setIsUndoing] = useState(false);
  const [isResettingHistory, setIsResettingHistory] = useState(false);
  const [isSavingRotationPrefs, setIsSavingRotationPrefs] = useState(false);
  const [localUndoCount, setLocalUndoCount] = useState<number>(undoCount);
  const [switchingCharacterId, setSwitchingCharacterId] = useState<string | null>(null);
  const [wardrobeToast, setWardrobeToast] = useState<WardrobeToastState | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [showStaticFallbackWardrobe, setShowStaticFallbackWardrobe] = useState(false);
  const [refillingSlots, setRefillingSlots] = useState<
    Record<string, { badgeLabel: string; emotion: EmotionKey }>
  >({});
  const refillTimeoutsRef = useRef<Record<string, number>>({});
  const isUndoingRef = useRef(false);

  const autoRotateAll = character?.auto_rotate_all ?? true;
  const pausedEmotionsSet = useMemo(
    () =>
      new Set(
        (character?.paused_rotation_emotions ?? []).map((e) => e.trim().toLowerCase()),
      ),
    [character?.paused_rotation_emotions],
  );
  const isSelectedEmotionPaused = pausedEmotionsSet.has(selectedEmotion);
  const isSelectedEmotionLocked = !autoRotateAll || isSelectedEmotionPaused;
  const allEmotionsPaused =
    !autoRotateAll || EMOTION_SLOTS.every((emo) => pausedEmotionsSet.has(emo));
  const selectedEmotionLabel = EMOTION_LABELS_VI[selectedEmotion] ?? selectedEmotion;

  useEffect(() => {
    setLocalUndoCount(undoCount);
  }, [undoCount, currentCharacterId]);

  useEffect(() => {
    setShowStaticFallbackWardrobe(false);
  }, [currentCharacterId, character?.render_mode]);

  useEffect(() => {
    const timeouts = refillTimeoutsRef.current;
    return () => {
      Object.values(timeouts).forEach((timerId) => window.clearTimeout(timerId));
    };
  }, []);

  const clearRefillSlot = (fullKey: string) => {
    const existingTimer = refillTimeoutsRef.current[fullKey];
    if (existingTimer !== undefined) {
      window.clearTimeout(existingTimer);
      delete refillTimeoutsRef.current[fullKey];
    }
    setRefillingSlots((prev) => {
      if (!(fullKey in prev)) {
        return prev;
      }
      const next = { ...prev };
      delete next[fullKey];
      return next;
    });
  };

  useEffect(() => {
    const readyCustomIds = new Set(
      assets.filter((a) => a.status === 'ready' && !a.is_core).map((a) => a.asset_id),
    );
    const completedEntries: Array<{ fullKey: string; badgeLabel: string; emotion: EmotionKey }> = [];

    Object.entries(refillingSlots).forEach(([fullKey, info]) => {
      const [charId, emotion, slotKey] = fullKey.split(':');
      if (charId !== currentCharacterId) {
        return;
      }
      if (readyCustomIds.has(`custom_${emotion}_${slotKey}`)) {
        completedEntries.push({ fullKey, badgeLabel: info.badgeLabel, emotion: info.emotion });
      }
    });

    if (completedEntries.length === 0) {
      return;
    }

    completedEntries.forEach(({ fullKey }) => {
      const existingTimer = refillTimeoutsRef.current[fullKey];
      if (existingTimer !== undefined) {
        window.clearTimeout(existingTimer);
        delete refillTimeoutsRef.current[fullKey];
      }
    });

    setRefillingSlots((prev) => {
      const next = { ...prev };
      completedEntries.forEach(({ fullKey }) => {
        delete next[fullKey];
      });
      return next;
    });

    if (isUndoingRef.current) {
      return;
    }

    const latest = completedEntries[completedEntries.length - 1];
    const emotionName = EMOTION_LABELS_VI[latest.emotion] ?? latest.emotion;
    setWardrobeToast({
      variant: 'success',
      title: `Đã tự thay ảnh mới cho ${latest.badgeLabel} ("${emotionName}").`,
      showUndo: localUndoCount > 0,
      durationMs: 8000,
    });
  }, [assets, currentCharacterId, localUndoCount, refillingSlots]);
  const [thumbnails, setThumbnails] = useState<Record<string, string>>({});
  const fileInputRefs = useRef<Record<string, HTMLInputElement | null>>({});

  useEffect(() => {
    setSelectedEmotion(activeEmotion);
  }, [activeEmotion]);

  useEffect(() => {
    setWardrobeToast(null);
    setErrorMessage(null);
  }, [character?.character_id]);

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

  const wardrobeSlots = useMemo(
    () => buildWardrobeSlots(assets, selectedEmotion),
    [assets, selectedEmotion],
  );

  // Load portraits for all visible slots of selectedEmotion + companion avatars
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

      if (character) {
        for (const slot of wardrobeSlots) {
          if (slot.asset) {
            const key = `${character.character_id}:${slot.asset.asset_id}`;
            if (!seenKeys.has(key)) {
              seenKeys.add(key);
              requests.push({
                key,
                charId: character.character_id,
                assetId: slot.asset.asset_id,
              });
            }
          }
        }
      }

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
  }, [availableCharacters, character, onLoadThumbnail, wardrobeSlots]);

  const activeBondLevel = relationshipProfile?.bond_level ?? 1;
  const activeBondXp = Math.max(0, Math.min(100, Math.round(relationshipProfile?.bond_xp ?? 0)));

  const handleFileChange = async (
    slot: CustomAssetSlot,
    badgeLabel: string,
    event: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || !onImportCustomAsset) {
      return;
    }

    const emotionName = EMOTION_LABELS_VI[selectedEmotion] ?? selectedEmotion;
    clearRefillSlot(`${currentCharacterId}:${selectedEmotion}:${slot}`);
    setBusySlotKey(slot);
    setErrorMessage(null);
    setWardrobeToast({
      variant: 'info',
      title: `Đang cập nhật ảnh ${badgeLabel} cho biểu cảm "${emotionName}"…`,
      showUndo: false,
      durationMs: 0,
    });

    try {
      const result = await onImportCustomAsset(selectedEmotion, file, removeBackground, slot);
      if (typeof result.undo_count === 'number') {
        setLocalUndoCount(result.undo_count);
      }
      setWardrobeToast({
        variant: 'success',
        title: `Đã cập nhật ảnh ${badgeLabel} cho biểu cảm "${emotionName}".`,
        showUndo: true,
        durationMs: 8000,
      });
    } catch (err) {
      setWardrobeToast(null);
      setErrorMessage(err instanceof Error ? err.message : 'Không thể nạp ảnh anime.');
    } finally {
      setBusySlotKey(null);
    }
  };

  const handleAutoDiscover = async (slot: CustomAssetSlot, badgeLabel: string) => {
    if (!onAutoDiscoverAsset) {
      return;
    }
    const emotionName = EMOTION_LABELS_VI[selectedEmotion] ?? selectedEmotion;
    clearRefillSlot(`${currentCharacterId}:${selectedEmotion}:${slot}`);
    setBusySlotKey(slot);
    setErrorMessage(null);
    setWardrobeToast({
      variant: 'info',
      title: `Đang tìm ảnh AI mới cho ${badgeLabel} (${emotionName})…`,
      showUndo: false,
      durationMs: 0,
    });
    try {
      const result = await onAutoDiscoverAsset(selectedEmotion, removeBackground, slot);
      if (typeof result.undo_count === 'number') {
        setLocalUndoCount(result.undo_count);
      }
      setWardrobeToast({
        variant: 'success',
        title: `Đã cập nhật ảnh ${badgeLabel} cho biểu cảm "${emotionName}".`,
        showUndo: true,
        durationMs: 8000,
      });
    } catch (err) {
      setWardrobeToast(null);
      setErrorMessage(err instanceof Error ? err.message : 'Không thể tự tìm ảnh biểu cảm.');
    } finally {
      setBusySlotKey(null);
    }
  };

  const handleDeleteCustom = async (
    slotKey: string,
    assetId: string,
    badgeLabel: string,
    isDefaultSlot: boolean,
  ) => {
    if (!onDeleteCustomAsset) {
      return;
    }
    const emotionName = EMOTION_LABELS_VI[selectedEmotion] ?? selectedEmotion;
    setBusySlotKey(slotKey);
    setErrorMessage(null);
    try {
      const shouldRefill = !isDefaultSlot && autoRotateAll && !isSelectedEmotionPaused;
      const result = await onDeleteCustomAsset(
        assetId,
        shouldRefill ? { autoRefill: true, removeBackground } : { autoRefill: false },
      );
      if (result && typeof result.undo_count === 'number') {
        setLocalUndoCount(result.undo_count);
      }
      if (shouldRefill && result?.auto_refill_scheduled !== false) {
        const refillKey = `${currentCharacterId}:${selectedEmotion}:${slotKey}`;
        clearRefillSlot(refillKey);
        setRefillingSlots((prev) => ({
          ...prev,
          [refillKey]: { badgeLabel, emotion: selectedEmotion },
        }));
        refillTimeoutsRef.current[refillKey] = window.setTimeout(() => {
          clearRefillSlot(refillKey);
        }, REFILL_TIMEOUT_MS);
        setWardrobeToast({
          variant: 'info',
          title: 'Đã ẩn ảnh không ưng ý (180 ngày)',
          subtitle: `Đang tự tìm ảnh thay thế cho ${badgeLabel}…`,
          showUndo: true,
          durationMs: 8000,
        });
      } else if (!isDefaultSlot && !shouldRefill) {
        setWardrobeToast({
          variant: 'info',
          title: `Đã xóa ảnh ${badgeLabel} của biểu cảm "${emotionName}".`,
          subtitle: 'Không tự tìm ảnh thay thế do biểu cảm này đang tắt tự tìm ảnh mới.',
          showUndo: true,
          durationMs: 8000,
        });
      } else {
        setWardrobeToast({
          variant: 'success',
          title: isDefaultSlot
            ? `Đã khôi phục ảnh mặc định gốc cho biểu cảm "${emotionName}".`
            : `Đã xóa ảnh ${badgeLabel} của biểu cảm "${emotionName}".`,
          showUndo: true,
          durationMs: 8000,
        });
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Không thể xóa ảnh biểu cảm.');
    } finally {
      setBusySlotKey(null);
    }
  };

  const handleToggleGlobalRotation = async () => {
    if (!onUpdateRotationSettings || isSavingRotationPrefs) {
      return;
    }
    const nextEnabled = !autoRotateAll;
    setIsSavingRotationPrefs(true);
    setErrorMessage(null);
    try {
      await onUpdateRotationSettings({ auto_rotate_all: nextEnabled });
      if (!nextEnabled) {
        setWardrobeToast({
          variant: 'info',
          title: 'Đã tắt tự tìm ảnh mới cho tất cả biểu cảm — giữ nguyên các ảnh hiện có.',
          showUndo: false,
          durationMs: 4500,
        });
      } else {
        setWardrobeToast({
          variant: 'success',
          title: 'Đã bật tự tìm ảnh mới cho tủ ảnh biểu cảm.',
          showUndo: false,
          durationMs: 4500,
        });
      }
    } catch (err) {
      setWardrobeToast(null);
      setErrorMessage(
        err instanceof Error ? err.message : 'Không thể cập nhật cài đặt tự tìm ảnh mới.',
      );
    } finally {
      setIsSavingRotationPrefs(false);
    }
  };

  const handleToggleSelectedEmotionRotation = async () => {
    if (!onUpdateRotationSettings || isSavingRotationPrefs || !autoRotateAll) {
      return;
    }
    const nextPaused = new Set(pausedEmotionsSet);
    const willPause = !nextPaused.has(selectedEmotion);
    if (willPause) {
      nextPaused.add(selectedEmotion);
    } else {
      nextPaused.delete(selectedEmotion);
    }
    setIsSavingRotationPrefs(true);
    setErrorMessage(null);
    try {
      await onUpdateRotationSettings({ paused_emotions: Array.from(nextPaused).sort() });
      if (willPause) {
        setWardrobeToast({
          variant: 'info',
          title: `Đã giữ cố định biểu cảm "${selectedEmotionLabel}" — không tự tìm ảnh mới cho mục này.`,
          showUndo: false,
          durationMs: 4500,
        });
      } else {
        setWardrobeToast({
          variant: 'success',
          title: `Đã bật lại tự tìm ảnh mới cho biểu cảm "${selectedEmotionLabel}".`,
          showUndo: false,
          durationMs: 4500,
        });
      }
    } catch (err) {
      setWardrobeToast(null);
      setErrorMessage(
        err instanceof Error ? err.message : 'Không thể cập nhật cài đặt biểu cảm này.',
      );
    } finally {
      setIsSavingRotationPrefs(false);
    }
  };

  const handleRotateVariants = async () => {
    if (!onRotateVariants) {
      return;
    }
    setIsRotatingVariants(true);
    setErrorMessage(null);
    setWardrobeToast({
      variant: 'info',
      title: 'Đang làm mới biến thể biểu cảm…',
      showUndo: false,
      durationMs: 0,
    });
    try {
      const result = await onRotateVariants();
      if (result && !result.rotated) {
        setWardrobeToast({
          variant: 'success',
          title: 'Kho biến thể đã được cập nhật mới nhất.',
          showUndo: false,
          durationMs: 4500,
        });
      } else {
        setWardrobeToast({
          variant: 'success',
          title: 'Đã làm mới một ảnh biến thể mới trong tủ ảnh.',
          showUndo: false,
          durationMs: 8000,
        });
      }
    } catch (err) {
      setWardrobeToast(null);
      setErrorMessage(err instanceof Error ? err.message : 'Không thể làm mới biến thể.');
    } finally {
      setIsRotatingVariants(false);
    }
  };

  const handleUndoLast = async () => {
    if (!onUndoLastAsset || isUndoing) {
      return;
    }
    isUndoingRef.current = true;
    setIsUndoing(true);
    setErrorMessage(null);
    try {
      const res = await onUndoLastAsset();
      setLocalUndoCount(res.remaining_undo_count);
      const restoredEmotion = res.asset.emotion as EmotionKey;
      const suffixMatch = /_(v[12])$/.exec(res.asset.asset_id);
      const restoredSlot = suffixMatch ? suffixMatch[1] : 'default';
      clearRefillSlot(`${currentCharacterId}:${restoredEmotion}:${restoredSlot}`);
      setSelectedEmotion(restoredEmotion);
      setWardrobeToast({
        variant: 'success',
        title: `Đã khôi phục ảnh trước đó cho biểu cảm "${EMOTION_LABELS_VI[restoredEmotion] ?? restoredEmotion}".`,
        showUndo: res.remaining_undo_count > 0,
        durationMs: 8000,
      });
    } catch (err) {
      setWardrobeToast(null);
      setErrorMessage(err instanceof Error ? err.message : 'Không thể hoàn tác ảnh trước đó.');
    } finally {
      isUndoingRef.current = false;
      setIsUndoing(false);
    }
  };

  const handleResetDiscoveryHistory = async () => {
    if (!onResetDiscoveryHistory || isResettingHistory) {
      return;
    }
    setIsResettingHistory(true);
    setErrorMessage(null);
    try {
      const res = await onResetDiscoveryHistory();
      setWardrobeToast({
        variant: 'success',
        title:
          res.cleared_count > 0
            ? `Đã mở lại ${res.cleared_count} ảnh từng ẩn — lần tìm tiếp theo có thể hiện lại.`
            : 'Hiện chưa có ảnh nào bị ẩn trong lịch sử tìm kiếm.',
        showUndo: false,
        durationMs: 4500,
      });
    } catch (err) {
      setWardrobeToast(null);
      setErrorMessage(err instanceof Error ? err.message : 'Không thể mở lại ảnh đã ẩn.');
    } finally {
      setIsResettingHistory(false);
    }
  };

  const handleSwitchCharacter = async (targetCharacterId: string) => {
    if (!onSwitchCharacter || targetCharacterId === currentCharacterId) {
      return;
    }
    setSwitchingCharacterId(targetCharacterId);
    setErrorMessage(null);
    setWardrobeToast(null);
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
          <h2 className="characters-panel-title">Nhân vật &amp; Tủ ảnh biểu cảm</h2>
          <p className="characters-panel-sub">
            Chọn người đồng hành, thử nhanh tâm trạng và quản lý từng tấm ảnh theo biểu cảm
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
          title="Không thể cập nhật tủ ảnh"
          subtitle={errorMessage}
          onDismiss={() => setErrorMessage(null)}
        />
      )}

      {wardrobeToast && (
        <FloatingToastBanner
          toastId="characters-status-toast"
          variant={wardrobeToast.variant}
          title={wardrobeToast.title}
          subtitle={wardrobeToast.subtitle}
          durationMs={wardrobeToast.durationMs}
          action={
            wardrobeToast.showUndo && localUndoCount > 0 && onUndoLastAsset
              ? {
                  label: `Hoàn tác (${localUndoCount})`,
                  onClick: handleUndoLast,
                  disabled: isUndoing,
                  icon: 'undo',
                }
              : undefined
          }
          onDismiss={() => setWardrobeToast(null)}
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
                  setWardrobeToast({
                    variant: 'success',
                    title: notice.title,
                    subtitle: notice.subtitle,
                    showUndo: false,
                  });
                }
              }}
            />
          )}

          <div className="wardrobe-top-card wardrobe-controls-card">
            <div className="wardrobe-control-col">
              <div className="wardrobe-section-label">THỬ BIỂU CẢM &amp; CẢNH NỀN</div>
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
                        setSelectedEmotion(emotionKey);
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
                <div className="wardrobe-section-label">CẢNH NỀN SÂN KHẤU</div>
                <div className="wardrobe-chip-grid">
                  {SCENE_OPTIONS.map((sceneOpt) => {
                    const isActiveScene = activeScene === sceneOpt.id;
                    return (
                      <button
                        key={sceneOpt.id}
                        type="button"
                        className={`wardrobe-chip ${isActiveScene ? 'wardrobe-chip--active' : ''}`}
                        aria-pressed={isActiveScene}
                        onClick={() => onSelectScene(sceneOpt.id)}
                      >
                        {sceneOpt.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {character &&
          character.render_mode === 'vn_layered' &&
          !showStaticFallbackWardrobe ? (
            <div className="wardrobe-vn-collapsed-bar" aria-label="Tủ ảnh biểu cảm">
              <span className="wardrobe-vn-collapsed-text">
                Nhân vật đang dùng Visual Novel 3 lớp — tính năng tự tìm ảnh mạng &amp; xoay vòng cũ
                đã tự động tắt.
              </span>
              <button
                type="button"
                className="overlay-btn-secondary"
                onClick={() => setShowStaticFallbackWardrobe(true)}
              >
                Hiện tủ ảnh tĩnh dự phòng
              </button>
            </div>
          ) : character ? (
            <div className="wardrobe-main-card" aria-label="Tủ ảnh biểu cảm">
          <div className="wardrobe-main-head">
            <div className="wardrobe-main-title-group">
              <h3 className="settings-section-title">Tủ ảnh biểu cảm</h3>
              <span className="wardrobe-main-hint">
                Bấm vào ảnh để xem thử trên Sân khấu &amp; Sticker
              </span>
            </div>
            <div className="wardrobe-main-actions">
              {onUpdateRotationSettings && (
                <div className="wardrobe-tooltip-anchor">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={autoRotateAll}
                    aria-label="Tự tìm ảnh mới cho tất cả biểu cảm"
                    aria-describedby="wardrobe-global-rotate-tooltip"
                    disabled={isSavingRotationPrefs}
                    className="wardrobe-bg-switch"
                    onClick={() => {
                      void handleToggleGlobalRotation();
                    }}
                  >
                    <span className={`wardrobe-switch-track ${autoRotateAll ? 'is-on' : ''}`}>
                      <span className="wardrobe-switch-thumb" />
                    </span>
                    <span>Tự tìm ảnh mới</span>
                  </button>
                  <div
                    id="wardrobe-global-rotate-tooltip"
                    role="tooltip"
                    className="wardrobe-tooltip-popover"
                  >
                    Tự động tìm ảnh mới thay cho các biến thể cũ sau 24 giờ cho tất cả biểu cảm.
                    Khi tắt, Miku vẫn xoay đều 3 ảnh sẵn có lúc trò chuyện.
                  </div>
                </div>
              )}
              <button
                type="button"
                role="switch"
                aria-checked={removeBackground}
                aria-label="Tự tách nền khi tải ảnh"
                className="wardrobe-bg-switch"
                onClick={() => setRemoveBackground((prev) => !prev)}
              >
                <span className={`wardrobe-switch-track ${removeBackground ? 'is-on' : ''}`}>
                  <span className="wardrobe-switch-thumb" />
                </span>
                <span>Tự tách nền</span>
              </button>
              {onUndoLastAsset && localUndoCount > 0 && (
                <button
                  type="button"
                  className="overlay-btn-secondary"
                  disabled={isUndoing || busySlotKey !== null || isRotatingVariants}
                  onClick={() => {
                    void handleUndoLast();
                  }}
                >
                  <IconUndo size={14} />
                  <span>{isUndoing ? 'Đang hoàn tác…' : `Hoàn tác (${localUndoCount})`}</span>
                </button>
              )}
              {onResetDiscoveryHistory && (
                <div className="wardrobe-tooltip-anchor">
                  <button
                    type="button"
                    className="overlay-btn-secondary"
                    aria-describedby="wardrobe-unhide-tooltip"
                    disabled={isResettingHistory || busySlotKey !== null}
                    onClick={() => {
                      void handleResetDiscoveryHistory();
                    }}
                  >
                    <IconClock size={14} />
                    <span>{isResettingHistory ? 'Đang mở lại…' : 'Mở lại ảnh đã ẩn'}</span>
                  </button>
                  <div
                    id="wardrobe-unhide-tooltip"
                    role="tooltip"
                    className="wardrobe-tooltip-popover"
                  >
                    Cho phép hiện lại những ảnh bạn từng bỏ qua hoặc xóa khi đổi ảnh mới.
                  </div>
                </div>
              )}
              {onRotateVariants && (
                <button
                  type="button"
                  className="overlay-btn-secondary"
                  disabled={isRotatingVariants || busySlotKey !== null || allEmotionsPaused}
                  title={
                    allEmotionsPaused ? 'Đang tắt tự tìm ảnh mới cho tất cả biểu cảm' : undefined
                  }
                  onClick={() => {
                    void handleRotateVariants();
                  }}
                >
                  <IconRefresh size={14} />
                  <span>{isRotatingVariants ? 'Đang làm mới…' : 'Làm mới biến thể'}</span>
                </button>
              )}
            </div>
          </div>

          <div className="wardrobe-emotion-bar">
            <div
              className="wardrobe-emotion-tabs"
              role="tablist"
              aria-label="Biểu cảm trong tủ ảnh"
            >
              {dynamicEmotionList.map((emotionKey) => {
                const isSelectedTab = selectedEmotion === emotionKey;
                const count = countReadyImagesForEmotion(assets, emotionKey);
                const isTabLocked = !autoRotateAll || pausedEmotionsSet.has(emotionKey);
                return (
                  <button
                    key={emotionKey}
                    type="button"
                    role="tab"
                    aria-selected={isSelectedTab}
                    className={`wardrobe-emotion-tab ${isSelectedTab ? 'wardrobe-emotion-tab--active' : ''}`}
                    onClick={() => setSelectedEmotion(emotionKey)}
                  >
                    <span>{EMOTION_LABELS_VI[emotionKey] ?? emotionKey}</span>
                    <span className="wardrobe-emotion-count">{count}</span>
                    {isTabLocked && <IconLock size={11} className="wardrobe-tab-lock-icon" />}
                  </button>
                );
              })}
            </div>

            {onUpdateRotationSettings && (
              <button
                type="button"
                role="switch"
                aria-checked={autoRotateAll ? !isSelectedEmotionPaused : false}
                disabled={isSavingRotationPrefs || !autoRotateAll}
                className={`wardrobe-emotion-lock-pill ${!autoRotateAll ? 'is-disabled' : ''}`}
                onClick={() => {
                  void handleToggleSelectedEmotionRotation();
                }}
              >
                <span
                  className={`wardrobe-switch-track ${
                    autoRotateAll && !isSelectedEmotionPaused ? 'is-on' : ''
                  }`}
                >
                  <span className="wardrobe-switch-thumb" />
                </span>
                {(!autoRotateAll || isSelectedEmotionPaused) && (
                  <IconLock size={12} className="wardrobe-tab-lock-icon" />
                )}
                <span>
                  {autoRotateAll
                    ? `Tự tìm ảnh "${selectedEmotionLabel}"`
                    : 'Đang tắt tìm ảnh mới'}
                </span>
              </button>
            )}
          </div>

          <div
            className="wardrobe-portrait-grid"
            role="tabpanel"
            aria-label={`Ảnh biểu cảm ${EMOTION_LABELS_VI[selectedEmotion] ?? selectedEmotion}`}
          >
            {wardrobeSlots.map((slot) => {
              const slotAsset = slot.asset;
              const thumbUrl = slotAsset
                ? thumbnails[`${character.character_id}:${slotAsset.asset_id}`]
                : undefined;
              const isCurrent = Boolean(slotAsset && activeAssetId === slotAsset.asset_id);
              const isBusy = busySlotKey === slot.slotKey;
              const isRefilling =
                !slotAsset &&
                Boolean(refillingSlots[`${currentCharacterId}:${selectedEmotion}:${slot.slotKey}`]);
              const inputRefKey = `${selectedEmotion}:${slot.slotKey}`;

              return (
                <article
                  key={slot.slotKey}
                  className={`wardrobe-slot-card ${isCurrent ? 'wardrobe-slot-card--current' : ''}`}
                  aria-label={`${slot.badgeLabel} · ${EMOTION_LABELS_VI[selectedEmotion] ?? selectedEmotion}`}
                >
                  <button
                    type="button"
                    className="wardrobe-portrait-frame"
                    disabled={!slotAsset}
                    aria-label={
                      slotAsset
                        ? `Xem thử ${slot.badgeLabel} trên Sân khấu`
                        : `${slot.badgeLabel} chưa có ảnh`
                    }
                    onClick={() => {
                      if (slotAsset) {
                        onPreviewAsset(slotAsset);
                      }
                    }}
                  >
                    <span
                      className={`wardrobe-corner-pill ${
                        slot.isDefaultSlot
                          ? 'wardrobe-corner-pill--sakura'
                          : 'wardrobe-corner-pill--muted'
                      }`}
                    >
                      {slot.badgeLabel}
                    </span>

                    {isCurrent && (
                      <span className="wardrobe-corner-pill wardrobe-corner-pill--live">
                        <span className="status-dot" aria-hidden="true" />
                        <span>Đang hiện</span>
                      </span>
                    )}

                    {thumbUrl ? (
                      <img
                        src={thumbUrl}
                        alt={`${character.display_name} ${slot.badgeLabel}`}
                        className="wardrobe-portrait-img"
                      />
                    ) : (
                      <div className="wardrobe-portrait-empty">
                        <span>
                          {slotAsset
                            ? 'Đang tải ảnh…'
                            : isRefilling
                              ? 'Đang tự tìm ảnh thay thế…'
                              : 'Chưa có ảnh biến thể'}
                        </span>
                      </div>
                    )}
                  </button>

                  <div className="wardrobe-slot-meta">
                    <span className="wardrobe-slot-title">{slot.footerTitle}</span>
                    {isRefilling ? (
                      <span className="wardrobe-slot-hint">Đang tự tìm ảnh mới…</span>
                    ) : !slot.isDefaultSlot &&
                      slotAsset &&
                      !slotAsset.tags.includes('user_uploaded') &&
                      isSelectedEmotionLocked ? (
                      <span className="wardrobe-slot-hint wardrobe-slot-hint--locked">
                        <IconLock size={11} />
                        <span>Giữ nguyên ảnh này</span>
                      </span>
                    ) : (
                      <span className="wardrobe-slot-hint">{slot.footerHint}</span>
                    )}
                  </div>

                  <div className="wardrobe-slot-actions">
                    {slot.uploadSlot && onImportCustomAsset && (
                      <>
                        <input
                          ref={(el) => {
                            fileInputRefs.current[inputRefKey] = el;
                          }}
                          type="file"
                          accept="image/png,image/jpeg,image/webp"
                          className="sr-only-file-input"
                          aria-label={`Tải ảnh ${slot.badgeLabel} từ máy`}
                          onChange={(e) => {
                            if (slot.uploadSlot) {
                              void handleFileChange(slot.uploadSlot, slot.badgeLabel, e);
                            }
                          }}
                        />
                        <button
                          type="button"
                          className="wardrobe-action-btn"
                          disabled={busySlotKey !== null}
                          onClick={() => fileInputRefs.current[inputRefKey]?.click()}
                        >
                          <IconUpload size={13} />
                          <span>Từ máy</span>
                        </button>
                      </>
                    )}

                    {slot.uploadSlot && onAutoDiscoverAsset && (
                      <button
                        type="button"
                        className="wardrobe-action-btn wardrobe-action-btn--ai"
                        disabled={busySlotKey !== null}
                        onClick={() => {
                          if (slot.uploadSlot) {
                            void handleAutoDiscover(slot.uploadSlot, slot.badgeLabel);
                          }
                        }}
                      >
                        <IconWand size={13} />
                        <span>{isBusy ? 'Đang xử lý…' : 'Đổi ảnh AI'}</span>
                      </button>
                    )}

                    {onDeleteCustomAsset &&
                      (slot.isDefaultSlot ? (
                        <button
                          type="button"
                          className="wardrobe-icon-btn"
                          aria-label="Khôi phục ảnh mặc định"
                          title="Khôi phục ảnh mặc định"
                          disabled={!slot.hasCustomDefault || busySlotKey !== null || !slotAsset}
                          onClick={() => {
                            if (slotAsset) {
                              void handleDeleteCustom(
                                slot.slotKey,
                                slotAsset.asset_id,
                                slot.badgeLabel,
                                true,
                              );
                            }
                          }}
                        >
                          <IconUndo size={14} />
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="wardrobe-icon-btn wardrobe-icon-btn--danger"
                          aria-label={`Xóa biến thể ${slot.slotKey}`}
                          title={`Xóa ${slot.badgeLabel}`}
                          disabled={!slotAsset || busySlotKey !== null}
                          onClick={() => {
                            if (slotAsset) {
                              void handleDeleteCustom(
                                slot.slotKey,
                                slotAsset.asset_id,
                                slot.badgeLabel,
                                false,
                              );
                            }
                          }}
                        >
                          <IconTrash size={14} />
                        </button>
                      ))}
                  </div>
                </article>
              );
            })}
          </div>
            </div>
          ) : (
            <div className="journal-empty">
              Đang tải dữ liệu gói nhân vật từ Backend sidecar…
            </div>
          )}
        </div>

        <div className="characters-studio-right">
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
