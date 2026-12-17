export type ReleaseNoteBlock =
  | { type: 'heading'; text: string }
  | { type: 'list'; items: string[] }
  | { type: 'paragraph'; text: string };

/**
 * Lightweight, XSS-safe Markdown block parser (headings, bullet lists, paragraphs).
 * Never emits raw HTML; consumers render plain text inside React JSX elements.
 */
export function parseReleaseNotesMarkdown(markdown: string): ReleaseNoteBlock[] {
  const normalized = markdown.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalized.split('\n');
  const blocks: ReleaseNoteBlock[] = [];
  let pendingList: string[] = [];
  let pendingParagraph: string[] = [];

  const flushList = () => {
    if (pendingList.length > 0) {
      blocks.push({ type: 'list', items: pendingList });
      pendingList = [];
    }
  };

  const flushParagraph = () => {
    if (pendingParagraph.length > 0) {
      blocks.push({ type: 'paragraph', text: pendingParagraph.join(' ') });
      pendingParagraph = [];
    }
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      flushList();
      flushParagraph();
      continue;
    }

    const headingMatch = /^#{1,4}\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      flushList();
      flushParagraph();
      blocks.push({ type: 'heading', text: headingMatch[1].trim() });
      continue;
    }

    const bulletMatch = /^[-*]\s+(.+)$/.exec(trimmed);
    if (bulletMatch) {
      flushParagraph();
      pendingList.push(bulletMatch[1].trim());
      continue;
    }

    flushList();
    pendingParagraph.push(trimmed);
  }

  flushList();
  flushParagraph();
  return blocks;
}

export interface ReleaseNoteSectionGroup {
  title: string;
  items: string[];
}

export const CURRENT_VERSION_RELEASE_NOTES: ReleaseNoteSectionGroup[] = [
  {
    title: 'Tính năng mới',
    items: [
      'Hộp Nhạc Đồng Hành: nghe nhạc từ ổ cứng hoặc tệp tải lên với khối đĩa than xoay tròn trên sân khấu và nút thu gọn linh hoạt.',
      'Tự động phân loại tâm trạng sóng âm (Êm dịu, Trầm lắng, Thư giãn, Sôi động) và giảm nhẹ âm lượng nhạc nền khi Miku đang nói.',
      'Tích hợp nút Khởi động lại để cập nhật nổi bật cùng bảng chi tiết thay đổi ngay trong Cài đặt.',
    ],
  },
  {
    title: 'Cải thiện chất lượng',
    items: [
      'Chuyển tự động tên bài hát, nghệ sĩ và từ tiếng Anh sang Katakana tự nhiên để giọng Miku không bị đánh vần từng chữ cái.',
      'Hiểu tự nhiên các câu nhờ bật nhạc tiếng Việt có từ đệm lịch sự và bỏ qua hậu tố kỹ thuật khi đọc miệng.',
      'Căn chỉnh vị trí đĩa nhạc tự động né khung chat Messenger khi mở hoặc kéo co giãn.',
    ],
  },
  {
    title: 'Sửa lỗi & An toàn',
    items: [
      'Ngăn vòng lặp tải lại danh sách nhạc ở tab Nhân vật và bảo vệ ghi file đồng thời bằng khóa an toàn.',
      'Xác thực chữ ký số ed25519 khi cập nhật và hiển thị ghi chú phát hành an toàn bằng React JSX thuần.',
    ],
  },
];
