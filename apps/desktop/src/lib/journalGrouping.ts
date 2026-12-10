import type { ConversationSummary, DialogueHistoryEntry } from './types';

export interface JournalDayGroup {
  dateKey: string;
  label: string;
  entries: DialogueHistoryEntry[];
  messageCount: number;
  sessionCount: number;
}

export interface ConversationSessionItem {
  conversationId: string;
  title: string;
  lastMessagePreview: string;
  messageCount: number;
  updatedAtMs: number;
  updatedTime: string;
  dayKey: string;
  dayLabel: string;
  isCurrent: boolean;
  entries: DialogueHistoryEntry[];
}

export interface ConversationSessionDayGroup {
  dateKey: string;
  label: string;
  sessions: ConversationSessionItem[];
}

export interface JournalSessionSlice {
  conversationId: string;
  title: string;
  messageCount: number;
  entries: DialogueHistoryEntry[];
}

const WEEKDAY_LABELS_VI = [
  'Chủ Nhật',
  'Thứ Hai',
  'Thứ Ba',
  'Thứ Tư',
  'Thứ Năm',
  'Thứ Sáu',
  'Thứ Bảy',
];

function parseValidDate(isoOrDate: string | undefined, fallback: Date): Date {
  if (!isoOrDate) {
    return fallback;
  }
  const parsed = new Date(isoOrDate);
  return Number.isNaN(parsed.getTime()) ? fallback : parsed;
}

function toLocalDateKey(date: Date): string {
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function formatDateDdMmYyyy(date: Date): string {
  const dd = String(date.getDate()).padStart(2, '0');
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const yyyy = date.getFullYear();
  return `${dd}/${mm}/${yyyy}`;
}

function formatDayLabelVi(date: Date, now: Date): string {
  const todayKey = toLocalDateKey(now);
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const yesterdayKey = toLocalDateKey(yesterday);
  const targetKey = toLocalDateKey(date);
  const formattedDate = formatDateDdMmYyyy(date);

  if (targetKey === todayKey) {
    return `Hôm nay · ${formattedDate}`;
  }
  if (targetKey === yesterdayKey) {
    return `Hôm qua · ${formattedDate}`;
  }
  const weekday = WEEKDAY_LABELS_VI[date.getDay()] ?? '';
  return weekday ? `${weekday}, ${formattedDate}` : formattedDate;
}

function truncateClean(text: string, maxLength: number): string {
  const normalized = text.trim().replace(/\s+/g, ' ');
  if (normalized.length <= maxLength) {
    return normalized;
  }
  return `${normalized.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`;
}

function isDefaultSessionTitle(rawTitle: string | null | undefined): boolean {
  const trimmed = rawTitle?.trim() ?? '';
  if (!trimmed) {
    return true;
  }
  return (
    trimmed === 'Cuộc trò chuyện mới' ||
    trimmed.startsWith('Trò chuyện cùng ')
  );
}

function resolveSessionTitle(
  convTitle: string | null | undefined,
  sortedEntries: DialogueHistoryEntry[],
): string {
  if (!isDefaultSessionTitle(convTitle) && convTitle) {
    return truncateClean(convTitle, 48);
  }
  const firstUserMsg = sortedEntries.find((entry) => entry.role === 'user');
  const firstText = firstUserMsg ? firstUserMsg.textVi || firstUserMsg.textJa : '';
  if (firstText.trim()) {
    return truncateClean(firstText, 48);
  }
  if (convTitle?.trim()) {
    return truncateClean(convTitle, 48);
  }
  return 'Cuộc trò chuyện mới';
}

function buildLastMessagePreview(sortedEntries: DialogueHistoryEntry[]): string {
  if (sortedEntries.length === 0) {
    return 'Phiên trống — bấm để bắt đầu nhắn tin';
  }
  const latest = sortedEntries[sortedEntries.length - 1];
  const rawBody = latest.textVi || latest.textJa || '';
  const body = truncateClean(rawBody, 64);
  if (latest.role === 'user') {
    return `Bạn: ${body}`;
  }
  const speaker = latest.speaker?.trim() || 'Nhân vật';
  const shortSpeaker = speaker.split(/\s+/).slice(-1)[0] || speaker;
  return `${shortSpeaker}: ${body}`;
}

export function getEntryLocalDateKey(
  entry: DialogueHistoryEntry,
  now: Date = new Date(),
): string {
  return toLocalDateKey(parseValidDate(entry.createdAt, now));
}

export function formatEntryDayLabelVi(
  entry: DialogueHistoryEntry,
  now: Date = new Date(),
): string {
  return formatDayLabelVi(parseValidDate(entry.createdAt, now), now);
}

export function groupJournalEntriesByDate(
  entries: DialogueHistoryEntry[],
  now: Date = new Date(),
): JournalDayGroup[] {
  if (entries.length === 0) {
    return [];
  }

  const buckets = new Map<
    string,
    { date: Date; items: Array<{ entry: DialogueHistoryEntry; timeMs: number; idx: number }> }
  >();

  entries.forEach((entry, idx) => {
    const validDate = parseValidDate(entry.createdAt, now);
    const dateKey = toLocalDateKey(validDate);
    let bucket = buckets.get(dateKey);
    if (!bucket) {
      bucket = {
        date: new Date(validDate.getFullYear(), validDate.getMonth(), validDate.getDate()),
        items: [],
      };
      buckets.set(dateKey, bucket);
    }
    bucket.items.push({ entry, timeMs: validDate.getTime(), idx });
  });

  // Sort days newest-first; within each day sort chronologically ascending (morning -> evening)
  return Array.from(buckets.entries())
    .sort(([aKey], [bKey]) => bKey.localeCompare(aKey))
    .map(([dateKey, bucket]) => {
      const sortedEntries = bucket.items
        .sort((a, b) => (a.timeMs !== b.timeMs ? a.timeMs - b.timeMs : b.idx - a.idx))
        .map((item) => item.entry);
      const distinctSessions = new Set(
        sortedEntries.map((item) => item.conversationId || 'default-session'),
      );
      return {
        dateKey,
        label: formatDayLabelVi(bucket.date, now),
        entries: sortedEntries,
        messageCount: sortedEntries.length,
        sessionCount: Math.max(1, distinctSessions.size),
      };
    });
}

export function buildConversationSessionGroups(
  conversations: ConversationSummary[],
  journalEntries: DialogueHistoryEntry[],
  activeConversationId: string,
  now: Date = new Date(),
): ConversationSessionDayGroup[] {
  const convMap = new Map<string, ConversationSummary>();
  conversations.forEach((conv) => {
    if (conv.id && conv.status !== 'archived') {
      convMap.set(conv.id, conv);
    }
  });

  const entriesByConv = new Map<
    string,
    Array<{ entry: DialogueHistoryEntry; timeMs: number; idx: number }>
  >();

  journalEntries.forEach((entry, idx) => {
    const convId = entry.conversationId?.trim();
    if (!convId) {
      return;
    }
    const validDate = parseValidDate(entry.createdAt, now);
    let list = entriesByConv.get(convId);
    if (!list) {
      list = [];
      entriesByConv.set(convId, list);
    }
    list.push({ entry, timeMs: validDate.getTime(), idx });
  });

  const allConvIds = new Set<string>([
    ...convMap.keys(),
    ...entriesByConv.keys(),
  ]);

  if (allConvIds.size === 0) {
    return [];
  }

  const dayBuckets = new Map<
    string,
    { label: string; sessions: ConversationSessionItem[] }
  >();

  allConvIds.forEach((convId) => {
    const conv = convMap.get(convId);
    const rawItems = entriesByConv.get(convId) ?? [];
    const sortedEntries = [...rawItems]
      .sort((a, b) => (a.timeMs !== b.timeMs ? a.timeMs - b.timeMs : b.idx - a.idx))
      .map((item) => item.entry);

    // Never display empty 0-message draft sessions in Lịch sử
    if (sortedEntries.length === 0) {
      return;
    }

    const latestEntry = sortedEntries[sortedEntries.length - 1];
    const updatedDate = parseValidDate(
      latestEntry?.createdAt ?? conv?.updated_at ?? conv?.created_at,
      now,
    );
    const dayKey = toLocalDateKey(updatedDate);
    const dayLabel = formatDayLabelVi(updatedDate, now);
    const updatedTime = updatedDate.toLocaleTimeString('vi-VN', {
      hour: '2-digit',
      minute: '2-digit',
    });

    const sessionItem: ConversationSessionItem = {
      conversationId: convId,
      title: resolveSessionTitle(conv?.title, sortedEntries),
      lastMessagePreview: buildLastMessagePreview(sortedEntries),
      messageCount: sortedEntries.length,
      updatedAtMs: updatedDate.getTime(),
      updatedTime,
      dayKey,
      dayLabel,
      isCurrent: convId === activeConversationId,
      entries: sortedEntries,
    };

    let bucket = dayBuckets.get(dayKey);
    if (!bucket) {
      bucket = { label: dayLabel, sessions: [] };
      dayBuckets.set(dayKey, bucket);
    }
    bucket.sessions.push(sessionItem);
  });

  return Array.from(dayBuckets.entries())
    .sort(([aKey], [bKey]) => bKey.localeCompare(aKey))
    .map(([dateKey, bucket]) => ({
      dateKey,
      label: bucket.label,
      sessions: bucket.sessions.sort((a, b) => b.updatedAtMs - a.updatedAtMs),
    }));
}

export function groupDayEntriesBySession(
  entries: DialogueHistoryEntry[],
  conversations: ConversationSummary[] = [],
): JournalSessionSlice[] {
  if (entries.length === 0) {
    return [];
  }

  const convTitleMap = new Map<string, string | null>();
  conversations.forEach((conv) => {
    if (conv.id) {
      convTitleMap.set(conv.id, conv.title);
    }
  });

  const slices = new Map<string, DialogueHistoryEntry[]>();
  const order: string[] = [];

  entries.forEach((entry) => {
    const convId = entry.conversationId?.trim() || 'default-session';
    let list = slices.get(convId);
    if (!list) {
      list = [];
      slices.set(convId, list);
      order.push(convId);
    }
    list.push(entry);
  });

  return order.map((convId) => {
    const sliceEntries = slices.get(convId) ?? [];
    return {
      conversationId: convId,
      title: resolveSessionTitle(convTitleMap.get(convId), sliceEntries),
      messageCount: sliceEntries.length,
      entries: sliceEntries,
    };
  });
}
