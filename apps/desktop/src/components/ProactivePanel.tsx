import React, { useEffect, useState } from 'react';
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

export interface ProactivePanelProps {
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

const REMINDER_TYPE_LABELS: Record<ReminderType, string> = {
  scheduled: 'Theo lịch',
  bedtime: 'Đi ngủ',
  break: 'Nghỉ giải lao',
  custom: 'Tùy chỉnh',
};

const REPEAT_RULE_LABELS: Record<RepeatRule, string> = {
  none: 'Một lần',
  daily: 'Hằng ngày',
};

const REMINDER_STATUS_LABELS: Record<ReminderStatus, string> = {
  pending: 'Đang chờ',
  snoozed: 'Đang hoãn',
  completed: 'Hoàn tất',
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

function defaultDueAtLocalInput(): string {
  const target = new Date(Date.now() + 30 * 60 * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${target.getFullYear()}-${pad(target.getMonth() + 1)}-${pad(target.getDate())}T${pad(
    target.getHours(),
  )}:${pad(target.getMinutes())}`;
}

export const ProactivePanel: React.FC<ProactivePanelProps> = ({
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
  const [inactivityMinutes, setInactivityMinutes] = useState<number>(
    settings?.inactivity_minutes ?? 120,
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
  const [cooldownMinutes, setCooldownMinutes] = useState<number>(
    settings?.cooldown_minutes ?? 60,
  );
  const [maxMessagesPerDay, setMaxMessagesPerDay] = useState<number>(
    settings?.max_messages_per_day ?? 3,
  );

  // New reminder form state
  const [newTitle, setNewTitle] = useState('');
  const [newType, setNewType] = useState<ReminderType>('scheduled');
  const [newDueAt, setNewDueAt] = useState<string>(defaultDueAtLocalInput);
  const [newRepeatRule, setNewRepeatRule] = useState<RepeatRule>('none');
  const [dismissedError, setDismissedError] = useState<string | null>(null);
  const [dismissedFeedback, setDismissedFeedback] = useState<string | null>(null);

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
      setInactivityMinutes(120);
      setQuietHoursStart('23:00');
      setQuietHoursEnd('07:00');
      setTimezone('Asia/Ho_Chi_Minh');
      setBedtimeTime('23:30');
      setCooldownMinutes(60);
      setMaxMessagesPerDay(3);
      return;
    }
    setEnabled(settings.enabled);
    setInactivityEnabled(settings.inactivity_enabled);
    setRemindersEnabled(settings.reminders_enabled);
    setBedtimeEnabled(settings.bedtime_enabled);
    setInactivityMinutes(settings.inactivity_minutes);
    setQuietHoursStart(settings.quiet_hours_start);
    setQuietHoursEnd(settings.quiet_hours_end);
    setTimezone(settings.timezone);
    setBedtimeTime(settings.bedtime_time);
    setCooldownMinutes(settings.cooldown_minutes);
    setMaxMessagesPerDay(settings.max_messages_per_day);
  }, [settings]);

  const handleSaveSettingsSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void onSaveSettings({
      enabled,
      inactivity_enabled: inactivityEnabled,
      reminders_enabled: remindersEnabled,
      bedtime_enabled: bedtimeEnabled,
      inactivity_minutes: Math.max(1, Math.round(inactivityMinutes)),
      quiet_hours_start: quietHoursStart.trim(),
      quiet_hours_end: quietHoursEnd.trim(),
      timezone: timezone.trim(),
      bedtime_time: bedtimeTime.trim(),
      cooldown_minutes: Math.max(0, Math.round(cooldownMinutes)),
      max_messages_per_day: Math.max(0, Math.round(maxMessagesPerDay)),
    });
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
      aria-label="Đồng hành chủ động & Lời nhắc"
    >
      <div className="bh-setting-row">
        <div className="bh-setting-row-copy">
          <h3 className="settings-section-title">Đồng hành chủ động &amp; Lời nhắc</h3>
          <p className="settings-section-subtitle">
            Mặc định tắt để không làm phiền bạn. Mọi lời nhắc đều tôn trọng giờ yên lặng và giới hạn mỗi ngày.
          </p>
        </div>
        <div className="bh-setting-row-control">
          <button
            type="button"
            role="switch"
            aria-checked={enabled}
            aria-label="Bật đồng hành chủ động"
            className={`bh-segmented-btn ${enabled ? 'active' : ''}`}
            disabled={isSaving}
            onClick={() => setEnabled((prev) => !prev)}
          >
            {enabled ? 'Đồng hành chủ động: BẬT' : 'Đồng hành chủ động: TẮT'}
          </button>
        </div>
      </div>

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
            <span className="bh-setting-row-title">Loại kích hoạt chủ động</span>
            <span className="bh-setting-row-sub">Bật hoặc tắt từng tình huống nhắc</span>
          </div>
          <div className="bh-setting-row-control" role="group" aria-label="Loại kích hoạt chủ động">
            <button
              type="button"
              role="switch"
              aria-checked={inactivityEnabled}
              aria-label="Nhắc khi lâu không tương tác"
              className={`proactive-toggle-chip ${inactivityEnabled ? 'proactive-toggle-chip--on' : ''}`}
              disabled={isSaving}
              onClick={() => setInactivityEnabled((prev) => !prev)}
            >
              <span>Nhắc khi lâu không tương tác</span>
              <span className="proactive-toggle-state">{inactivityEnabled ? 'BẬT' : 'TẮT'}</span>
            </button>

            <button
              type="button"
              role="switch"
              aria-checked={remindersEnabled}
              aria-label="Lời nhắc theo lịch"
              className={`proactive-toggle-chip ${remindersEnabled ? 'proactive-toggle-chip--on' : ''}`}
              disabled={isSaving}
              onClick={() => setRemindersEnabled((prev) => !prev)}
            >
              <span>Lời nhắc theo lịch</span>
              <span className="proactive-toggle-state">{remindersEnabled ? 'BẬT' : 'TẮT'}</span>
            </button>

            <button
              type="button"
              role="switch"
              aria-checked={bedtimeEnabled}
              aria-label="Nhắc đi ngủ"
              className={`proactive-toggle-chip ${bedtimeEnabled ? 'proactive-toggle-chip--on' : ''}`}
              disabled={isSaving}
              onClick={() => setBedtimeEnabled((prev) => !prev)}
            >
              <span>Nhắc đi ngủ</span>
              <span className="proactive-toggle-state">{bedtimeEnabled ? 'BẬT' : 'TẮT'}</span>
            </button>
          </div>
        </div>

        <div className="bh-setting-row">
          <div className="bh-setting-row-copy">
            <span className="bh-setting-row-title">Giờ yên tĩnh</span>
            <span className="bh-setting-row-sub">Không nhắc gì trong khoảng này (HH:MM)</span>
          </div>
          <div className="bh-setting-row-control">
            <input
              type="text"
              aria-label="Giờ yên tĩnh bắt đầu"
              className="bh-inline-input bh-inline-input--sm"
              value={quietHoursStart}
              onChange={(e) => setQuietHoursStart(e.target.value)}
              placeholder="23:00"
            />
            <span className="bh-setting-row-sub">—</span>
            <input
              type="text"
              aria-label="Giờ yên tĩnh kết thúc"
              className="bh-inline-input bh-inline-input--sm"
              value={quietHoursEnd}
              onChange={(e) => setQuietHoursEnd(e.target.value)}
              placeholder="07:00"
            />
          </div>
        </div>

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
              onChange={(e) => setTimezone(e.target.value)}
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
            <span className="bh-setting-row-title">Nhắc đi ngủ</span>
            <span className="bh-setting-row-sub">Giờ đi ngủ (HH:MM)</span>
          </div>
          <div className="bh-setting-row-control">
            <input
              type="text"
              aria-label="Giờ đi ngủ"
              className="bh-inline-input bh-inline-input--sm"
              value={bedtimeTime}
              onChange={(e) => setBedtimeTime(e.target.value)}
              placeholder="23:30"
            />
          </div>
        </div>

        <div className="bh-setting-row">
          <div className="bh-setting-row-copy">
            <span className="bh-setting-row-title">Hỏi thăm khi lâu không trò chuyện</span>
            <span className="bh-setting-row-sub">Thời gian không tương tác (phút)</span>
          </div>
          <div className="bh-setting-row-control">
            <input
              type="number"
              aria-label="Thời gian không tương tác"
              className="bh-inline-input bh-inline-input--sm"
              min={1}
              value={inactivityMinutes}
              onChange={(e) => {
                const parsed = Number(e.target.value);
                if (!Number.isNaN(parsed)) {
                  setInactivityMinutes(parsed);
                }
              }}
            />
          </div>
        </div>

        <div className="bh-setting-row">
          <div className="bh-setting-row-copy">
            <span className="bh-setting-row-title">Tối đa mỗi ngày &amp; Thời gian nghỉ</span>
            <span className="bh-setting-row-sub">Nghỉ giữa 2 lần (phút) · Giới hạn tin nhắn/ngày</span>
          </div>
          <div className="bh-setting-row-control">
            <input
              type="number"
              aria-label="Thời gian nghỉ giữa 2 lần nhắc"
              className="bh-inline-input bh-inline-input--sm"
              min={0}
              value={cooldownMinutes}
              onChange={(e) => {
                const parsed = Number(e.target.value);
                if (!Number.isNaN(parsed)) {
                  setCooldownMinutes(parsed);
                }
              }}
            />
            <input
              type="number"
              aria-label="Giới hạn tin nhắn mỗi ngày"
              className="bh-inline-input bh-inline-input--sm"
              min={0}
              value={maxMessagesPerDay}
              onChange={(e) => {
                const parsed = Number(e.target.value);
                if (!Number.isNaN(parsed)) {
                  setMaxMessagesPerDay(parsed);
                }
              }}
            />
          </div>
        </div>

        <div className="bh-setting-row">
          <div className="bh-setting-row-copy">
            {lastEvaluateResult && (
              <span className="bh-setting-row-sub">
                Lần kiểm tra gần nhất: {lastEvaluateResult.evaluated_count} điều kiện ·{' '}
                {lastEvaluateResult.delivered_count} gửi · {lastEvaluateResult.deferred_count} hoãn ·{' '}
                {lastEvaluateResult.dropped_count} bỏ qua
              </span>
            )}
          </div>
          <div className="bh-setting-row-control">
            <button
              type="button"
              className="overlay-btn-secondary"
              disabled={isSaving || isLoading}
              onClick={() => {
                void onEvaluateTriggers();
              }}
            >
              Kiểm tra kích hoạt ngay
            </button>
            <button type="submit" className="settings-primary-btn" disabled={isSaving || isLoading}>
              {isSaving ? 'Đang lưu…' : 'Lưu cài đặt chủ động'}
            </button>
          </div>
        </div>
      </form>

      <div className="proactive-subsection">
        <div className="bh-settings-group-label">
          <span>lời nhắc của bạn ({reminders.length})</span>
          {isLoading && <span className="preview-tag"> · Đang đồng bộ…</span>}
        </div>

        <form
          className="proactive-reminder-form"
          onSubmit={(e) => {
            void handleCreateReminderSubmit(e);
          }}
        >
          <div className="bh-setting-row">
            <div className="bh-setting-row-copy">
              <input
                type="text"
                aria-label="Tiêu đề lời nhắc"
                className="bh-inline-input bh-inline-input--lg"
                value={newTitle}
                onChange={(e) => setNewTitle(e.target.value)}
                placeholder="Ví dụ: Uống nước & nghỉ mắt 5 phút"
              />
            </div>
            <div className="bh-setting-row-control">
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
                className="settings-primary-btn"
                disabled={isSaving || !newTitle.trim()}
              >
                Thêm lời nhắc
              </button>
            </div>
          </div>
        </form>

        {reminders.length === 0 ? (
          <div className="journal-empty">Chưa có lời nhắc nào.</div>
        ) : (
          <div className="proactive-list" aria-label="Danh sách lời nhắc">
            {reminders.map((item) => (
              <article key={item.id} className={`proactive-card proactive-card--${item.status}`}>
                <div className="proactive-card-top">
                  <div className="memory-badges">
                    <span className="capability-tag">{REMINDER_TYPE_LABELS[item.reminder_type]}</span>
                    <span className={`proactive-status-pill proactive-status-pill--${item.status}`}>
                      {REMINDER_STATUS_LABELS[item.status]}
                    </span>
                    <span className="memory-meta-pill">
                      {REPEAT_RULE_LABELS[item.repeat_rule]}
                    </span>
                  </div>
                  <span className="memory-card-meta">
                    Hẹn: {formatDateTimeVi(item.due_at)}
                    {item.snoozed_until ? ` · Hoãn tới: ${formatDateTimeVi(item.snoozed_until)}` : ''}
                  </span>
                </div>

                <div className="bh-setting-row-top">
                  <p className="proactive-card-title">{item.title}</p>
                  <div className="memory-card-actions">
                    <button
                      type="button"
                      className="btn-glass-subtle"
                      disabled={isSaving || item.status === 'completed'}
                      onClick={() => {
                        void onCompleteReminder(item.id);
                      }}
                    >
                      Hoàn tất
                    </button>
                    <button
                      type="button"
                      className="btn-glass-subtle"
                      disabled={isSaving || item.status === 'completed'}
                      onClick={() => {
                        void onSnoozeReminder(item.id, 15);
                      }}
                    >
                      Hoãn 15 phút
                    </button>
                    <button
                      type="button"
                      className="btn-glass-danger"
                      disabled={isSaving}
                      onClick={() => {
                        void onDeleteReminder(item.id);
                      }}
                    >
                      Xóa
                    </button>
                  </div>
                </div>
              </article>
            ))}
          </div>
        )}
      </div>

      <div className="proactive-subsection">
        <div className="bh-settings-group-label">
          Lịch sử quyết định gần đây ({events.length})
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
              return (
                <div key={ev.id} className="proactive-event-row">
                  <div className="proactive-event-head">
                    <div className="memory-badges">
                      <span className={`proactive-decision-pill ${decisionInfo.tone}`}>
                        {decisionInfo.label}
                      </span>
                      <span className="capability-tag">
                        {TRIGGER_TYPE_LABELS[ev.trigger_type] ?? ev.trigger_type}
                      </span>
                      <span className="proactive-reason-pill">
                        {translateProactiveReason(ev.reason_code)}
                      </span>
                    </div>
                    <span className="memory-card-meta">{formatDateTimeVi(ev.created_at)}</span>
                  </div>
                  {ev.subtitle_vi && <p className="proactive-event-subtitle">{ev.subtitle_vi}</p>}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
