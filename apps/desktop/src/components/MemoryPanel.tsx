import React, { useEffect, useState } from 'react';
import type { CreateMemoryInput } from '../hooks/useMemories';
import type {
  M4MemoryStatus,
  M4MemoryType,
  MemoryChangeLogPublic,
  MemoryPublic,
  RelationshipProfilePublic,
  UpdateMemoryRequest,
} from '../lib/types';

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

const MEMORY_STATUS_LABELS: Record<M4MemoryStatus, string> = {
  active: 'Hoạt động',
  low_confidence: 'Tin cậy thấp',
  conflict: 'Xung đột',
  superseded: 'Đã thay thế',
  deleted: 'Đã xóa',
};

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
  const [newKey, setNewKey] = useState('');

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editContent, setEditContent] = useState('');
  const [editImportance, setEditImportance] = useState<number>(0.7);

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

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const ok = await onCreateMemory({
      memory_type: newType,
      content: newContent,
      importance: newImportance,
      memory_key: newKey.trim() || null,
    });
    if (ok) {
      setNewContent('');
      setNewKey('');
      setNewImportance(0.7);
    }
  };

  const beginEdit = (item: MemoryPublic) => {
    setEditingId(item.id);
    setEditContent(item.content);
    setEditImportance(item.importance);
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
          <span className="panel-eyebrow">
            Milestone M4 · Automatic Memory &amp; Relationship Profile
          </span>
          <h2 className="panel-heading">Ký ức &amp; Hồ sơ Quan hệ</h2>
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
            className="btn-glass-subtle"
            disabled={isSaving}
            onClick={() => {
              void onExportJson();
            }}
          >
            Xuất JSON
          </button>
          <button type="button" className="overlay-btn" onClick={onBackToStage}>
            Quay lại Sân khấu
          </button>
        </div>
      </div>

      <div className="memory-hud-summary" aria-label="Tóm tắt Hồ sơ Quan hệ">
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

      {errorMessage && (
        <div className="settings-alert settings-alert-error" role="alert">
          {errorMessage}
        </div>
      )}

      {feedbackMessage && (
        <div className="settings-alert settings-alert-success" role="status">
          {feedbackMessage}
        </div>
      )}

      <form
        className="settings-section memory-form-section"
        onSubmit={(e) => {
          void handleCreateSubmit(e);
        }}
      >
        <div className="settings-section-head">
          <h3 className="settings-section-title">Thêm ký ức thủ công</h3>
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
              <option value="preference">Sở thích (preference)</option>
              <option value="fact">Thông tin (fact)</option>
              <option value="goal">Mục tiêu (goal)</option>
              <option value="routine">Thói quen (routine)</option>
              <option value="relationship">Quan hệ (relationship)</option>
            </select>
          </label>

          <label className="settings-field">
            <span className="settings-field-label">Độ quan trọng (0.1 – 1.0)</span>
            <input
              type="number"
              aria-label="Độ quan trọng"
              className="settings-input"
              min={0.1}
              max={1}
              step={0.1}
              value={newImportance}
              onChange={(e) => {
                const parsed = Number(e.target.value);
                if (!Number.isNaN(parsed)) {
                  setNewImportance(Math.max(0.1, Math.min(1, parsed)));
                }
              }}
            />
          </label>

          <label className="settings-field memory-form-span-2">
            <span className="settings-field-label">Khóa ký ức (tùy chọn)</span>
            <input
              type="text"
              aria-label="Khóa ký ức (tùy chọn)"
              className="settings-input"
              placeholder="Ví dụ: favorite_drink"
              value={newKey}
              onChange={(e) => setNewKey(e.target.value)}
            />
          </label>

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

      <div className="memory-filter-bar" aria-label="Bộ lọc ký ức">
        <label className="settings-field">
          <span className="settings-field-label">Trạng thái</span>
          <select
            aria-label="Lọc theo trạng thái"
            className="settings-select"
            value={statusFilter}
            onChange={(e) => onStatusFilterChange(e.target.value as M4MemoryStatus | 'all')}
          >
            <option value="all">Tất cả</option>
            <option value="active">Hoạt động (active)</option>
            <option value="low_confidence">Tin cậy thấp (low_confidence)</option>
            <option value="conflict">Xung đột (conflict)</option>
            <option value="superseded">Đã thay thế (superseded)</option>
            <option value="deleted">Đã xóa (deleted)</option>
          </select>
        </label>

        <label className="settings-field">
          <span className="settings-field-label">Loại</span>
          <select
            aria-label="Lọc theo loại"
            className="settings-select"
            value={typeFilter}
            onChange={(e) => onTypeFilterChange(e.target.value as M4MemoryType | 'all')}
          >
            <option value="all">Tất cả</option>
            <option value="preference">Sở thích (preference)</option>
            <option value="fact">Thông tin (fact)</option>
            <option value="goal">Mục tiêu (goal)</option>
            <option value="routine">Thói quen (routine)</option>
            <option value="relationship">Quan hệ (relationship)</option>
          </select>
        </label>
      </div>

      <div className="memory-cards-section">
        <div className="settings-section-head">
          <h3 className="settings-section-title">Danh sách ký ức ({memories.length})</h3>
          {isLoading && <span className="preview-tag">Đang đồng bộ…</span>}
        </div>

        {memories.length === 0 ? (
          <div className="journal-empty">
            {isLoading
              ? 'Đang tải danh sách ký ức…'
              : 'Chưa có ký ức nào phù hợp bộ lọc hiện tại.'}
          </div>
        ) : (
          <div className="memory-cards-list">
            {memories.map((item) => {
              const isEditing = editingId === item.id;
              const isUserOwned = item.updated_by === 'user';
              return (
                <article
                  key={item.id}
                  className={`memory-card memory-card--${item.status}`}
                >
                  <div className="memory-badges">
                    <span className="capability-tag">
                      {MEMORY_TYPE_LABELS[item.memory_type]} · {item.memory_type}
                    </span>
                    <span className={`memory-status-pill memory-status-pill--${item.status}`}>
                      {MEMORY_STATUS_LABELS[item.status]} ({item.status})
                    </span>
                    <span className="memory-meta-pill">
                      Tin cậy {Math.round(item.confidence * 100)}%
                    </span>
                    <span className="memory-meta-pill">
                      Quan trọng {item.importance.toFixed(1)}
                    </span>
                    <span className="memory-source-pill">
                      {isUserOwned ? 'Người dùng' : 'Tự động'}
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
                        <label className="memory-inline-importance">
                          <span className="settings-field-label">Độ quan trọng</span>
                          <input
                            type="number"
                            aria-label="Chỉnh sửa độ quan trọng"
                            className="settings-input memory-importance-input"
                            min={0.1}
                            max={1}
                            step={0.1}
                            value={editImportance}
                            onChange={(e) => {
                              const parsed = Number(e.target.value);
                              if (!Number.isNaN(parsed)) {
                                setEditImportance(Math.max(0.1, Math.min(1, parsed)));
                              }
                            }}
                          />
                        </label>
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
                            className="btn-glass-subtle"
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
                      <p className="memory-card-content">{item.content}</p>
                      <div className="memory-card-footer">
                        <span className="memory-card-meta">
                          Key: <code>{item.memory_key}</code> · v{item.version} ·{' '}
                          {formatTimestamp(item.updated_at)}
                        </span>
                        <div className="memory-card-actions">
                          <button
                            type="button"
                            className="btn-glass-subtle"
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

      <div className="settings-section">
        <div className="settings-section-head">
          <h3 className="settings-section-title">Lịch sử thay đổi (Change Log)</h3>
          <span className="preview-tag">{changelog.length} mục</span>
        </div>

        {changelog.length === 0 ? (
          <div className="journal-empty">Chưa có lịch sử thay đổi ký ức.</div>
        ) : (
          <div className="memory-changelog-list">
            {changelog.map((entry) => (
              <div key={entry.log_id} className="memory-changelog-item">
                <div className="memory-changelog-info">
                  <span className="memory-changelog-action">
                    {entry.action} · {entry.actor} · v{entry.version}
                  </span>
                  <span className="memory-changelog-reason">
                    Lý do: {entry.reason} · {formatTimestamp(entry.created_at)}
                  </span>
                </div>
                <button
                  type="button"
                  className="btn-glass-subtle"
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
    </section>
  );
};
