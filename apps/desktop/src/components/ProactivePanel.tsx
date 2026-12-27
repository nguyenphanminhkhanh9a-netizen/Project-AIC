import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { CreateReminderInput } from '../hooks/useProactive';
import type {
  ProactiveDecisionKind,
  ProactiveEvaluateResponse,
  ProactiveEventPublic,
  ProactiveSettingsPublic,
  ProactiveTriggerKind,
  ReminderPublic,
  ReminderStatus,
  ReminderType,
  RepeatRule,
  UpdateProactiveSettingsRequest,
  UpdateReminderRequest,
} from '../lib/types';
import { FloatingToastBanner } from './FloatingToast';
import { IconChevronRight } from './Icons';

export interface ProactivePanelProps {
  characterShortName?: string;
  settings: ProactiveSettingsPublic | null;
  reminders: ReminderPublic[];
  events: ProactiveEventPublic[];
  lastEvaluateResult: ProactiveEvaluateResponse | null;
  isLoading: boolean;
  isSaving: boolean;
  errorMessage: string | null;
  feedbackMessage: string | null;
  onSaveSettings: (patch: UpdateProactiveSettingsRequest) => Promise<boolean>;
  onCreateReminder: (input: CreateReminderInput) => Promise<boolean>;
  onUpdateReminder?: (reminderId: string, patch: UpdateReminderRequest) => Promise<boolean>;
  onCompleteReminder: (reminderId: string) => Promise<boolean>;
  onSnoozeReminder: (reminderId: string, minutes?: number) => Promise<boolean>;
  onDeleteReminder: (reminderId: string) => Promise<boolean>;
  onEvaluateTriggers: () => Promise<ProactiveEvaluateResponse | null>;
  scrollToRemindersNonce?: number;
}

const REPEAT_RULE_LABELS: Record<RepeatRule, string> = {
  none: 'Một lần',
  daily: 'Hằng ngày',
};

const REMINDER_STATUS_LABELS: Record<ReminderStatus, string> = {
  pending: 'Đang chờ',
  snoozed: 'Đang hoãn',
  completed: 'Đã xong',
  dismissed: 'Đã bỏ qua',
};

const TRIGGER_TYPE_LABELS: Record<ProactiveTriggerKind, string> = {
  inactivity: 'Lâu không tương tác',
  reminder: 'Lời nhắc theo lịch',
  bedtime: 'Nhắc đi ngủ',
};

const DECISION_LABELS: Record<ProactiveDecisionKind, { label: string; tone: string }> = {
  delivered: { label: 'Đã nhắc', tone: 'proactive-decision--delivered' },
  deferred: { label: 'Đã hoãn', tone: 'proactive-decision--deferred' },
  dropped: { label: 'Đã bỏ qua', tone: 'proactive-decision--dropped' },
};

const REASON_CODE_LABELS_VI: Record<string, string> = {
  allowed: 'Đã gửi',
  quiet_hours: 'Đang trong giờ yên tĩnh',
  daily_cap_reached: 'Đạt giới hạn ngày',
  snoozed: 'Đang hoãn',
  cooldown_active: 'Đang trong thời gian nghỉ',
  global_disabled: 'Chưa bật đồng hành chủ động',
  trigger_type_disabled: 'Loại nhắc đang tắt',
  duplicate_suppressed: 'Đã bỏ qua do trùng lặp',
};

const COMMON_TIMEZONES = [
  'Asia/Ho_Chi_Minh',
  'Asia/Tokyo',
  'Asia/Bangkok',
  'UTC',
  'America/New_York',
  'Europe/London',
];

function translateProactiveReason(reasonCode: string): string {
  return REASON_CODE_LABELS_VI[reasonCode] ?? reasonCode;
}

function formatDateTimeVi(iso: string | null | undefined): string {
  if (!iso) {
    return '—';
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  return date.toLocaleString('vi-VN', {
    hour: '2-digit',
    minute: '2-digit',
    day: '2-digit',
    month: '2-digit',
  });
}

function formatTimePartsVi(iso: string | null | undefined): { hhmm: string; date: string } {
  if (!iso) {
    return { hhmm: '—', date: '' };
  }
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) {
    return { hhmm: '—', date: '' };
  }
  const pad = (n: number) => String(n).padStart(2, '0');
  return {
    hhmm: `${pad(dt.getHours())}:${pad(dt.getMinutes())}`,
    date: `${pad(dt.getDate())}/${pad(dt.getMonth() + 1)}`,
  };
}

function formatShortTimeVi(iso: string | null | undefined): string {
  if (!iso) {
    return '';
  }
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) {
    return '';
  }
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
}

function formatDdMmYyyy(iso: string | null | undefined): string {
  if (!iso) {
    return '';
  }
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) {
    return '';
  }
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(dt.getDate())}/${pad(dt.getMonth() + 1)}/${dt.getFullYear()}`;
}

function normalizeHhmmInput(raw: string): string | null {
  const cleaned = raw.trim();
  if (!cleaned) {
    return null;
  }
  let hStr = '';
  let mStr = '';
  if (/^\d{3,4}$/.test(cleaned)) {
    hStr = cleaned.slice(0, cleaned.length - 2);
    mStr = cleaned.slice(-2);
  } else {
    const match = /^(\d{1,2}):(\d{1,2})$/.exec(cleaned);
    if (!match) {
      return null;
    }
    hStr = match[1];
    mStr = match[2];
  }
  const h = Number.parseInt(hStr, 10);
  const m = Number.parseInt(mStr, 10);
  if (!Number.isInteger(h) || !Number.isInteger(m) || h < 0 || h > 23 || m < 0 || m > 59) {
    return null;
  }
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(h)}:${pad(m)}`;
}

function parseDdMmYyyy(raw: string): { year: number; month: number; day: number } | null {
  const match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(raw.trim());
  if (!match) {
    return null;
  }
  const day = Number.parseInt(match[1], 10);
  const month = Number.parseInt(match[2], 10);
  const year = Number.parseInt(match[3], 10);
  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }
  const probe = new Date(year, month - 1, day);
  if (
    probe.getFullYear() !== year ||
    probe.getMonth() !== month - 1 ||
    probe.getDate() !== day
  ) {
    return null;
  }
  return { year, month, day };
}

function defaultDueAtLocalInput(): string {
  const target = new Date(Date.now() + 30 * 60 * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${target.getFullYear()}-${pad(target.getMonth() + 1)}-${pad(target.getDate())}T${pad(
    target.getHours(),
  )}:${pad(target.getMinutes())}`;
}

export const ProactivePanel: React.FC<ProactivePanelProps> = ({
  characterShortName = 'Miku',
  settings,
  reminders,
  events,
  lastEvaluateResult,
  isLoading,
  isSaving,
  errorMessage,
  feedbackMessage,
  onSaveSettings,
  onCreateReminder,
  onUpdateReminder,
  onCompleteReminder,
  onSnoozeReminder,
  onDeleteReminder,
  onEvaluateTriggers,
  scrollToRemindersNonce = 0,
}) => {
  const [enabled, setEnabled] = useState<boolean>(settings?.enabled ?? false);
  const [inactivityEnabled, setInactivityEnabled] = useState<boolean>(
    settings?.inactivity_enabled ?? true,
  );
  const [remindersEnabled, setRemindersEnabled] = useState<boolean>(
    settings?.reminders_enabled ?? true,
  );
  const [bedtimeEnabled, setBedtimeEnabled] = useState<boolean>(
    settings?.bedtime_enabled ?? true,
  );
  const [inactivityMinutesDraft, setInactivityMinutesDraft] = useState<string>(
    String(settings?.inactivity_minutes ?? 120),
  );
  const [quietHoursEnabled, setQuietHoursEnabled] = useState<boolean>(
    settings?.quiet_hours_enabled ?? true,
  );
  const [quietHoursStart, setQuietHoursStart] = useState<string>(
    settings?.quiet_hours_start ?? '23:00',
  );
  const [quietHoursEnd, setQuietHoursEnd] = useState<string>(
    settings?.quiet_hours_end ?? '07:00',
  );
  const [timezone, setTimezone] = useState<string>(
    settings?.timezone ?? 'Asia/Ho_Chi_Minh',
  );
  const [bedtimeTime, setBedtimeTime] = useState<string>(
    settings?.bedtime_time ?? '23:30',
  );
  const [cooldownMinutesDraft, setCooldownMinutesDraft] = useState<string>(
    String(settings?.cooldown_minutes ?? 60),
  );
  const [maxMessagesPerDayDraft, setMaxMessagesPerDayDraft] = useState<string>(
    String(settings?.max_messages_per_day ?? 3),
  );
  const [reminderFilter, setReminderFilter] = useState<'all' | 'active' | 'done'>('all');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editRepeatRule, setEditRepeatRule] = useState<RepeatRule>('none');
  const [editTimeDraft, setEditTimeDraft] = useState('');
  const [editDateDraft, setEditDateDraft] = useState('');
  const [editValidationError, setEditValidationError] = useState<string | null>(null);
  const remindersSectionRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!scrollToRemindersNonce || scrollToRemindersNonce <= 0) {
      return;
    }
    const rafId = window.requestAnimationFrame(() => {
      const el = remindersSectionRef.current;
      if (el && typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    });
    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, [scrollToRemindersNonce]);

  useEffect(() => {
    if (editingId && !reminders.some((r) => r.id === editingId)) {
      setEditingId(null);
      setEditValidationError(null);
    }
  }, [editingId, reminders]);

  const [newTitle, setNewTitle] = useState('');
  const [newType, setNewType] = useState<ReminderType>('scheduled');
  const [newDueAt, setNewDueAt] = useState<string>(defaultDueAtLocalInput);
  const [newRepeatRule, setNewRepeatRule] = useState<RepeatRule>('none');
  const [dismissedError, setDismissedError] = useState<string | null>(null);
  const [dismissedFeedback, setDismissedFeedback] = useState<string | null>(null);
  const focusedFieldRef = useRef<string | null>(null);

  useEffect(() => {
    setDismissedError(null);
  }, [errorMessage]);

  useEffect(() => {
    setDismissedFeedback(null);
  }, [feedbackMessage]);

  useEffect(() => {
    if (!settings) {
      setEnabled(false);
      setInactivityEnabled(true);
      setRemindersEnabled(true);
      setBedtimeEnabled(true);
      setQuietHoursEnabled(true);
      if (focusedFieldRef.current !== 'inactivityMinutes') setInactivityMinutesDraft('120');
      if (focusedFieldRef.current !== 'quietHoursStart') setQuietHoursStart('23:00');
      if (focusedFieldRef.current !== 'quietHoursEnd') setQuietHoursEnd('07:00');
      if (focusedFieldRef.current !== 'timezone') setTimezone('Asia/Ho_Chi_Minh');
      if (focusedFieldRef.current !== 'bedtimeTime') setBedtimeTime('23:30');
      if (focusedFieldRef.current !== 'cooldownMinutes') setCooldownMinutesDraft('60');
      if (focusedFieldRef.current !== 'maxMessagesPerDay') setMaxMessagesPerDayDraft('3');
      return;
    }
    setEnabled(settings.enabled);
    setInactivityEnabled(settings.inactivity_enabled);
    setRemindersEnabled(settings.reminders_enabled);
    setBedtimeEnabled(settings.bedtime_enabled);
    setQuietHoursEnabled(settings.quiet_hours_enabled ?? true);
    if (focusedFieldRef.current !== 'inactivityMinutes') {
      setInactivityMinutesDraft(String(settings.inactivity_minutes));
    }
    if (focusedFieldRef.current !== 'quietHoursStart') {
      setQuietHoursStart(settings.quiet_hours_start);
    }
    if (focusedFieldRef.current !== 'quietHoursEnd') {
      setQuietHoursEnd(settings.quiet_hours_end);
    }
    if (focusedFieldRef.current !== 'timezone') {
      setTimezone(settings.timezone);
    }
    if (focusedFieldRef.current !== 'bedtimeTime') {
      setBedtimeTime(settings.bedtime_time);
    }
    if (focusedFieldRef.current !== 'cooldownMinutes') {
      setCooldownMinutesDraft(String(settings.cooldown_minutes));
    }
    if (focusedFieldRef.current !== 'maxMessagesPerDay') {
      setMaxMessagesPerDayDraft(String(settings.max_messages_per_day));
    }
  }, [settings]);

  const parseDraftInt = (raw: string, fallback: number, min: number): number => {
    const digits = raw.replace(/[^\d]/g, '');
    if (!digits) {
      return fallback;
    }
    const parsed = Number.parseInt(digits, 10);
    if (!Number.isFinite(parsed)) {
      return fallback;
    }
    return Math.max(min, parsed);
  };

  const commitSettings = (overrides: Partial<UpdateProactiveSettingsRequest> = {}) => {
    const patch: UpdateProactiveSettingsRequest = {
      enabled,
      inactivity_enabled: inactivityEnabled,
      reminders_enabled: remindersEnabled,
      bedtime_enabled: bedtimeEnabled,
      quiet_hours_enabled: quietHoursEnabled,
      inactivity_minutes: parseDraftInt(
        inactivityMinutesDraft,
        settings?.inactivity_minutes ?? 120,
        1,
      ),
      quiet_hours_start:
        normalizeHhmmInput(quietHoursStart) ?? settings?.quiet_hours_start ?? '23:00',
      quiet_hours_end:
        normalizeHhmmInput(quietHoursEnd) ?? settings?.quiet_hours_end ?? '07:00',
      timezone: timezone.trim(),
      bedtime_time: normalizeHhmmInput(bedtimeTime) ?? settings?.bedtime_time ?? '23:30',
      cooldown_minutes: parseDraftInt(cooldownMinutesDraft, settings?.cooldown_minutes ?? 60, 0),
      max_messages_per_day: parseDraftInt(
        maxMessagesPerDayDraft,
        settings?.max_messages_per_day ?? 3,
        0,
      ),
      ...overrides,
    };
    void onSaveSettings(patch);
  };

  const startEditingReminder = (item: ReminderPublic) => {
    setEditingId(item.id);
    setEditTitle(item.title);
    setEditRepeatRule(item.repeat_rule);
    setEditTimeDraft(formatShortTimeVi(item.due_at));
    setEditDateDraft(formatDdMmYyyy(item.due_at));
    setEditValidationError(null);
  };

  const cancelEditingReminder = () => {
    setEditingId(null);
    setEditValidationError(null);
  };

  const saveEditingReminder = async (item: ReminderPublic) => {
    if (!onUpdateReminder) {
      return;
    }
    const cleanTitle = editTitle.trim();
    if (!cleanTitle) {
      setEditValidationError('Tiêu đề lời nhắc không được để trống.');
      return;
    }
    const normalizedTime = normalizeHhmmInput(editTimeDraft);
    const parsedDate = parseDdMmYyyy(editDateDraft);
    if (!normalizedTime || !parsedDate) {
      setEditValidationError('Vui lòng nhập giờ dạng HH:MM và ngày dạng dd/MM/yyyy.');
      return;
    }
    const [hStr, mStr] = normalizedTime.split(':');
    const nextDueDate = new Date(
      parsedDate.year,
      parsedDate.month - 1,
      parsedDate.day,
      Number.parseInt(hStr, 10),
      Number.parseInt(mStr, 10),
      0,
      0,
    );
    const shouldReactivate = item.status !== 'pending' && nextDueDate.getTime() > Date.now();
    setEditValidationError(null);
    const ok = await onUpdateReminder(item.id, {
      title: cleanTitle,
      repeat_rule: editRepeatRule,
      due_at: nextDueDate.toISOString(),
      ...(shouldReactivate ? { status: 'pending' } : {}),
    });
    if (ok) {
      setEditingId(null);
      setEditValidationError(null);
    }
  };

  const sortedReminders = useMemo(() => {
    return [...reminders].sort((a, b) => {
      const ca = Date.parse(a.created_at) || 0;
      const cb = Date.parse(b.created_at) || 0;
      if (cb !== ca) {
        return cb - ca;
      }
      const ua = Date.parse(a.updated_at) || 0;
      const ub = Date.parse(b.updated_at) || 0;
      return ub - ua;
    });
  }, [reminders]);

  const activeCount = useMemo(
    () => sortedReminders.filter((r) => r.status === 'pending' || r.status === 'snoozed').length,
    [sortedReminders],
  );
  const doneCount = useMemo(
    () => sortedReminders.filter((r) => r.status === 'completed' || r.status === 'dismissed').length,
    [sortedReminders],
  );
  const visibleReminders = useMemo(() => {
    if (reminderFilter === 'active') {
      return sortedReminders.filter((r) => r.status === 'pending' || r.status === 'snoozed');
    }
    if (reminderFilter === 'done') {
      return sortedReminders.filter((r) => r.status === 'completed' || r.status === 'dismissed');
    }
    return sortedReminders;
  }, [reminderFilter, sortedReminders]);

  const handleFieldKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      e.currentTarget.blur();
    }
  };

  const handleSaveSettingsSubmit = (e: React.FormEvent) => {
    e.preventDefault();
  };

  const handleCreateReminderSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const ok = await onCreateReminder({
      title: newTitle,
      reminder_type: newType,
      due_at: newDueAt,
      repeat_rule: newRepeatRule,
    });
    if (ok) {
      setNewTitle('');
      setNewType('scheduled');
      setNewRepeatRule('none');
      setNewDueAt(defaultDueAtLocalInput());
    }
  };

  return (
    <div
      className="settings-section proactive-section"
      aria-label="Nhắc nhở nhẹ nhàng"
    >
      {errorMessage && dismissedError !== errorMessage && (
        <FloatingToastBanner
          toastId="proactive-error-toast"
          variant="error"
          title={errorMessage}
          onDismiss={() => setDismissedError(errorMessage)}
        />
      )}

      {feedbackMessage && dismissedFeedback !== feedbackMessage && (
        <FloatingToastBanner
          toastId="proactive-feedback-toast"
          variant="success"
          title={feedbackMessage}
          onDismiss={() => setDismissedFeedback(feedbackMessage)}
        />
      )}

      <form className="proactive-settings-form" onSubmit={handleSaveSettingsSubmit}>
        <div className="bh-setting-row">
          <div className="bh-setting-row-copy">
            <span className="bh-setting-row-title">{characterShortName} chủ động hỏi thăm</span>
            <span className="bh-setting-row-sub">
              Nhẹ nhàng quan tâm khi bạn thức khuya hoặc lâu không trò chuyện
            </span>
          </div>
          <div className="bh-setting-row-control">
            <input
              type="checkbox"
              role="switch"
              aria-checked={enabled}
              aria-label="Bật đồng hành chủ động"
              className="bh-switch-input"
              checked={enabled}
              disabled={isSaving}
              onChange={(e) => {
                const next = e.target.checked;
                setEnabled(next);
                commitSettings({ enabled: next });
              }}
            />
          </div>
        </div>

        <div className="bh-setting-row">
          <div className="bh-setting-row-copy">
            <span className="bh-setting-row-title">Giờ yên tĩnh</span>
            <span className="bh-setting-row-sub">
              Chỉ áp dụng cho hỏi thăm tự động; lời nhắc hẹn giờ luôn hoạt động
            </span>
          </div>
          <div className="bh-setting-row-control">
            <input
              type="text"
              inputMode="numeric"
              placeholder="HH:MM"
              maxLength={5}
              aria-label="Giờ yên tĩnh bắt đầu"
              className="bh-inline-input bh-inline-input--time"
              value={quietHoursStart}
              disabled={!quietHoursEnabled}
              onFocus={() => {
                focusedFieldRef.current = 'quietHoursStart';
              }}
              onKeyDown={handleFieldKeyDown}
              onChange={(e) => setQuietHoursStart(e.target.value)}
              onBlur={() => {
                focusedFieldRef.current = null;
                const fallback = settings?.quiet_hours_start ?? '23:00';
                const normalized = normalizeHhmmInput(quietHoursStart);
                if (!normalized) {
                  setQuietHoursStart(fallback);
                  return;
                }
                setQuietHoursStart(normalized);
                if (settings && normalized === settings.quiet_hours_start) {
                  return;
                }
                commitSettings({ quiet_hours_start: normalized });
              }}
            />
            <span className="bh-inline-sep">—</span>
            <input
              type="text"
              inputMode="numeric"
              placeholder="HH:MM"
              maxLength={5}
              aria-label="Giờ yên tĩnh kết thúc"
              className="bh-inline-input bh-inline-input--time"
              value={quietHoursEnd}
              disabled={!quietHoursEnabled}
              onFocus={() => {
                focusedFieldRef.current = 'quietHoursEnd';
              }}
              onKeyDown={handleFieldKeyDown}
              onChange={(e) => setQuietHoursEnd(e.target.value)}
              onBlur={() => {
                focusedFieldRef.current = null;
                const fallback = settings?.quiet_hours_end ?? '07:00';
                const normalized = normalizeHhmmInput(quietHoursEnd);
                if (!normalized) {
                  setQuietHoursEnd(fallback);
                  return;
                }
                setQuietHoursEnd(normalized);
                if (settings && normalized === settings.quiet_hours_end) {
                  return;
                }
                commitSettings({ quiet_hours_end: normalized });
              }}
            />
            <input
              type="checkbox"
              role="switch"
              aria-checked={quietHoursEnabled}
              aria-label="Bật giờ yên tĩnh"
              className="bh-switch-input"
              checked={quietHoursEnabled}
              disabled={isSaving}
              onChange={(e) => {
                const next = e.target.checked;
                setQuietHoursEnabled(next);
                commitSettings({ quiet_hours_enabled: next });
              }}
            />
          </div>
        </div>

        <div className="bh-setting-row">
          <div className="bh-setting-row-copy">
            <span className="bh-setting-row-title">Nhắc đi ngủ</span>
            <span className="bh-setting-row-sub">Nhắn nhẹ một câu nếu bạn còn thức</span>
          </div>
          <div className="bh-setting-row-control">
            {bedtimeEnabled && (
              <input
                type="text"
                inputMode="numeric"
                placeholder="HH:MM"
                maxLength={5}
                aria-label="Giờ đi ngủ"
                className="bh-inline-input bh-inline-input--time"
                value={bedtimeTime}
                onFocus={() => {
                  focusedFieldRef.current = 'bedtimeTime';
                }}
                onKeyDown={handleFieldKeyDown}
                onChange={(e) => setBedtimeTime(e.target.value)}
                onBlur={() => {
                  focusedFieldRef.current = null;
                  const fallback = settings?.bedtime_time ?? '23:30';
                  const normalized = normalizeHhmmInput(bedtimeTime);
                  if (!normalized) {
                    setBedtimeTime(fallback);
                    return;
                  }
                  setBedtimeTime(normalized);
                  if (settings && normalized === settings.bedtime_time) {
                    return;
                  }
                  commitSettings({ bedtime_time: normalized });
                }}
              />
            )}
            <input
              type="checkbox"
              role="switch"
              aria-checked={bedtimeEnabled}
              aria-label="Nhắc đi ngủ"
              className="bh-switch-input"
              checked={bedtimeEnabled}
              disabled={isSaving}
              onChange={(e) => {
                const next = e.target.checked;
                setBedtimeEnabled(next);
                commitSettings({ bedtime_enabled: next });
              }}
            />
          </div>
        </div>

        <div className="bh-setting-row">
          <div className="bh-setting-row-copy">
            <span className="bh-setting-row-title">Hỏi thăm khi vắng mặt</span>
            <span className="bh-setting-row-sub">Nhắn hỏi thăm nếu lâu chưa trò chuyện</span>
          </div>
          <div className="bh-setting-row-control">
            <span className="bh-inline-unit">sau</span>
            <input
              type="text"
              inputMode="numeric"
              aria-label="Thời gian không tương tác"
              className="bh-inline-input bh-inline-input--sm"
              value={inactivityMinutesDraft}
              onFocus={() => {
                focusedFieldRef.current = 'inactivityMinutes';
              }}
              onKeyDown={handleFieldKeyDown}
              onChange={(e) => {
                setInactivityMinutesDraft(e.target.value.slice(0, 6));
              }}
              onBlur={() => {
                focusedFieldRef.current = null;
                const fallback = settings?.inactivity_minutes ?? 120;
                const digits = inactivityMinutesDraft.replace(/[^\d]/g, '');
                if (!digits) {
                  setInactivityMinutesDraft(String(fallback));
                  return;
                }
                const next = Math.max(1, Number.parseInt(digits, 10));
                setInactivityMinutesDraft(String(next));
                if (settings && next === settings.inactivity_minutes) {
                  return;
                }
                commitSettings({ inactivity_minutes: next });
              }}
            />
            <span className="bh-inline-unit">phút</span>
            <input
              type="checkbox"
              role="switch"
              aria-checked={inactivityEnabled}
              aria-label="Nhắc khi lâu không tương tác"
              className="bh-switch-input"
              checked={inactivityEnabled}
              disabled={isSaving}
              onChange={(e) => {
                const next = e.target.checked;
                setInactivityEnabled(next);
                commitSettings({ inactivity_enabled: next });
              }}
            />
          </div>
        </div>

        <div className="bh-setting-row">
          <div className="bh-setting-row-copy">
            <span className="bh-setting-row-title">Giới hạn mỗi ngày</span>
            <span className="bh-setting-row-sub">Giữ tần suất thật êm, không làm phiền</span>
          </div>
          <div className="bh-setting-row-control">
            <span className="bh-inline-unit">tối đa</span>
            <input
              type="text"
              inputMode="numeric"
              aria-label="Giới hạn tin nhắn mỗi ngày"
              className="bh-inline-input bh-inline-input--sm"
              value={maxMessagesPerDayDraft}
              onFocus={() => {
                focusedFieldRef.current = 'maxMessagesPerDay';
              }}
              onKeyDown={handleFieldKeyDown}
              onChange={(e) => {
                setMaxMessagesPerDayDraft(e.target.value.slice(0, 6));
              }}
              onBlur={() => {
                focusedFieldRef.current = null;
                const fallback = settings?.max_messages_per_day ?? 3;
                const digits = maxMessagesPerDayDraft.replace(/[^\d]/g, '');
                if (!digits) {
                  setMaxMessagesPerDayDraft(String(fallback));
                  return;
                }
                const next = Math.max(0, Number.parseInt(digits, 10));
                setMaxMessagesPerDayDraft(String(next));
                if (settings && next === settings.max_messages_per_day) {
                  return;
                }
                commitSettings({ max_messages_per_day: next });
              }}
            />
            <span className="bh-inline-unit">lần/ngày · cách nhau</span>
            <input
              type="text"
              inputMode="numeric"
              aria-label="Thời gian nghỉ giữa 2 lần nhắc"
              className="bh-inline-input bh-inline-input--sm"
              value={cooldownMinutesDraft}
              onFocus={() => {
                focusedFieldRef.current = 'cooldownMinutes';
              }}
              onKeyDown={handleFieldKeyDown}
              onChange={(e) => {
                setCooldownMinutesDraft(e.target.value.slice(0, 6));
              }}
              onBlur={() => {
                focusedFieldRef.current = null;
                const fallback = settings?.cooldown_minutes ?? 60;
                const digits = cooldownMinutesDraft.replace(/[^\d]/g, '');
                if (!digits) {
                  setCooldownMinutesDraft(String(fallback));
                  return;
                }
                const next = Math.max(0, Number.parseInt(digits, 10));
                setCooldownMinutesDraft(String(next));
                if (settings && next === settings.cooldown_minutes) {
                  return;
                }
                commitSettings({ cooldown_minutes: next });
              }}
            />
            <span className="bh-inline-unit">phút</span>
          </div>
        </div>

        {isLoading && (
          <div className="settings-actions-row">
            <span className="bh-inline-unit">Đang đồng bộ…</span>
          </div>
        )}
      </form>

      <div className="proactive-subsection" ref={remindersSectionRef}>
        <h3 className="bh-section-heading bh-section-heading--spaced">
          <span className="bh-section-heading-text">Lời nhắc của bạn</span>
          <span className="bh-section-heading-line" aria-hidden="true" />
        </h3>

        <form
          className="proactive-reminder-form"
          onSubmit={(e) => {
            void handleCreateReminderSubmit(e);
          }}
        >
          <div className="proactive-quick-add">
            <input
              type="text"
              aria-label="Tiêu đề lời nhắc"
              className="proactive-quick-input"
              value={newTitle}
              onChange={(e) => setNewTitle(e.target.value)}
              placeholder={`Thêm lời nhắc cho ${characterShortName}…`}
            />
            <select
              aria-label="Loại lời nhắc"
              className="bh-inline-select"
              value={newType}
              onChange={(e) => setNewType(e.target.value as ReminderType)}
            >
              <option value="scheduled">Theo lịch</option>
              <option value="bedtime">Đi ngủ</option>
              <option value="break">Nghỉ giải lao</option>
              <option value="custom">Tùy chỉnh</option>
            </select>

            <select
              aria-label="Lặp lại lời nhắc"
              className="bh-inline-select"
              value={newRepeatRule}
              onChange={(e) => setNewRepeatRule(e.target.value as RepeatRule)}
            >
              <option value="none">Một lần</option>
              <option value="daily">Hằng ngày</option>
            </select>

            <input
              type="datetime-local"
              aria-label="Thời gian hẹn"
              className="bh-inline-input"
              value={newDueAt}
              onChange={(e) => setNewDueAt(e.target.value)}
            />

            <button
              type="submit"
              className="overlay-btn-secondary"
              disabled={isSaving || !newTitle.trim()}
            >
              Thêm
            </button>
          </div>
        </form>

        {sortedReminders.length === 0 ? (
          <div className="journal-empty">Chưa có lời nhắc nào.</div>
        ) : (
          <>
            <div className="proactive-list-toolbar">
              <div
                className="bh-segmented-group bh-segmented-track"
                role="radiogroup"
                aria-label="Lọc lời nhắc"
              >
                <button
                  type="button"
                  role="radio"
                  aria-checked={reminderFilter === 'all'}
                  className={`bh-segmented-btn ${reminderFilter === 'all' ? 'active' : ''}`}
                  onClick={() => setReminderFilter('all')}
                >
                  Tất cả ({sortedReminders.length})
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={reminderFilter === 'active'}
                  className={`bh-segmented-btn ${reminderFilter === 'active' ? 'active' : ''}`}
                  onClick={() => setReminderFilter('active')}
                >
                  Sắp tới ({activeCount})
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={reminderFilter === 'done'}
                  className={`bh-segmented-btn ${reminderFilter === 'done' ? 'active' : ''}`}
                  onClick={() => setReminderFilter('done')}
                >
                  Đã xong ({doneCount})
                </button>
              </div>
            </div>

            {visibleReminders.length === 0 ? (
              <div className="journal-empty">Không có lời nhắc nào trong mục này.</div>
            ) : (
              <div className="proactive-list" aria-label="Danh sách lời nhắc">
                {visibleReminders.map((item) => {
                  const isEditing = editingId === item.id;
                  const timeParts = formatTimePartsVi(item.due_at);
                  const isActive = item.status === 'pending' || item.status === 'snoozed';
                  const statusToneClass =
                    item.status === 'pending'
                      ? 'is-pending'
                      : item.status === 'snoozed'
                        ? 'is-warn'
                        : item.status === 'completed'
                          ? 'is-ready'
                          : 'is-muted';
                  const statusText =
                    item.status === 'snoozed' && item.snoozed_until
                      ? `${REMINDER_STATUS_LABELS.snoozed} · tới ${formatShortTimeVi(item.snoozed_until)}`
                      : REMINDER_STATUS_LABELS[item.status];

                  if (isEditing) {
                    return (
                      <article
                        key={item.id}
                        className={`proactive-reminder-row proactive-reminder-row--editing proactive-card--${item.status}`}
                      >
                        <div
                          className="proactive-edit-form"
                          onKeyDown={(e) => {
                            if (e.key === 'Escape') {
                              e.preventDefault();
                              cancelEditingReminder();
                            } else if (e.key === 'Enter') {
                              e.preventDefault();
                              void saveEditingReminder(item);
                            }
                          }}
                        >
                          <div className="proactive-edit-row">
                            <input
                              type="text"
                              aria-label="Sửa tiêu đề lời nhắc"
                              className="bh-inline-input proactive-edit-title"
                              value={editTitle}
                              onChange={(e) => setEditTitle(e.target.value)}
                              placeholder="Nội dung lời nhắc"
                            />
                            <select
                              aria-label="Sửa lặp lại lời nhắc"
                              className="bh-inline-select"
                              value={editRepeatRule}
                              onChange={(e) => setEditRepeatRule(e.target.value as RepeatRule)}
                            >
                              <option value="none">Một lần</option>
                              <option value="daily">Hằng ngày</option>
                            </select>
                          </div>
                          <div className="proactive-edit-row">
                            <div className="proactive-edit-datetime">
                              <input
                                type="text"
                                inputMode="numeric"
                                maxLength={5}
                                placeholder="HH:MM"
                                aria-label="Sửa giờ hẹn"
                                className="bh-inline-input proactive-edit-time"
                                value={editTimeDraft}
                                onChange={(e) => setEditTimeDraft(e.target.value)}
                              />
                              <input
                                type="text"
                                inputMode="numeric"
                                maxLength={10}
                                placeholder="dd/MM/yyyy"
                                aria-label="Sửa ngày hẹn"
                                className="bh-inline-input proactive-edit-date"
                                value={editDateDraft}
                                onChange={(e) => setEditDateDraft(e.target.value)}
                              />
                            </div>
                            <div className="proactive-edit-actions">
                              <button
                                type="button"
                                className="btn-glass-subtle"
                                disabled={isSaving}
                                onClick={cancelEditingReminder}
                              >
                                Huỷ
                              </button>
                              <button
                                type="button"
                                className="btn-glass-subtle proactive-btn-complete"
                                disabled={isSaving}
                                onClick={() => {
                                  void saveEditingReminder(item);
                                }}
                              >
                                Lưu
                              </button>
                            </div>
                          </div>
                          {editValidationError && (
                            <p className="proactive-edit-error" role="alert">
                              {editValidationError}
                            </p>
                          )}
                        </div>
                      </article>
                    );
                  }

                  return (
                    <article
                      key={item.id}
                      className={`proactive-reminder-row proactive-card--${item.status}`}
                    >
                      <div className="proactive-time-col" aria-label="Thời gian hẹn">
                        <span className="proactive-time-hhmm">{timeParts.hhmm}</span>
                        {timeParts.date && (
                          <span className="proactive-time-date">{timeParts.date}</span>
                        )}
                      </div>
                      <div className="proactive-reminder-body">
                        <span className="proactive-reminder-title">{item.title}</span>
                        <div className="proactive-reminder-meta">
                          <span className={`bh-row-status ${statusToneClass}`}>
                            <span className="bh-ring-dot" aria-hidden="true" />
                            <span>{statusText}</span>
                          </span>
                          <span className="proactive-meta-repeat">
                            · {REPEAT_RULE_LABELS[item.repeat_rule]}
                          </span>
                        </div>
                      </div>
                      <div className="proactive-reminder-actions">
                        {isActive && (
                          <>
                            <button
                              type="button"
                              className="btn-glass-subtle proactive-btn-complete"
                              disabled={isSaving}
                              onClick={() => {
                                void onCompleteReminder(item.id);
                              }}
                            >
                              Xong
                            </button>
                            <button
                              type="button"
                              className="btn-glass-subtle"
                              disabled={isSaving}
                              onClick={() => {
                                void onSnoozeReminder(item.id, 15);
                              }}
                            >
                              Hoãn 15′
                            </button>
                          </>
                        )}
                        {onUpdateReminder && (
                          <button
                            type="button"
                            className="proactive-edit-icon-btn"
                            title="Sửa lời nhắc"
                            aria-label="Sửa"
                            disabled={isSaving}
                            onClick={() => startEditingReminder(item)}
                          >
                            <svg
                              width="13"
                              height="13"
                              viewBox="0 0 16 16"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="1.35"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              aria-hidden="true"
                            >
                              <path d="M11.5 2.5a1.5 1.5 0 0 1 2.12 2.12L5.5 12.74 2.5 13.5l.76-3L11.5 2.5z" />
                            </svg>
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn-glass-danger"
                          aria-label="Xoá"
                          disabled={isSaving}
                          onClick={() => {
                            void onDeleteReminder(item.id);
                          }}
                        >
                          Xoá
                        </button>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </>
        )}
      </div>

      <details className="bh-advanced-details" aria-label="Nhật ký hỏi thăm và nâng cao">
        <summary className="bh-advanced-summary">
          <svg
            width="13"
            height="13"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <path d="M2.5 4.5h11M2.5 11.5h11" />
            <circle cx="5.5" cy="4.5" r="1.5" fill="var(--bg-canvas, #080c14)" />
            <circle cx="10.5" cy="11.5" r="1.5" fill="var(--bg-canvas, #080c14)" />
          </svg>
          <span className="bh-adv-pill-title">Nhật ký hỏi thăm &amp; nâng cao</span>
          <span className="bh-adv-pill-sub">· {events.length} sự kiện</span>
          <IconChevronRight size={14} className="bh-adv-chevron" />
        </summary>

        <div className="settings-advanced-body">
          <div className="bh-setting-row">
            <div className="bh-setting-row-copy">
              <span className="bh-setting-row-title">Múi giờ</span>
              <span className="bh-setting-row-sub">Đồng bộ theo giờ địa phương của bạn</span>
            </div>
            <div className="bh-setting-row-control">
              <input
                type="text"
                list="proactive-timezones-list"
                aria-label="Múi giờ"
                className="bh-inline-input bh-inline-input--md"
                value={timezone}
                disabled={isSaving}
                onFocus={() => {
                  focusedFieldRef.current = 'timezone';
                }}
                onKeyDown={handleFieldKeyDown}
                onChange={(e) => setTimezone(e.target.value)}
                onBlur={() => {
                  focusedFieldRef.current = null;
                  const trimmed = timezone.trim();
                  if (!trimmed || (settings && trimmed === settings.timezone)) {
                    return;
                  }
                  commitSettings({ timezone: trimmed });
                }}
                placeholder="Asia/Ho_Chi_Minh"
              />
              <datalist id="proactive-timezones-list">
                {COMMON_TIMEZONES.map((tz) => (
                  <option key={tz} value={tz} />
                ))}
              </datalist>
            </div>
          </div>

          <div className="bh-setting-row">
            <div className="bh-setting-row-copy">
              <span className="bh-setting-row-title">Lời nhắc theo lịch</span>
              <span className="bh-setting-row-sub">Cho phép {characterShortName} nhắc đúng giờ đã hẹn</span>
            </div>
            <div className="bh-setting-row-control">
              <input
                type="checkbox"
                role="switch"
                aria-checked={remindersEnabled}
                aria-label="Lời nhắc theo lịch"
                className="bh-switch-input"
                checked={remindersEnabled}
                disabled={isSaving}
                onChange={(e) => {
                  const next = e.target.checked;
                  setRemindersEnabled(next);
                  commitSettings({ reminders_enabled: next });
                }}
              />
            </div>
          </div>

          <div className="bh-setting-row">
            <div className="bh-setting-row-copy">
              <span className="bh-setting-row-title">Kiểm tra điều kiện ngay</span>
              <span className="bh-setting-row-sub">
                {lastEvaluateResult
                  ? `${lastEvaluateResult.evaluated_count} điều kiện · ${lastEvaluateResult.delivered_count} gửi · ${lastEvaluateResult.deferred_count} hoãn · ${lastEvaluateResult.dropped_count} bỏ qua`
                  : 'Chạy thử bộ lọc hỏi thăm theo khung giờ hiện tại'}
              </span>
            </div>
            <div className="bh-setting-row-control">
              <button
                type="button"
                className="bh-btn-secondary-crisp"
                disabled={isSaving || isLoading}
                onClick={() => {
                  void onEvaluateTriggers();
                }}
              >
                Kiểm tra điều kiện ngay
              </button>
            </div>
          </div>

          {events.length === 0 ? (
            <div className="journal-empty">Chưa có sự kiện đồng hành chủ động nào.</div>
          ) : (
            <div className="proactive-events-list" aria-label="Lịch sử sự kiện chủ động">
              {events.map((ev) => {
                const decisionInfo = DECISION_LABELS[ev.decision] ?? {
                  label: ev.decision,
                  tone: 'proactive-decision--dropped',
                };
                const statusClass =
                  ev.decision === 'delivered'
                    ? 'is-ready'
                    : ev.decision === 'deferred'
                      ? 'is-warn'
                      : 'is-muted';
                const triggerLabel = TRIGGER_TYPE_LABELS[ev.trigger_type] ?? ev.trigger_type;
                return (
                  <div key={ev.id} className="bh-event-log-row">
                    <div className="bh-event-log-left">
                      <span
                        className={`bh-row-status ${statusClass}`}
                        aria-hidden="true"
                      >
                        <span className="bh-ring-dot" />
                      </span>
                      <div className="bh-event-log-copy">
                        <span className="bh-event-log-line">
                          {decisionInfo.label} · {triggerLabel} · {translateProactiveReason(ev.reason_code)}
                        </span>
                        {ev.subtitle_vi && (
                          <p className="proactive-event-subtitle">{ev.subtitle_vi}</p>
                        )}
                      </div>
                    </div>
                    <span className="bh-event-log-time">{formatDateTimeVi(ev.created_at)}</span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </details>
    </div>
  );
};
