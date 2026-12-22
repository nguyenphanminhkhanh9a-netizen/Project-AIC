import React, { useEffect, useMemo, useState } from 'react';
import type { CreateMemoryInput } from '../hooks/useMemories';
import type {
  M4MemoryStatus,
  M4MemoryType,
  MemoryChangeLogPublic,
  MemoryPublic,
  RelationshipProfilePublic,
  UpdateMemoryRequest,
} from '../lib/types';
import { FloatingToastBanner } from './FloatingToast';
import {
  IconArrowLeft,
  IconChevronDown,
  IconChevronRight,
  IconClock,
  IconDownload,
  IconSearch,
} from './Icons';

interface MemoryPanelProps {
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

const MEMORY_TYPE_LABELS: Record<M4MemoryType, string> = {
  preference: 'Sở thích',
  fact: 'Thông tin',
  goal: 'Mục tiêu',
  routine: 'Thói quen',
  relationship: 'Quan hệ',
};

const MEMORY_TYPE_FILTERS: Array<{ id: M4MemoryType | 'all'; label: string }> = [
  { id: 'all', label: 'Tất cả' },
  { id: 'preference', label: 'Sở thích' },
  { id: 'fact', label: 'Thông tin' },
  { id: 'goal', label: 'Mục tiêu' },
  { id: 'routine', label: 'Thói quen' },
  { id: 'relationship', label: 'Quan hệ' },
];

const MEMORY_STATUS_LABELS: Record<M4MemoryStatus, string> = {
  active: 'Hoạt động',
  low_confidence: 'Tin cậy thấp',
  conflict: 'Xung đột',
  superseded: 'Đã thay thế',
  deleted: 'Đã xóa',
};

const IMPORTANCE_LEVELS: Array<{ id: string; label: string; value: number }> = [
  { id: 'normal', label: 'Bình thường', value: 0.4 },
  { id: 'important', label: 'Quan trọng', value: 0.7 },
  { id: 'critical', label: 'Rất quan trọng', value: 0.95 },
];

function getImportanceLabel(importance: number): string {
  if (importance >= 0.85) {
    return 'Rất quan trọng';
  }
  if (importance >= 0.6) {
    return 'Quan trọng';
  }
  return 'Bình thường';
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
      return 'Đã xóa';
    case 'undo':
      return 'Đã hoàn tác';
    case 'supersede':
      return 'Đã thay thế';
    default:
      return action;
  }
}

function formatChangelogActor(actor: string): string {
  return actor === 'user' ? 'Bạn' : 'Tự động';
}

function formatChangelogReason(reason: string): string {
  switch (reason) {
    case 'user_edit':
      return 'Chỉnh sửa thủ công';
    case 'user_delete':
      return 'Xóa thủ công';
    case 'manual_create':
      return 'Thêm thủ công';
    case 'auto_extract':
      return 'Tự ghi nhớ';
    default:
      return reason;
  }
}

function formatTimestamp(iso: string): string {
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

export const MemoryPanel: React.FC<MemoryPanelProps> = ({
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

  const bondLevel = relationshipProfile?.bond_level ?? 1;
  const bondXp = Math.max(0, Math.min(100, Math.round(relationshipProfile?.bond_xp ?? 0)));
  const totalTurns = relationshipProfile?.total_turns ?? 0;
  const preferredTopics = relationshipProfile?.preferred_topics ?? [];
  const memoryEnabled = relationshipProfile?.memory_enabled ?? true;

  const filteredMemories = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) {
      return memories;
    }
    return memories.filter((item) => item.content.toLowerCase().includes(q));
  }, [memories, searchQuery]);

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const ok = await onCreateMemory({
      memory_type: newType,
      content: newContent,
      importance: newImportance,
      memory_key: null,
    });
    if (ok) {
      setNewContent('');
      setNewImportance(0.7);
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

  return (
    <section
      className="dock-panel-overlay memory-panel"
      aria-label="Ký ức & Hồ sơ Quan hệ"
    >
      <div className="settings-header-row">
        <div>
          <h2 className="panel-heading">Sổ tay Ký ức</h2>
          <p className="characters-panel-sub">
            Những điều nhân vật ghi nhớ về bạn để trò chuyện tự nhiên hơn — bạn toàn quyền sửa hoặc xóa
          </p>
        </div>
        <div className="memory-header-actions">
          <button
            type="button"
            role="switch"
            aria-checked={memoryEnabled}
            aria-label="Bật/Tắt ghi nhớ tự động"
            className={`memory-switch-btn ${memoryEnabled ? 'memory-switch-btn--on' : 'memory-switch-btn--off'}`}
            disabled={isSaving}
            onClick={() => {
              void onToggleMemoryEnabled(!memoryEnabled);
            }}
          >
            {memoryEnabled ? 'Ghi nhớ tự động: BẬT' : 'Ghi nhớ tự động: TẮT'}
          </button>
          <button
            type="button"
            className="overlay-btn-secondary"
            disabled={isSaving}
            onClick={() => {
              void onExportJson();
            }}
          >
            <IconDownload size={14} />
            <span>Sao lưu (.json)</span>
          </button>
          <button type="button" className="overlay-btn-secondary" onClick={onBackToStage}>
            <IconArrowLeft size={14} />
            <span>Quay lại Sân khấu</span>
          </button>
        </div>
      </div>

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
          onDismiss={() => setDismissedFeedback(feedbackMessage)}
        />
      )}

      <div className="bh-memory-cols">
        <div className="bh-memory-left">
          <form
            className="settings-section memory-form-section"
            onSubmit={(e) => {
              void handleCreateSubmit(e);
            }}
          >
            <div className="settings-section-head">
              <h3 className="settings-section-title">Thêm ký ức mới</h3>
              <span className="preview-tag">Bộ lọc an toàn luôn bật</span>
            </div>

            <div className="memory-form-grid">
              <label className="settings-field">
                <span className="settings-field-label">Loại ký ức</span>
                <select
                  aria-label="Loại ký ức"
                  className="settings-select"
                  value={newType}
                  onChange={(e) => setNewType(e.target.value as M4MemoryType)}
                >
                  <option value="preference">Sở thích</option>
                  <option value="fact">Thông tin</option>
                  <option value="goal">Mục tiêu</option>
                  <option value="routine">Thói quen</option>
                  <option value="relationship">Quan hệ</option>
                </select>
              </label>

              <div className="settings-field">
                <span className="settings-field-label">Độ quan trọng</span>
                <div
                  className="memory-importance-group"
                  role="radiogroup"
                  aria-label="Độ quan trọng"
                >
                  {IMPORTANCE_LEVELS.map((level) => {
                    const isSelected = newImportance === level.value;
                    return (
                      <button
                        key={level.id}
                        type="button"
                        role="radio"
                        aria-checked={isSelected}
                        className={`memory-importance-btn ${isSelected ? 'is-active' : ''}`}
                        onClick={() => setNewImportance(level.value)}
                      >
                        {level.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <label className="settings-field memory-form-span-2">
                <span className="settings-field-label">Nội dung ký ức</span>
                <textarea
                  aria-label="Nội dung ký ức"
                  className="settings-input memory-textarea"
                  rows={2}
                  placeholder="Ví dụ: Thích uống trà matcha ít đường vào buổi tối..."
                  value={newContent}
                  onChange={(e) => setNewContent(e.target.value)}
                />
              </label>
            </div>

            <div className="settings-actions-row">
              <button
                type="submit"
                className="settings-primary-btn"
                disabled={isSaving || !newContent.trim()}
              >
                Lưu ký ức
              </button>
            </div>
          </form>

          <div className="memory-filter-toolbar" aria-label="Bộ lọc ký ức">
            <div className="memory-type-chips" role="group" aria-label="Lọc theo loại">
              {MEMORY_TYPE_FILTERS.map((opt) => {
                const isSelected = typeFilter === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    aria-pressed={isSelected}
                    className={`wardrobe-chip ${isSelected ? 'wardrobe-chip--active' : ''}`}
                    onClick={() => onTypeFilterChange(opt.id)}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>

            <div className="memory-filter-right">
              <div className="memory-search-wrap">
                <IconSearch size={14} className="memory-search-icon" />
                <input
                  type="search"
                  aria-label="Tìm trong ký ức"
                  className="settings-input memory-search-input"
                  placeholder="Tìm trong ký ức…"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                />
              </div>

              <select
                aria-label="Lọc theo trạng thái"
                className="settings-select memory-status-select"
                value={statusFilter}
                onChange={(e) => onStatusFilterChange(e.target.value as M4MemoryStatus | 'all')}
              >
                <option value="all">Tất cả trạng thái</option>
                <option value="active">Hoạt động</option>
                <option value="low_confidence">Tin cậy thấp</option>
                <option value="conflict">Xung đột</option>
                <option value="superseded">Đã thay thế</option>
                <option value="deleted">Đã xóa</option>
              </select>
            </div>
          </div>

          <div className="memory-cards-section">
            <div className="settings-section-head">
              <h3 className="settings-section-title">Danh sách ký ức ({filteredMemories.length})</h3>
              {isLoading && <span className="preview-tag">Đang đồng bộ…</span>}
            </div>

            {filteredMemories.length === 0 ? (
              <div className="journal-empty">
                {isLoading
                  ? 'Đang tải danh sách ký ức…'
                  : 'Chưa có ký ức nào phù hợp bộ lọc hiện tại.'}
              </div>
            ) : (
              <div className="memory-cards-grid-2col">
                {filteredMemories.map((item) => {
                  const isEditing = editingId === item.id;
                  const isUserOwned = item.updated_by === 'user';
                  return (
                    <article
                      key={item.id}
                      className={`memory-card memory-card--${item.status}`}
                    >
                      <div className="memory-card-top">
                        <div className="memory-badges">
                          <span className="capability-tag">
                            {MEMORY_TYPE_LABELS[item.memory_type]}
                          </span>
                          {item.status !== 'active' && (
                            <span className={`memory-status-pill memory-status-pill--${item.status}`}>
                              {MEMORY_STATUS_LABELS[item.status]}
                            </span>
                          )}
                        </div>
                        <span className="memory-meta-pill">
                          {getImportanceLabel(item.importance)}
                        </span>
                      </div>

                      {isEditing ? (
                        <div className="memory-edit-box">
                          <textarea
                            aria-label="Chỉnh sửa nội dung ký ức"
                            className="settings-input memory-textarea"
                            rows={2}
                            value={editContent}
                            onChange={(e) => setEditContent(e.target.value)}
                          />
                          <div className="memory-edit-controls">
                            <div
                              className="memory-importance-group"
                              role="radiogroup"
                              aria-label="Chỉnh sửa độ quan trọng"
                            >
                              {IMPORTANCE_LEVELS.map((level) => {
                                const isSelected =
                                  getNearestImportanceValue(editImportance) === level.value;
                                return (
                                  <button
                                    key={level.id}
                                    type="button"
                                    role="radio"
                                    aria-checked={isSelected}
                                    className={`memory-importance-btn ${isSelected ? 'is-active' : ''}`}
                                    onClick={() => setEditImportance(level.value)}
                                  >
                                    {level.label}
                                  </button>
                                );
                              })}
                            </div>
                            <div className="memory-card-actions">
                              <button
                                type="button"
                                className="settings-primary-btn"
                                disabled={isSaving || !editContent.trim()}
                                onClick={() => {
                                  void saveEdit(item.id);
                                }}
                              >
                                Lưu
                              </button>
                              <button
                                type="button"
                                className="overlay-btn-secondary"
                                disabled={isSaving}
                                onClick={cancelEdit}
                              >
                                Hủy
                              </button>
                            </div>
                          </div>
                        </div>
                      ) : (
                        <>
                          <p className="memory-card-content memory-card-content--clean">
                            {item.content}
                          </p>
                          <div className="memory-card-footer">
                            <span className="memory-card-meta">
                              {isUserOwned ? 'Bạn tự thêm' : 'Ghi nhớ tự động'} ·{' '}
                              {formatTimestamp(item.updated_at)}
                            </span>
                            <div className="memory-card-actions">
                              <button
                                type="button"
                                className="overlay-btn-secondary"
                                disabled={isSaving}
                                onClick={() => beginEdit(item)}
                              >
                                Sửa
                              </button>
                              <button
                                type="button"
                                className="btn-glass-danger"
                                disabled={isSaving || item.status === 'deleted'}
                                onClick={() => {
                                  void onDeleteMemory(item.id);
                                }}
                              >
                                Xóa
                              </button>
                            </div>
                          </div>
                        </>
                      )}
                    </article>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        <div className="bh-memory-right">
          <div className="memory-hud-summary" aria-label="Tóm tắt Hồ sơ Quan hệ">
            <div className="bh-mem-stat-row">
              <div className="bh-mem-stat-item">
                <strong>{totalTurns}</strong>
                <span>trò chuyện</span>
              </div>
              <div className="bh-mem-stat-item">
                <strong>{memories.filter((item) => item.status === 'active').length}</strong>
                <span>điều nhớ</span>
              </div>
            </div>
            <div className="memory-bond-stats">
              <div className="bond-row">
                <span>Bond Lv.{bondLevel}</span>
                <span className="bond-percent">{bondXp}%</span>
              </div>
              <div
                className="bond-track"
                role="progressbar"
                aria-label="Điểm thân thiết"
                aria-valuenow={bondXp}
                aria-valuemin={0}
                aria-valuemax={100}
              >
                <div className="bond-fill" style={{ width: `${bondXp}%` }} />
              </div>
              <span className="memory-turns-count">{totalTurns} lượt trò chuyện</span>
            </div>

            <div className="memory-topics-group">
              <span className="meta-label">Chủ đề yêu thích</span>
              {preferredTopics.length > 0 ? (
                <div className="memory-topics-chips">
                  {preferredTopics.map((topic) => (
                    <span key={topic} className="memory-topic-chip">
                      {topic}
                    </span>
                  ))}
                </div>
              ) : (
                <span className="memory-topics-empty">Chưa có chủ đề nổi bật</span>
              )}
            </div>
          </div>

          <div className="settings-advanced-wrap">
            <button
              type="button"
              className="settings-advanced-toggle"
              aria-expanded={changelogOpen}
              onClick={() => setChangelogOpen((prev) => !prev)}
            >
              <span className="settings-advanced-toggle-left">
                <IconClock size={15} />
                <span>Lịch sử chỉnh sửa &amp; Hoàn tác ({changelog.length})</span>
              </span>
              {changelogOpen ? <IconChevronDown size={15} /> : <IconChevronRight size={15} />}
            </button>

            {changelogOpen && (
              <div className="settings-advanced-body">
                {changelog.length === 0 ? (
                  <div className="journal-empty">Chưa có lịch sử chỉnh sửa ký ức.</div>
                ) : (
                  <div className="memory-changelog-list">
                    {changelog.map((entry) => (
                      <div key={entry.log_id} className="memory-changelog-item">
                        <div className="memory-changelog-info">
                          <span className="memory-changelog-action">
                            {formatChangelogAction(entry.action)} · {formatChangelogActor(entry.actor)}
                          </span>
                          <span className="memory-changelog-reason">
                            {formatChangelogReason(entry.reason)} · {formatTimestamp(entry.created_at)}
                          </span>
                        </div>
                        <button
                          type="button"
                          className="overlay-btn-secondary"
                          disabled={isSaving}
                          onClick={() => {
                            void onUndoChange(entry.log_id);
                          }}
                        >
                          Hoàn tác
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
};
