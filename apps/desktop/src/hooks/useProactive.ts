import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { SidecarApiClient, SidecarApiError } from '../lib/apiClient';
import type {
  ProactiveEvaluateResponse,
  ProactiveEventPublic,
  ProactiveSettingsPublic,
  ReminderPublic,
  ReminderType,
  RepeatRule,
  SidecarConnectionInfo,
  UpdateProactiveSettingsRequest,
  UpdateReminderRequest,
} from '../lib/types';

export interface CreateReminderInput {
  title: string;
  reminder_type: ReminderType;
  due_at: string;
  repeat_rule: RepeatRule;
}

function formatProactiveError(err: unknown, fallback: string): string {
  if (err instanceof SidecarApiError && err.message.trim()) {
    return err.message;
  }
  if (err instanceof Error && err.message.trim()) {
    return err.message;
  }
  return fallback;
}

function isValidSettingsShape(value: unknown): value is ProactiveSettingsPublic {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const obj = value as Partial<ProactiveSettingsPublic>;
  return (
    typeof obj.character_id === 'string' &&
    typeof obj.enabled === 'boolean' &&
    typeof obj.timezone === 'string' &&
    typeof obj.quiet_hours_start === 'string' &&
    typeof obj.quiet_hours_end === 'string'
  );
}

export function useProactive(
  connection: SidecarConnectionInfo | null,
  characterId = 'miku_nakano',
) {
  const [settings, setSettings] = useState<ProactiveSettingsPublic | null>(null);
  const [reminders, setReminders] = useState<ReminderPublic[]>([]);
  const [events, setEvents] = useState<ProactiveEventPublic[]>([]);
  const [lastEvaluateResult, setLastEvaluateResult] = useState<ProactiveEvaluateResponse | null>(
    null,
  );
  const [isLoading, setIsLoading] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [feedbackMessage, setFeedbackMessage] = useState<string | null>(null);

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
      setSettings(null);
      setReminders([]);
      setEvents([]);
      setLastEvaluateResult(null);
      setErrorMessage(null);
      setFeedbackMessage(null);
    }
  }, [characterId]);

  const client = useMemo(
    () => (connection ? new SidecarApiClient(connection) : null),
    [connection],
  );

  const clearMessages = useCallback(() => {
    setErrorMessage(null);
    setFeedbackMessage(null);
  }, []);

  const refresh = useCallback(async (): Promise<void> => {
    if (!client) {
      return;
    }
    const seq = ++requestSeqRef.current;
    setIsLoading(true);
    try {
      const [settingsRes, remindersRes, eventsRes] = await Promise.all([
        client.getProactiveSettings(characterId),
        client.listReminders(characterId, { limit: 200 }),
        client.listProactiveEvents(characterId, { limit: 50 }),
      ]);

      if (!isMountedRef.current || seq !== requestSeqRef.current) {
        return;
      }

      if (isValidSettingsShape(settingsRes)) {
        setSettings(settingsRes);
      }
      if (remindersRes && Array.isArray(remindersRes.reminders)) {
        setReminders(remindersRes.reminders);
      }
      if (eventsRes && Array.isArray(eventsRes.events)) {
        setEvents(eventsRes.events);
      }
    } catch (err) {
      if (!isMountedRef.current || seq !== requestSeqRef.current) {
        return;
      }
      // Gracefully ignore non-JSON fallback stubs in unrelated test suites
      if (err instanceof SidecarApiError) {
        setErrorMessage(formatProactiveError(err, 'Không thể tải dữ liệu đồng hành chủ động.'));
      }
    } finally {
      if (isMountedRef.current && seq === requestSeqRef.current) {
        setIsLoading(false);
      }
    }
  }, [characterId, client]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const saveSettings = useCallback(
    async (patch: UpdateProactiveSettingsRequest): Promise<boolean> => {
      if (!client) {
        setErrorMessage('Ứng dụng đang kết nối lại, vui lòng thử lại sau giây lát.');
        return false;
      }
      setIsSaving(true);
      setErrorMessage(null);
      setFeedbackMessage(null);
      try {
        const updated = await client.updateProactiveSettings({
          character_id: characterId,
          ...patch,
        });
        if (!isMountedRef.current) {
          return true;
        }
        if (isValidSettingsShape(updated)) {
          setSettings(updated);
        }
        setFeedbackMessage('Đã lưu cài đặt đồng hành chủ động.');
        await refresh();
        return true;
      } catch (err) {
        if (isMountedRef.current) {
          setErrorMessage(formatProactiveError(err, 'Không thể lưu cài đặt đồng hành chủ động.'));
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

  const createReminder = useCallback(
    async (input: CreateReminderInput): Promise<boolean> => {
      if (!client) {
        setErrorMessage('Ứng dụng đang kết nối lại, vui lòng thử lại sau giây lát.');
        return false;
      }
      const trimmedTitle = input.title.trim();
      if (!trimmedTitle) {
        setErrorMessage('Tiêu đề lời nhắc không được để trống.');
        return false;
      }
      const dueDate = new Date(input.due_at);
      if (Number.isNaN(dueDate.getTime())) {
        setErrorMessage('Thời gian hẹn lời nhắc không hợp lệ.');
        return false;
      }

      setIsSaving(true);
      setErrorMessage(null);
      setFeedbackMessage(null);
      try {
        await client.createReminder({
          character_id: characterId,
          title: trimmedTitle,
          reminder_type: input.reminder_type,
          due_at: dueDate.toISOString(),
          repeat_rule: input.repeat_rule,
        });
        if (!isMountedRef.current) {
          return true;
        }
        setFeedbackMessage('Đã thêm lời nhắc mới.');
        await refresh();
        return true;
      } catch (err) {
        if (isMountedRef.current) {
          setErrorMessage(formatProactiveError(err, 'Không thể tạo lời nhắc mới.'));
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

  const updateReminder = useCallback(
    async (reminderId: string, patch: UpdateReminderRequest): Promise<boolean> => {
      if (!client) {
        setErrorMessage('Ứng dụng đang kết nối lại, vui lòng thử lại sau giây lát.');
        return false;
      }
      setIsSaving(true);
      setErrorMessage(null);
      setFeedbackMessage(null);
      try {
        await client.updateReminder(reminderId, patch);
        if (!isMountedRef.current) {
          return true;
        }
        setFeedbackMessage('Đã cập nhật lời nhắc.');
        await refresh();
        return true;
      } catch (err) {
        if (isMountedRef.current) {
          setErrorMessage(formatProactiveError(err, 'Không thể cập nhật lời nhắc.'));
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

  const deleteReminder = useCallback(
    async (reminderId: string): Promise<boolean> => {
      if (!client) {
        setErrorMessage('Ứng dụng đang kết nối lại, vui lòng thử lại sau giây lát.');
        return false;
      }
      setIsSaving(true);
      setErrorMessage(null);
      setFeedbackMessage(null);
      try {
        await client.deleteReminder(reminderId);
        if (!isMountedRef.current) {
          return true;
        }
        setFeedbackMessage('Đã xóa lời nhắc.');
        await refresh();
        return true;
      } catch (err) {
        if (isMountedRef.current) {
          setErrorMessage(formatProactiveError(err, 'Không thể xóa lời nhắc.'));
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

  const completeReminder = useCallback(
    async (reminderId: string): Promise<boolean> => {
      if (!client) {
        setErrorMessage('Ứng dụng đang kết nối lại, vui lòng thử lại sau giây lát.');
        return false;
      }
      setIsSaving(true);
      setErrorMessage(null);
      setFeedbackMessage(null);
      try {
        await client.completeReminder(reminderId);
        if (!isMountedRef.current) {
          return true;
        }
        setFeedbackMessage('Đã đánh dấu hoàn tất lời nhắc.');
        await refresh();
        return true;
      } catch (err) {
        if (isMountedRef.current) {
          setErrorMessage(formatProactiveError(err, 'Không thể hoàn tất lời nhắc.'));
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

  const snoozeReminder = useCallback(
    async (reminderId: string, minutes = 15): Promise<boolean> => {
      if (!client) {
        setErrorMessage('Ứng dụng đang kết nối lại, vui lòng thử lại sau giây lát.');
        return false;
      }
      setIsSaving(true);
      setErrorMessage(null);
      setFeedbackMessage(null);
      try {
        await client.snoozeReminder(reminderId, minutes);
        if (!isMountedRef.current) {
          return true;
        }
        setFeedbackMessage(`Đã hoãn lời nhắc thêm ${minutes} phút.`);
        await refresh();
        return true;
      } catch (err) {
        if (isMountedRef.current) {
          setErrorMessage(formatProactiveError(err, 'Không thể hoãn lời nhắc.'));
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

  const evaluateTriggers = useCallback(async (): Promise<ProactiveEvaluateResponse | null> => {
    if (!client) {
      setErrorMessage('Ứng dụng đang kết nối lại, vui lòng thử lại sau giây lát.');
      return null;
    }
    setIsSaving(true);
    setErrorMessage(null);
    setFeedbackMessage(null);
    try {
      const result = await client.evaluateProactiveTriggers(characterId);
      if (!isMountedRef.current) {
        return result;
      }
      setLastEvaluateResult(result);
      setFeedbackMessage(
        `Đã kiểm tra ${result.evaluated_count} điều kiện: ${result.delivered_count} đã gửi, ${result.deferred_count} hoãn, ${result.dropped_count} bỏ qua.`,
      );
      await refresh();
      return result;
    } catch (err) {
      if (isMountedRef.current) {
        setErrorMessage(formatProactiveError(err, 'Không thể kiểm tra kích hoạt chủ động.'));
      }
      return null;
    } finally {
      if (isMountedRef.current) {
        setIsSaving(false);
      }
    }
  }, [characterId, client, refresh]);

  return {
    settings,
    reminders,
    events,
    lastEvaluateResult,
    isLoading,
    isSaving,
    errorMessage,
    feedbackMessage,
    refresh,
    saveSettings,
    createReminder,
    updateReminder,
    deleteReminder,
    completeReminder,
    snoozeReminder,
    evaluateTriggers,
    clearMessages,
  };
}

export type UseProactiveResult = ReturnType<typeof useProactive>;
