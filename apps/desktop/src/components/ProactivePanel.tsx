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
  onCompleteReminder: (reminderId: string) => Promise<boolean>;
  onSnoozeReminder: (reminderId: string, minutes?: number) => Promise<boolean>;
  onDeleteReminder: (reminderId: string) => Promise<boolean>;
  onEvaluateTriggers: () => Promise<ProactiveEvaluateResponse | null>;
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
  onCompleteReminder,
  onSnoozeReminder,
  onDeleteReminder,
  onEvaluateTriggers,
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
    if (!raw.trim()) {
      return fallback;
    }
    const parsed = Number.parseInt(raw, 10);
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
      quiet_hours_start: quietHoursStart.trim(),
      quiet_hours_end: quietHoursEnd.trim(),
      timezone: timezone.trim(),
      bedtime_time: bedtimeTime.trim(),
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
              type="time"
              aria-label="Giờ yên tĩnh bắt đầu"
              className="bh-inline-input"
              value={quietHoursStart}
              disabled={!quietHoursEnabled || isSaving}
              onFocus={() => {
                focusedFieldRef.current = 'quietHoursStart';
              }}
              onKeyDown={handleFieldKeyDown}
              onChange={(e) => setQuietHoursStart(e.target.value)}
              onBlur={() => {
                focusedFieldRef.current = null;
                const trimmed = quietHoursStart.trim();
                if (!trimmed || (settings && trimmed === settings.quiet_hours_start)) {
                  return;
                }
                commitSettings({ quiet_hours_start: trimmed });
              }}
            />
            <span className="bh-inline-sep">—</span>
            <input
              type="time"
              aria-label="Giờ yên tĩnh kết thúc"
              className="bh-inline-input"
              value={quietHoursEnd}
              disabled={!quietHoursEnabled || isSaving}
              onFocus={() => {
                focusedFieldRef.current = 'quietHoursEnd';
              }}
              onKeyDown={handleFieldKeyDown}
              onChange={(e) => setQuietHoursEnd(e.target.value)}
              onBlur={() => {
                focusedFieldRef.current = null;
                const trimmed = quietHoursEnd.trim();
                if (!trimmed || (settings && trimmed === settings.quiet_hours_end)) {
                  return;
                }
                commitSettings({ quiet_hours_end: trimmed });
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
                type="time"
                aria-label="Giờ đi ngủ"
                className="bh-inline-input"
                value={bedtimeTime}
                disabled={isSaving}
                onFocus={() => {
                  focusedFieldRef.current = 'bedtimeTime';
                }}
                onKeyDown={handleFieldKeyDown}
                onChange={(e) => setBedtimeTime(e.target.value)}
                onBlur={() => {
                  focusedFieldRef.current = null;
                  const trimmed = bedtimeTime.trim();
                  if (!trimmed || (settings && trimmed === settings.bedtime_time)) {
                    return;
                  }
                  commitSettings({ bedtime_time: trimmed });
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
              disabled={isSaving}
              onFocus={() => {
                focusedFieldRef.current = 'inactivityMinutes';
              }}
              onKeyDown={handleFieldKeyDown}
              onChange={(e) => {
                setInactivityMinutesDraft(e.target.value.replace(/[^\d]/g, ''));
              }}
              onBlur={() => {
                focusedFieldRef.current = null;
                const fallback = settings?.inactivity_minutes ?? 120;
                if (!inactivityMinutesDraft.trim()) {
                  setInactivityMinutesDraft(String(fallback));
                  return;
                }
                const next = parseDraftInt(inactivityMinutesDraft, fallback, 1);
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
              disabled={isSaving}
              onFocus={() => {
                focusedFieldRef.current = 'maxMessagesPerDay';
              }}
              onKeyDown={handleFieldKeyDown}
              onChange={(e) => {
                setMaxMessagesPerDayDraft(e.target.value.replace(/[^\d]/g, ''));
              }}
              onBlur={() => {
                focusedFieldRef.current = null;
                const fallback = settings?.max_messages_per_day ?? 3;
                if (!maxMessagesPerDayDraft.trim()) {
                  setMaxMessagesPerDayDraft(String(fallback));
                  return;
                }
                const next = parseDraftInt(maxMessagesPerDayDraft, fallback, 0);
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
              disabled={isSaving}
              onFocus={() => {
                focusedFieldRef.current = 'cooldownMinutes';
              }}
              onKeyDown={handleFieldKeyDown}
              onChange={(e) => {
                setCooldownMinutesDraft(e.target.value.replace(/[^\d]/g, ''));
              }}
              onBlur={() => {
                focusedFieldRef.current = null;
                const fallback = settings?.cooldown_minutes ?? 60;
                if (!cooldownMinutesDraft.trim()) {
                  setCooldownMinutesDraft(String(fallback));
                  return;
                }
                const next = parseDraftInt(cooldownMinutesDraft, fallback, 0);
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

      <div className="proactive-subsection">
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
              <span className="proactive-sort-hint">Mới nhất lên đầu</span>
            </div>

            {visibleReminders.length === 0 ? (
              <div className="journal-empty">Không có lời nhắc nào trong mục này.</div>
            ) : (
              <div className="proactive-list" aria-label="Danh sách lời nhắc">
                {visibleReminders.map((item) => {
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
