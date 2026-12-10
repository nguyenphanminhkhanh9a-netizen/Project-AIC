import type { DialogueHistoryEntry } from './types';

export interface JournalDayGroup {
  dateKey: string;
  label: string;
  entries: DialogueHistoryEntry[];
  messageCount: number;
  sessionCount: number;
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
    const parsed = entry.createdAt ? new Date(entry.createdAt) : now;
    const validDate = Number.isNaN(parsed.getTime()) ? now : parsed;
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
