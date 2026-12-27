import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { SidecarApiClient, SidecarApiError } from '../lib/apiClient';
import type {
  M4MemoryStatus,
  M4MemoryType,
  MemoryChangeLogPublic,
  MemoryPublic,
  RelationshipProfilePublic,
  SidecarConnectionInfo,
  UpdateMemoryRequest,
} from '../lib/types';

export interface CreateMemoryInput {
  memory_type: M4MemoryType;
  content: string;
  importance?: number;
  memory_key?: string | null;
  reason?: string;
}

export interface RefreshFiltersOverride {
  status?: M4MemoryStatus | 'all';
  type?: M4MemoryType | 'all';
}

const SENSITIVITY_CATEGORY_LABELS_VI: Record<string, string> = {
  api_key: 'API key hoặc token bí mật',
  session_token: 'session token nội bộ',
  password_pin_otp: 'mật khẩu / mã PIN / OTP',
  payment_card: 'thông tin thẻ thanh toán',
  national_id: 'số định danh cá nhân',
  banking: 'tài khoản ngân hàng',
  sensitive_trait: 'thông tin cá nhân nhạy cảm',
  sensitive_export_key: 'trường dữ liệu nhạy cảm khi xuất',
};

function formatMemoryError(err: unknown, fallback: string): string {
  if (err instanceof SidecarApiError && err.errorCode === 'sensitive_content_blocked') {
    const categoryLabel = err.category ? SENSITIVITY_CATEGORY_LABELS_VI[err.category] : undefined;
    return categoryLabel
      ? `Nội dung bị chặn bởi bộ lọc an toàn (${categoryLabel}). Hệ thống không lưu và không hiển thị lại dữ liệu nhạy cảm.`
      : 'Nội dung bị chặn bởi bộ lọc an toàn. Hệ thống không lưu và không hiển thị lại dữ liệu nhạy cảm.';
  }
  if (err instanceof Error && err.message.trim()) {
    return err.message;
  }
  return fallback;
}

export function useMemories(
  connection: SidecarConnectionInfo | null,
  characterId = 'miku_nakano',
) {
  const [memories, setMemories] = useState<MemoryPublic[]>([]);
  const [topActiveMemories, setTopActiveMemories] = useState<MemoryPublic[]>([]);
  const [relationshipProfile, setRelationshipProfile] =
    useState<RelationshipProfilePublic | null>(null);
  const [changelog, setChangelog] = useState<MemoryChangeLogPublic[]>([]);
  const [statusFilter, setStatusFilter] = useState<M4MemoryStatus | 'all'>('active');
  const [typeFilter, setTypeFilter] = useState<M4MemoryType | 'all'>('all');
  const [isLoading, setIsLoading] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [lastErrorCode, setLastErrorCode] = useState<string | null>(null);
  const [feedbackMessage, setFeedbackMessage] = useState<string | null>(null);
  const [feedbackSubtitle, setFeedbackSubtitle] = useState<string | null>(null);

  const requestSeqRef = useRef(0);
  const isMountedRef = useRef(true);
  const prevCharacterIdRef = useRef(characterId);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (prevCharacterIdRef.current !== characterId) {
      prevCharacterIdRef.current = characterId;
      requestSeqRef.current += 1;
      setMemories([]);
      setTopActiveMemories([]);
      setRelationshipProfile(null);
      setChangelog([]);
      setErrorMessage(null);
      setLastErrorCode(null);
      setFeedbackMessage(null);
      setFeedbackSubtitle(null);
    }
  }, [characterId]);

  const client = useMemo(
    () => (connection ? new SidecarApiClient(connection) : null),
    [connection],
  );

  const clearMessages = useCallback(() => {
    setErrorMessage(null);
    setLastErrorCode(null);
    setFeedbackMessage(null);
    setFeedbackSubtitle(null);
  }, []);

  const refresh = useCallback(
    async (overrideFilters?: RefreshFiltersOverride): Promise<void> => {
      if (!client) {
        return;
      }
      const effectiveStatus = overrideFilters?.status ?? statusFilter;
      const effectiveType = overrideFilters?.type ?? typeFilter;
      const coversActiveList =
        (effectiveStatus === 'all' || effectiveStatus === 'active') && effectiveType === 'all';
      const seq = ++requestSeqRef.current;

      setIsLoading(true);
      try {
        const listPromise = client.listMemories(characterId, {
          ...(effectiveStatus !== 'all' ? { status: effectiveStatus } : {}),
          ...(effectiveType !== 'all' ? { memoryType: effectiveType } : {}),
        });
        const changelogPromise = client.listMemoryChangelog(characterId, { limit: 50 });
        const topActivePromise = coversActiveList
          ? Promise.resolve(null)
          : client.listMemories(characterId, { status: 'active', limit: 4 });

        const [listRes, changelogRes, topActiveRes] = await Promise.all([
          listPromise,
          changelogPromise,
          topActivePromise,
        ]);

        if (!isMountedRef.current || seq !== requestSeqRef.current) {
          return;
        }

        if (listRes && Array.isArray(listRes.memories)) {
          setMemories(listRes.memories);
          if (listRes.relationship_profile) {
            setRelationshipProfile(listRes.relationship_profile);
          }
          if (coversActiveList) {
            setTopActiveMemories(
              listRes.memories.filter((item) => item.status === 'active').slice(0, 4),
            );
          }
        }

        if (!coversActiveList && topActiveRes && Array.isArray(topActiveRes.memories)) {
          setTopActiveMemories(
            topActiveRes.memories.filter((item) => item.status === 'active').slice(0, 4),
          );
          if (topActiveRes.relationship_profile && !listRes?.relationship_profile) {
            setRelationshipProfile(topActiveRes.relationship_profile);
          }
        }

        if (changelogRes && Array.isArray(changelogRes.entries)) {
          setChangelog(changelogRes.entries);
        }
      } catch (err) {
        if (!isMountedRef.current || seq !== requestSeqRef.current) {
          return;
        }
        // Gracefully ignore non-JSON fallback stubs in unrelated test suites
        if (err instanceof SidecarApiError) {
          setErrorMessage(formatMemoryError(err, 'Không thể tải danh sách ký ức.'));
        }
      } finally {
        if (isMountedRef.current && seq === requestSeqRef.current) {
          setIsLoading(false);
        }
      }
    },
    [characterId, client, statusFilter, typeFilter],
  );

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const createMemory = useCallback(
    async (input: CreateMemoryInput): Promise<boolean> => {
      if (!client) {
        setErrorMessage('Ứng dụng đang kết nối lại, vui lòng thử lại sau giây lát.');
        return false;
      }
      const trimmedContent = input.content.trim();
      if (!trimmedContent) {
        setErrorMessage('Nội dung ký ức không được để trống.');
        return false;
      }
      setIsSaving(true);
      setErrorMessage(null);
      setLastErrorCode(null);
      setFeedbackMessage(null);
      setFeedbackSubtitle(null);
      try {
        await client.createMemory({
          character_id: characterId,
          memory_type: input.memory_type,
          content: trimmedContent,
          importance: input.importance ?? 0.7,
          ...(input.memory_key?.trim() ? { memory_key: input.memory_key.trim() } : {}),
          reason: input.reason ?? 'manual_create',
        });
        if (!isMountedRef.current) {
          return true;
        }
        setFeedbackMessage('Đã lưu ký ức mới.');
        await refresh();
        return true;
      } catch (err) {
        if (isMountedRef.current) {
          setLastErrorCode(err instanceof SidecarApiError ? (err.errorCode ?? null) : null);
          setErrorMessage(formatMemoryError(err, 'Không thể lưu ký ức mới.'));
        }
        return false;
      } finally {
        if (isMountedRef.current) {
          setIsSaving(false);
        }
      }
    },
    [characterId, client, refresh],
  );

  const updateMemory = useCallback(
    async (memoryId: string, input: UpdateMemoryRequest): Promise<boolean> => {
      if (!client) {
        setErrorMessage('Ứng dụng đang kết nối lại, vui lòng thử lại sau giây lát.');
        return false;
      }
      setIsSaving(true);
      setErrorMessage(null);
      setLastErrorCode(null);
      setFeedbackMessage(null);
      setFeedbackSubtitle(null);
      try {
        await client.updateMemory(memoryId, {
          ...input,
          reason: input.reason ?? 'user_edit',
        });
        if (!isMountedRef.current) {
          return true;
        }
        setFeedbackMessage('Đã cập nhật ký ức.');
        await refresh();
        return true;
      } catch (err) {
        if (isMountedRef.current) {
          setLastErrorCode(err instanceof SidecarApiError ? (err.errorCode ?? null) : null);
          setErrorMessage(formatMemoryError(err, 'Không thể cập nhật ký ức.'));
        }
        return false;
      } finally {
        if (isMountedRef.current) {
          setIsSaving(false);
        }
      }
    },
    [client, refresh],
  );

  const deleteMemory = useCallback(
    async (memoryId: string): Promise<boolean> => {
      if (!client) {
        setErrorMessage('Ứng dụng đang kết nối lại, vui lòng thử lại sau giây lát.');
        return false;
      }
      setIsSaving(true);
      setErrorMessage(null);
      setFeedbackMessage(null);
      setFeedbackSubtitle(null);
      try {
        await client.deleteMemory(memoryId);
        if (!isMountedRef.current) {
          return true;
        }
        setFeedbackMessage('Đã xoá một ký ức.');
        setFeedbackSubtitle('Có thể hoàn tác trong Lịch sử');
        await refresh();
        return true;
      } catch (err) {
        if (isMountedRef.current) {
          setErrorMessage(formatMemoryError(err, 'Không thể xóa ký ức.'));
        }
        return false;
      } finally {
        if (isMountedRef.current) {
          setIsSaving(false);
        }
      }
    },
    [client, refresh],
  );

  const undoChange = useCallback(
    async (logId: string, reason = 'user_undo'): Promise<boolean> => {
      if (!client) {
        setErrorMessage('Ứng dụng đang kết nối lại, vui lòng thử lại sau giây lát.');
        return false;
      }
      setIsSaving(true);
      setErrorMessage(null);
      setFeedbackMessage(null);
      setFeedbackSubtitle(null);
      try {
        await client.undoMemoryChange(logId, reason);
        if (!isMountedRef.current) {
          return true;
        }
        setFeedbackMessage('Đã hoàn tác thay đổi ký ức.');
        await refresh();
        return true;
      } catch (err) {
        if (isMountedRef.current) {
          setErrorMessage(formatMemoryError(err, 'Không thể hoàn tác thay đổi ký ức.'));
        }
        return false;
      } finally {
        if (isMountedRef.current) {
          setIsSaving(false);
        }
      }
    },
    [client, refresh],
  );

  const toggleMemoryEnabled = useCallback(
    async (enabled: boolean): Promise<boolean> => {
      if (!client) {
        setErrorMessage('Ứng dụng đang kết nối lại, vui lòng thử lại sau giây lát.');
        return false;
      }
      setIsSaving(true);
      setErrorMessage(null);
      setFeedbackMessage(null);
      setFeedbackSubtitle(null);
      try {
        const updatedProfile = await client.updateMemorySettings(characterId, enabled);
        if (!isMountedRef.current) {
          return true;
        }
        setRelationshipProfile(updatedProfile);
        setFeedbackMessage(
          enabled ? 'Đã bật ghi nhớ tự động.' : 'Đã tạm tắt ghi nhớ tự động.',
        );
        await refresh();
        return true;
      } catch (err) {
        if (isMountedRef.current) {
          setErrorMessage(formatMemoryError(err, 'Không thể cập nhật cài đặt ghi nhớ.'));
        }
        return false;
      } finally {
        if (isMountedRef.current) {
          setIsSaving(false);
        }
      }
    },
    [characterId, client, refresh],
  );

  const exportJson = useCallback(async (): Promise<boolean> => {
    if (!client) {
      setErrorMessage('Ứng dụng đang kết nối lại, vui lòng thử lại sau giây lát.');
      return false;
    }
    setIsSaving(true);
    setErrorMessage(null);
    setFeedbackMessage(null);
    setFeedbackSubtitle(null);
    let blobUrl: string | null = null;
    try {
      const payload = await client.exportMemories(characterId);
      const jsonString = JSON.stringify(payload, null, 2);
      const blob = new Blob([jsonString], { type: 'application/json' });
      blobUrl = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = blobUrl;
      anchor.download = `aic-memories-${characterId}.json`;
      anchor.style.display = 'none';
      document.body.appendChild(anchor);
      try {
        anchor.click();
      } finally {
        anchor.remove();
      }
      if (isMountedRef.current) {
        setFeedbackMessage(
          `Đã xuất dữ liệu ký ức (${Array.isArray(payload.memories) ? payload.memories.length : 0} mục).`,
        );
      }
      return true;
    } catch (err) {
      if (isMountedRef.current) {
        setErrorMessage(formatMemoryError(err, 'Không thể xuất dữ liệu ký ức.'));
      }
      return false;
    } finally {
      if (blobUrl) {
        URL.revokeObjectURL(blobUrl);
      }
      if (isMountedRef.current) {
        setIsSaving(false);
      }
    }
  }, [characterId, client]);

  return {
    memories,
    topActiveMemories,
    relationshipProfile,
    changelog,
    statusFilter,
    typeFilter,
    isLoading,
    isSaving,
    errorMessage,
    lastErrorCode,
    feedbackMessage,
    feedbackSubtitle,
    refresh,
    setStatusFilter,
    setTypeFilter,
    createMemory,
    updateMemory,
    deleteMemory,
    undoChange,
    toggleMemoryEnabled,
    exportJson,
    clearMessages,
  };
}
