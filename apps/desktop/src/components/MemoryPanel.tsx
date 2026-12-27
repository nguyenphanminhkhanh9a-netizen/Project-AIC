import React, { useEffect, useMemo, useState } from 'react';
import type { CreateMemoryInput } from '../hooks/useMemories';
import { resolveCharacterShortName } from '../lib/characterDisplay';
import type {
  M4MemoryStatus,
  M4MemoryType,
  MemoryChangeLogPublic,
  MemoryPublic,
  RelationshipProfilePublic,
  UpdateMemoryRequest,
} from '../lib/types';
import { FloatingToastBanner } from './FloatingToast';
import { IconArrowLeft, IconChevronDown, IconChevronRight, IconDownload, IconSearch } from './Icons';

interface MemoryPanelProps {
  characterName?: string;
  memories: MemoryPublic[];
  relationshipProfile: RelationshipProfilePublic | null;
  changelog: MemoryChangeLogPublic[];
  statusFilter: M4MemoryStatus | 'all';
  typeFilter: M4MemoryType | 'all';
  isLoading: boolean;
  isSaving: boolean;
  errorMessage: string | null;
  lastErrorCode?: string | null;
  feedbackMessage: string | null;
  feedbackSubtitle?: string | null;
  onStatusFilterChange: (status: M4MemoryStatus | 'all') => void;
  onTypeFilterChange: (type: M4MemoryType | 'all') => void;
  onCreateMemory: (input: CreateMemoryInput) => Promise<boolean>;
  onUpdateMemory: (memoryId: string, input: UpdateMemoryRequest) => Promise<boolean>;
  onDeleteMemory: (memoryId: string) => Promise<boolean>;
  onUndoChange: (logId: string, reason?: string) => Promise<boolean>;
  onToggleMemoryEnabled: (enabled: boolean) => Promise<boolean>;
  onExportJson: () => Promise<boolean>;
  onBackToStage: () => void;
}

const MEMORY_TYPE_OPTIONS: Array<{ id: M4MemoryType; label: string }> = [
  { id: 'preference', label: 'Sở thích' },
  { id: 'fact', label: 'Thông tin' },
  { id: 'goal', label: 'Mục tiêu' },
  { id: 'routine', label: 'Thói quen' },
  { id: 'relationship', label: 'Quan hệ' },
];

const MEMORY_TYPE_LABELS: Record<M4MemoryType, string> = {
  preference: 'Sở thích',
  fact: 'Thông tin',
  goal: 'Mục tiêu',
  routine: 'Thói quen',
  relationship: 'Quan hệ',
};

const MEMORY_TYPE_FILTERS: Array<{ id: M4MemoryType | 'all'; label: string }> = [
  { id: 'all', label: 'Tất cả' },
  ...MEMORY_TYPE_OPTIONS,
];

const MEMORY_STATUS_LABELS: Record<M4MemoryStatus, string> = {
  active: 'Hoạt động',
  low_confidence: 'Tin cậy thấp',
  conflict: 'Mâu thuẫn',
  superseded: 'Đã thay thế',
  deleted: 'Đã xoá',
};

const IMPORTANCE_LEVELS: Array<{ id: string; level: 1 | 2 | 3; label: string; value: number }> = [
  { id: 'normal', level: 1, label: 'Bình thường', value: 0.4 },
  { id: 'important', level: 2, label: 'Quan trọng', value: 0.7 },
  { id: 'critical', level: 3, label: 'Rất quan trọng', value: 0.95 },
];

function getImportanceLevel(importance: number): 1 | 2 | 3 {
  if (importance >= 0.85) {
    return 3;
  }
  if (importance >= 0.6) {
    return 2;
  }
  return 1;
}

function getNearestImportanceValue(importance: number): number {
  if (importance >= 0.85) {
    return 0.95;
  }
  if (importance >= 0.55) {
    return 0.7;
  }
  return 0.4;
}

function formatChangelogAction(action: string): string {
  switch (action) {
    case 'create':
      return 'Đã thêm';
    case 'update':
      return 'Đã sửa';
    case 'delete':
      return 'Đã xoá';
    case 'undo':
      return 'Đã hoàn tác';
    case 'supersede':
      return 'Đã thay thế';
    default:
      return action;
  }
}

function formatChangelogActor(actor: string): string {
  return actor === 'user' ? 'bạn' : 'tự động';
}

function formatChangelogReason(reason: string): string {
  switch (reason) {
    case 'user_edit':
      return 'chỉnh sửa thủ công';
    case 'user_delete':
      return 'xoá thủ công';
    case 'manual_create':
      return 'thêm thủ công';
    case 'chat_action_create':
    case 'chat_tool_create':
      return 'thêm qua trò chuyện';
    case 'chat_action_update':
    case 'chat_tool_update':
      return 'sửa qua trò chuyện';
    case 'chat_action_delete':
    case 'chat_tool_delete':
      return 'xoá qua trò chuyện';
    case 'auto_extract':
    case 'extracted_from_turn':
    case 'salience_llm_extracted':
      return 'tự ghi nhớ';
    case 'user_undo':
      return 'hoàn tác';
    case 'resolve_conflict':
      return 'giữ ký ức';
    default:
      return reason;
  }
}

function clipChangelogText(value: string, maxLen: number): string {
  return value.length > maxLen ? `${value.slice(0, maxLen - 1)}…` : value;
}

function formatChangelogSnippet(entry: MemoryChangeLogPublic): string | null {
  const prev =
    typeof entry.previous_snapshot_json?.content === 'string'
      ? entry.previous_snapshot_json.content.trim()
      : '';
  const next =
    typeof entry.new_snapshot_json?.content === 'string'
      ? entry.new_snapshot_json.content.trim()
      : '';
  if (entry.action === 'update' && prev && next && prev !== next) {
    return `“${clipChangelogText(prev, 55)}” → “${clipChangelogText(next, 55)}”`;
  }
  const content = next || prev;
  return content ? `“${clipChangelogText(content, 85)}”` : null;
}

function formatTimelineTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  const now = new Date();
  const isToday =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (isToday) {
    return date.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });
  }
  if (date.getFullYear() === now.getFullYear()) {
    return `${date.getDate()} tháng ${date.getMonth() + 1}`;
  }
  return `${String(date.getDate()).padStart(2, '0')}/${String(date.getMonth() + 1).padStart(2, '0')}/${date.getFullYear()}`;
}

interface TimelineGroupInfo {
  key: string;
  label: string;
  isMonthly: boolean;
}

function getTimelineGroupInfo(iso: string, now: Date): TimelineGroupInfo {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return { key: 'recent', label: 'Gần đây', isMonthly: false };
  }
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfDate = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const diffDays = Math.round((startOfToday - startOfDate) / 86_400_000);

  if (diffDays <= 0) {
    return { key: 'today', label: 'Hôm nay', isMonthly: false };
  }
  if (diffDays === 1) {
    return { key: 'yesterday', label: 'Hôm qua', isMonthly: false };
  }
  if (diffDays <= 7) {
    return { key: 'this_week', label: 'Tuần này', isMonthly: false };
  }
  if (diffDays <= 30) {
    return { key: 'last_30_days', label: '30 ngày qua', isMonthly: false };
  }
  const yyyy = date.getFullYear();
  const month = date.getMonth() + 1;
  return {
    key: `month-${yyyy}-${String(month).padStart(2, '0')}`,
    label: yyyy === now.getFullYear() ? `Tháng ${month}` : `Tháng ${month}/${yyyy}`,
    isMonthly: true,
  };
}

function computeCompanionDays(memories: MemoryPublic[], totalTurns: number): number {
  const timestamps = memories
    .map((m) => new Date(m.created_at || m.updated_at).getTime())
    .filter((t) => Number.isFinite(t));
  if (timestamps.length === 0) {
    return totalTurns > 0 ? 1 : 0;
  }
  const earliest = Math.min(...timestamps);
  const diffDays = Math.floor((Date.now() - earliest) / 86_400_000) + 1;
  return Math.max(1, diffDays);
}

export const MemoryPanel: React.FC<MemoryPanelProps> = ({
  characterName = 'Nakano Miku',
  memories,
  relationshipProfile,
  changelog,
  statusFilter,
  typeFilter,
  isLoading,
  isSaving,
  errorMessage,
  lastErrorCode = null,
  feedbackMessage,
  feedbackSubtitle = null,
  onStatusFilterChange,
  onTypeFilterChange,
  onCreateMemory,
  onUpdateMemory,
  onDeleteMemory,
  onUndoChange,
  onToggleMemoryEnabled,
  onExportJson,
  onBackToStage,
}) => {
  const shortName = resolveCharacterShortName(characterName);

  const [composerOpen, setComposerOpen] = useState(false);
  const composeInputRef = React.useRef<HTMLInputElement | null>(null);
  const [expandedMonths, setExpandedMonths] = useState<Record<string, boolean>>({});
  const [newType, setNewType] = useState<M4MemoryType>('preference');
  const [newContent, setNewContent] = useState('');
  const [newImportance, setNewImportance] = useState<number>(0.7);
  const [searchQuery, setSearchQuery] = useState('');
  const [changelogOpen, setChangelogOpen] = useState(false);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editContent, setEditContent] = useState('');
  const [editImportance, setEditImportance] = useState<number>(0.7);
  const [dismissedError, setDismissedError] = useState<string | null>(null);
  const [dismissedFeedback, setDismissedFeedback] = useState<string | null>(null);

  useEffect(() => {
    setDismissedError(null);
  }, [errorMessage]);

  useEffect(() => {
    setDismissedFeedback(null);
  }, [feedbackMessage]);

  // Zero-echo privacy: clear sensitive text from input boxes immediately if blocked
  useEffect(() => {
    if (
      lastErrorCode === 'sensitive_content_blocked' ||
      (errorMessage && errorMessage.includes('bộ lọc an toàn'))
    ) {
      setNewContent('');
      setEditContent('');
    }
  }, [errorMessage, lastErrorCode]);

  useEffect(() => {
    if (composerOpen) {
      composeInputRef.current?.focus();
    }
  }, [composerOpen]);

  const totalTurns = relationshipProfile?.total_turns ?? 0;
  const preferredTopics = relationshipProfile?.preferred_topics ?? [];
  const memoryEnabled = relationshipProfile?.memory_enabled ?? true;
  const activeCount = useMemo(
    () => memories.filter((item) => item.status === 'active').length,
    [memories],
  );
  const hasConflict = useMemo(
    () => memories.some((item) => item.status === 'conflict'),
    [memories],
  );
  const isFiltering =
    searchQuery.trim().length > 0 ||
    typeFilter !== 'all' ||
    (statusFilter !== 'all' && statusFilter !== 'active');
  const companionDays = useMemo(() => {
    if (typeof relationshipProfile?.companion_days === 'number') {
      return relationshipProfile.companion_days;
    }
    return computeCompanionDays(memories, totalTurns);
  }, [relationshipProfile?.companion_days, memories, totalTurns]);

  const filteredMemories = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) {
      return memories;
    }
    return memories.filter((item) => item.content.toLowerCase().includes(q));
  }, [memories, searchQuery]);

  const timelineGroups = useMemo(() => {
    const now = new Date();
    const groups: Array<{
      key: string;
      label: string;
      isMonthly: boolean;
      items: MemoryPublic[];
    }> = [];
    const indexByKey = new Map<string, number>();

    const sortedChronologically = [...filteredMemories].sort((a, b) => {
      const ta = new Date(a.created_at || a.updated_at).getTime();
      const tb = new Date(b.created_at || b.updated_at).getTime();
      const safeA = Number.isFinite(ta) ? ta : -Infinity;
      const safeB = Number.isFinite(tb) ? tb : -Infinity;
      return safeB - safeA;
    });

    for (const item of sortedChronologically) {
      const info = getTimelineGroupInfo(item.created_at || item.updated_at, now);
      const existingIdx = indexByKey.get(info.key);
      if (existingIdx !== undefined) {
        groups[existingIdx].items.push(item);
      } else {
        indexByKey.set(info.key, groups.length);
        groups.push({
          key: info.key,
          label: info.label,
          isMonthly: info.isMonthly,
          items: [item],
        });
      }
    }
    return groups;
  }, [filteredMemories]);

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newContent.trim() || isSaving) {
      return;
    }
    const ok = await onCreateMemory({
      memory_type: newType,
      content: newContent,
      importance: newImportance,
      memory_key: null,
    });
    if (ok) {
      setNewContent('');
      setNewImportance(0.7);
      setComposerOpen(false);
    }
  };

  const beginEdit = (item: MemoryPublic) => {
    setEditingId(item.id);
    setEditContent(item.content);
    setEditImportance(getNearestImportanceValue(item.importance));
  };

  const cancelEdit = () => {
    setEditingId(null);
    setEditContent('');
  };

  const saveEdit = async (memoryId: string) => {
    const trimmed = editContent.trim();
    if (!trimmed) {
      return;
    }
    const ok = await onUpdateMemory(memoryId, {
      content: trimmed,
      importance: editImportance,
      reason: 'user_edit',
    });
    if (ok) {
      setEditingId(null);
      setEditContent('');
    }
  };

  const newImpLevel = getImportanceLevel(newImportance);
  const editImpLevel = getImportanceLevel(editImportance);

  return (
    <section
      className="dock-panel-overlay memory-panel"
      aria-label="Ký ức & Hồ sơ Quan hệ"
    >
      <header className="bh-page-head">
        <div className="bh-page-head-copy">
          <h2 className="bh-page-title">Những điều {shortName} nhớ</h2>
          <p className="bh-page-sub">
            Những mảnh nhỏ về bạn để trò chuyện tự nhiên hơn. Bạn toàn quyền sửa hoặc xoá.
          </p>
        </div>
        <div className="bh-page-head-actions">
          <label className="bh-switch-label">
            <span className="bh-switch-text">Ghi nhớ tự động</span>
            <input
              type="checkbox"
              role="switch"
              aria-checked={memoryEnabled}
              aria-label="Bật/Tắt ghi nhớ tự động"
              className="bh-switch-input"
              checked={memoryEnabled}
              disabled={isSaving}
              onChange={(e) => {
                void onToggleMemoryEnabled(e.target.checked);
              }}
            />
          </label>

          <button
            type="button"
            className="bh-ghost-btn"
            disabled={isSaving}
            onClick={() => {
              void onExportJson();
            }}
          >
            <IconDownload size={13} />
            <span>Sao lưu .json</span>
          </button>

          <button type="button" className="bh-ghost-pill" onClick={onBackToStage}>
            <IconArrowLeft size={13} />
            <span>Về Trang chủ</span>
          </button>
        </div>
      </header>

      {errorMessage && dismissedError !== errorMessage && (
        <FloatingToastBanner
          toastId="memory-error-toast"
          variant="error"
          title={errorMessage}
          onDismiss={() => setDismissedError(errorMessage)}
        />
      )}

      {feedbackMessage && dismissedFeedback !== feedbackMessage && (
        <FloatingToastBanner
          toastId="memory-feedback-toast"
          variant="success"
          title={feedbackMessage}
          subtitle={feedbackSubtitle ?? undefined}
          onDismiss={() => setDismissedFeedback(feedbackMessage)}
        />
      )}

      <div className="mem-grid">
        <div className="mem-left-col">
          <div className="mem-list-head">
            <h3 className="bh-section-heading">
              <span className="bh-section-heading-text">Ký ức đã lưu</span>
              <span className="bh-section-heading-line" aria-hidden="true" />
            </h3>
            <button
              type="button"
              className={`mem-add-toggle ${composerOpen ? 'is-open' : ''}`}
              aria-expanded={composerOpen}
              onClick={() => setComposerOpen((prev) => !prev)}
            >
              {composerOpen ? '× Đóng lại' : '+ Thêm ký ức'}
            </button>
          </div>

          {composerOpen && (
            <form
              className="mem-compose mem-compose-zone"
              onSubmit={(e) => {
                void handleCreateSubmit(e);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault();
                  setComposerOpen(false);
                }
              }}
            >
              <div className="mem-compose-guide">
                <span className="mem-compose-guide-title">THÊM KÝ ỨC MỚI</span>
                <span className="mem-compose-guide-hint">Nhấn Esc để đóng</span>
              </div>
              <div className="mem-compose-row">
                <input
                  ref={composeInputRef}
                  type="text"
                  aria-label="Nội dung ký ức"
                  className="mem-compose-input"
                  placeholder={`Kể cho ${shortName} nghe một điều về bạn…`}
                  value={newContent}
                  onChange={(e) => setNewContent(e.target.value)}
                />
                <button
                  type="submit"
                  className="bh-pill-primary"
                  disabled={isSaving || !newContent.trim()}
                >
                  {isSaving ? 'Đang lưu…' : 'Lưu'}
                </button>
              </div>

              <div className="mem-compose-meta">
                <div className="mem-type-radios" role="radiogroup" aria-label="Loại ký ức">
                  {MEMORY_TYPE_OPTIONS.map((opt) => {
                    const isSelected = newType === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        role="radio"
                        aria-checked={isSelected}
                        className={`bh-chip ${isSelected ? 'is-active' : ''}`}
                        onClick={() => setNewType(opt.id)}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>

                <div className="mem-importance-picker">
                  <span className="mem-importance-label">Quan trọng</span>
                  <div
                    className="mem-importance-dots"
                    role="radiogroup"
                    aria-label="Độ quan trọng"
                  >
                    {IMPORTANCE_LEVELS.map((lvl) => {
                      const isSelected = newImpLevel === lvl.level;
                      const isLit = newImpLevel >= lvl.level;
                      const isCoral = newImpLevel === 3 && lvl.level === 3;
                      return (
                        <button
                          key={lvl.id}
                          type="button"
                          role="radio"
                          aria-checked={isSelected}
                          aria-label={lvl.label}
                          title={lvl.label}
                          className={`mem-dot-btn ${isLit ? 'is-lit' : ''} ${isCoral ? 'is-coral' : ''}`}
                          onClick={() => setNewImportance(lvl.value)}
                        >
                          <span className="mem-dot-circle" aria-hidden="true" />
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            </form>
          )}

          <div className="mem-filter-bar" aria-label="Bộ lọc ký ức">
            <div className="mem-filter-chips" role="group" aria-label="Lọc theo loại">
              {MEMORY_TYPE_FILTERS.map((opt) => {
                const isSelected = typeFilter === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    aria-pressed={isSelected}
                    className={`bh-chip ${isSelected ? 'is-active' : ''}`}
                    onClick={() => onTypeFilterChange(opt.id)}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>

            <div className="mem-filter-right">
              <label className="mem-search-wrap">
                <IconSearch size={13} className="mem-search-icon" />
                <input
                  type="search"
                  aria-label="Tìm trong ký ức"
                  className="mem-search-input"
                  placeholder="Tìm…"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                />
              </label>

              {hasConflict && (
                <span
                  className="mem-conflict-dot"
                  title="Có ký ức đang mâu thuẫn"
                  aria-label="Có ký ức đang mâu thuẫn"
                />
              )}

              <select
                aria-label="Lọc theo trạng thái"
                className="mem-status-select"
                value={statusFilter}
                onChange={(e) => onStatusFilterChange(e.target.value as M4MemoryStatus | 'all')}
              >
                <option value="all">Trạng thái: Tất cả</option>
                <option value="active">Trạng thái: Hoạt động</option>
                <option value="conflict">Trạng thái: Mâu thuẫn</option>
                <option value="low_confidence">Trạng thái: Tin cậy thấp</option>
                <option value="superseded">Trạng thái: Đã thay thế</option>
                <option value="deleted">Trạng thái: Đã xoá</option>
              </select>
            </div>
          </div>

          <div className="memory-cards-section">
            {isLoading && (
              <div className="mem-sync-row">
                <span className="mem-sync-note">Đang đồng bộ ký ức…</span>
              </div>
            )}

            {filteredMemories.length === 0 ? (
              <div className="mem-empty">
                {isLoading
                  ? 'Đang tải danh sách ký ức…'
                  : 'Chưa có ký ức nào phù hợp bộ lọc hiện tại.'}
              </div>
            ) : (
              <div className="mem-timeline">
                {timelineGroups.map((group) => {
                  const isGroupExpanded =
                    !group.isMonthly || isFiltering || Boolean(expandedMonths[group.key]);

                  if (group.isMonthly && !isGroupExpanded) {
                    return (
                      <div key={group.key} className="mem-tl-group">
                        <button
                          type="button"
                          className="mem-tl-month-collapsed"
                          onClick={() =>
                            setExpandedMonths((prev) => ({ ...prev, [group.key]: true }))
                          }
                        >
                          <span>
                            {group.label} · {group.items.length} ký ức đã thu gọn
                          </span>
                          <span className="mem-tl-month-expand">Mở rộng ›</span>
                        </button>
                      </div>
                    );
                  }

                  return (
                    <div key={group.key} className="mem-tl-group">
                      <div className="mem-tl-day">
                        <span>{group.label}</span>
                        <span className="mem-tl-day-right">
                          {group.isMonthly && !isFiltering && (
                            <button
                              type="button"
                              className="mem-tl-month-collapse-btn"
                              onClick={() =>
                                setExpandedMonths((prev) => ({ ...prev, [group.key]: false }))
                              }
                            >
                              Thu gọn
                            </button>
                          )}
                          <span className="mem-tl-day-count">{group.items.length} mục</span>
                        </span>
                      </div>
                      {group.items.map((item) => {
                        const isEditing = editingId === item.id;
                        const isUserOwned = item.updated_by === 'user';
                        const isConflict = item.status === 'conflict';
                        const impLevel = getImportanceLevel(item.importance);
                        const sourceLabel = isUserOwned ? 'Bạn tự thêm' : 'Tự ghi nhớ';
                        const typeLabel = MEMORY_TYPE_LABELS[item.memory_type] ?? item.memory_type;
                        const timeLabel = formatTimelineTime(item.updated_at || item.created_at);

                      return (
                        <article
                          key={item.id}
                          className={`mem-tl-item mem-tl-item--imp${impLevel} ${
                            isConflict ? 'mem-tl-item--conflict' : ''
                          } ${isEditing ? 'is-editing' : ''}`}
                        >
                          {isEditing ? (
                            <div className="mem-edit-wrap">
                              <div className="mem-edit-box">
                                <input
                                  type="text"
                                  aria-label="Chỉnh sửa nội dung ký ức"
                                  className="mem-edit-input"
                                  value={editContent}
                                  onChange={(e) => setEditContent(e.target.value)}
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter') {
                                      e.preventDefault();
                                      void saveEdit(item.id);
                                    } else if (e.key === 'Escape') {
                                      e.preventDefault();
                                      cancelEdit();
                                    }
                                  }}
                                />
                                <div className="mem-edit-actions">
                                  <button
                                    type="button"
                                    className="bh-text-action bh-text-action--bright"
                                    disabled={isSaving || !editContent.trim()}
                                    onClick={() => {
                                      void saveEdit(item.id);
                                    }}
                                  >
                                    Lưu
                                  </button>
                                  <button
                                    type="button"
                                    className="bh-text-action"
                                    disabled={isSaving}
                                    onClick={cancelEdit}
                                  >
                                    Huỷ
                                  </button>
                                </div>
                              </div>

                              <div className="mem-edit-meta-row">
                                <span className="mem-tl-meta">
                                  {sourceLabel} · {typeLabel} · {timeLabel}
                                </span>
                                <div
                                  className="mem-importance-dots"
                                  role="radiogroup"
                                  aria-label="Chỉnh sửa độ quan trọng"
                                >
                                  {IMPORTANCE_LEVELS.map((lvl) => {
                                    const isSelected = editImpLevel === lvl.level;
                                    const isLit = editImpLevel >= lvl.level;
                                    const isCoral = editImpLevel === 3 && lvl.level === 3;
                                    return (
                                      <button
                                        key={lvl.id}
                                        type="button"
                                        role="radio"
                                        aria-checked={isSelected}
                                        aria-label={lvl.label}
                                        title={lvl.label}
                                        className={`mem-dot-btn ${isLit ? 'is-lit' : ''} ${
                                          isCoral ? 'is-coral' : ''
                                        }`}
                                        onClick={() => setEditImportance(lvl.value)}
                                      >
                                        <span className="mem-dot-circle" aria-hidden="true" />
                                      </button>
                                    );
                                  })}
                                </div>
                              </div>
                            </div>
                          ) : (
                            <>
                              <div className="mem-tl-main">
                                <p className="mem-tl-text">
                                  <span>{item.content}</span>
                                  {isConflict && (
                                    <span className="mem-conflict-badge">Mâu thuẫn</span>
                                  )}
                                  {!isConflict && item.status !== 'active' && (
                                    <span className="mem-status-badge">
                                      {MEMORY_STATUS_LABELS[item.status]}
                                    </span>
                                  )}
                                </p>

                                {item.status !== 'deleted' && (
                                  <div className="mem-tl-actions">
                                    {isConflict ? (
                                      <button
                                        type="button"
                                        className="bh-text-action bh-text-action--bright"
                                        disabled={isSaving}
                                        onClick={() => {
                                          void onUpdateMemory(item.id, {
                                            status: 'active',
                                            reason: 'resolve_conflict',
                                          });
                                        }}
                                      >
                                        Giữ cái này
                                      </button>
                                    ) : (
                                      <button
                                        type="button"
                                        className="bh-text-action"
                                        disabled={isSaving}
                                        onClick={() => beginEdit(item)}
                                      >
                                        Sửa
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      className="bh-text-action bh-text-action--danger"
                                      disabled={isSaving}
                                      onClick={() => {
                                        void onDeleteMemory(item.id);
                                      }}
                                    >
                                      Xoá
                                    </button>
                                  </div>
                                )}
                              </div>

                              <div className="mem-tl-meta">
                                {sourceLabel} · {typeLabel} · {timeLabel}
                              </div>
                            </>
                          )}
                        </article>
                      );
                    })}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        <aside className="mem-right-col" aria-label="Tóm tắt Hồ sơ Quan hệ">
          <section className="mem-right-section">
            <h3 className="bh-section-heading">
              <span className="bh-section-heading-text">Hành trình bên nhau</span>
              <span className="bh-section-heading-line" aria-hidden="true" />
            </h3>

            <div className="mem-journey-stats">
              <div className="mem-journey-stat">
                <strong>{companionDays}</strong>
                <span>ngày</span>
              </div>
              <div className="mem-journey-stat">
                <strong>{totalTurns}</strong>
                <span>trò chuyện</span>
              </div>
              <div className="mem-journey-stat">
                <strong>{activeCount}</strong>
                <span>điều nhớ</span>
              </div>
            </div>
          </section>

          <section className="mem-right-section">
            <h3 className="bh-section-heading">
              <span className="bh-section-heading-text">Chủ đề bạn hay nhắc</span>
              <span className="bh-section-heading-line" aria-hidden="true" />
            </h3>

            {preferredTopics.length > 0 ? (
              <div className="mem-topic-chips">
                {preferredTopics.map((topic) => (
                  <span key={topic} className="bh-chip bh-chip--static">
                    {topic}
                  </span>
                ))}
              </div>
            ) : (
              <p className="mem-muted-copy">Chưa có chủ đề nổi bật</p>
            )}
          </section>

          <section className="mem-right-section">
            <h3 className="bh-section-heading">
              <span className="bh-section-heading-text">An toàn</span>
              <span className="bh-section-heading-line" aria-hidden="true" />
            </h3>
            <p className="mem-muted-copy">
              Bộ lọc luôn bật: thông tin nhạy cảm (mật khẩu, số tài khoản…) không bao giờ được ghi
              nhớ.
            </p>
          </section>

          <section className="mem-right-section">
            <h3 className="bh-section-heading bh-section-heading--toggle">
              <button
                type="button"
                className="mem-changelog-toggle"
                aria-expanded={changelogOpen}
                aria-label={`Lịch sử chỉnh sửa & Hoàn tác (${changelog.length})`}
                onClick={() => setChangelogOpen((prev) => !prev)}
              >
                <span className="bh-section-heading-text">Lịch sử chỉnh sửa &amp; Hoàn tác</span>
                <span className="bh-section-heading-line" aria-hidden="true" />
                <span className="mem-changelog-count" aria-hidden="true">
                  {changelog.length}{' '}
                  {changelogOpen ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
                </span>
              </button>
            </h3>

            {changelogOpen && (
              <div className="mem-changelog-body">
                {changelog.length === 0 ? (
                  <p className="mem-muted-copy">Chưa có lịch sử chỉnh sửa ký ức.</p>
                ) : (
                  <div className="mem-changelog-list">
                    {changelog.map((entry) => {
                      const snippet = formatChangelogSnippet(entry);
                      return (
                        <div key={entry.log_id} className="mem-changelog-row">
                          <div className="mem-changelog-info">
                            <span className="mem-changelog-action">
                              {formatChangelogAction(entry.action)} ·{' '}
                              {formatChangelogActor(entry.actor)}
                            </span>
                            {snippet && (
                              <span
                                className="mem-changelog-content"
                                style={{
                                  fontSize: '12.5px',
                                  color: 'var(--text-primary)',
                                  wordBreak: 'break-word',
                                  lineHeight: 1.4,
                                }}
                              >
                                {snippet}
                              </span>
                            )}
                            <span className="mem-changelog-sub">
                              {formatChangelogReason(entry.reason)} ·{' '}
                              {formatTimelineTime(entry.created_at)}
                            </span>
                          </div>
                          <button
                            type="button"
                            className="bh-text-action"
                            disabled={isSaving}
                            onClick={() => {
                              void onUndoChange(entry.log_id);
                            }}
                          >
                            Hoàn tác
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </section>
        </aside>
      </div>
    </section>
  );
};
