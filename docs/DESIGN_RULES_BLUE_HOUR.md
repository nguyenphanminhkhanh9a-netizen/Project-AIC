# Project AIC — Blue Hour v2 + Option A2 Design Rules (Single Source of Truth)

**Phiên bản:** 1.0 (Chốt bởi Project Owner)  
**Phạm vi:** Toàn bộ ứng dụng desktop `apps/desktop/src/` (Main Window & Character Overlay)

---

## 1. Hệ màu khóa cứng (Monochrome Blue Hour — 60 / 30 / 10)

Mọi component bắt buộc dùng CSS variables từ `apps/desktop/src/styles/tokens.css`. Cấm tự viết mã màu hex ngoài bảng này.

| Vai trò | Token | Giá trị | Mục đích |
|---|---|---|---|
| Nền bầu trời sâu | `--bh-sky-1` / `--bh-sky-2` / `--bh-sky-3` | `#070c16` / `#0f1b2e` / `#1d2c44` | Nền Sân khấu Giờ Xanh |
| Bề mặt khối Option A | `--bh-panel-bg` | `rgba(7, 11, 18, 0.72)` | Khối Trái, Khối Phải A2, Popover |
| Bề mặt mạnh (Chat/Page) | `--bh-surface-strong` | `rgba(7, 11, 18, 0.86)` | Khung Chat, Trang Ký ức / Nhân vật / Cài đặt |
| Bề mặt mục chọn | `--bh-active-bg` | `rgba(255, 255, 255, 0.08)` | Trạng thái active nhẹ nhàng |
| Đảo màu đơn sắc | `--bh-invert-bg` / `--bh-invert-ink` | `#eceff4` / `#080c14` | Nút hành động chính (Primary CTA) |
| Viền kẻ mảnh | `--bh-line` / `--bh-line-strong` | `rgba(236, 239, 244, 0.10)` / `0.22` | Phân tách vùng bằng đường kẻ `1px` |
| Chữ phân cấp | `--text-primary` / `--text-secondary` / `--text-muted` | `#eceff4` / `#b5becb` / `#8692a3` | Đạt tương phản WCAG AA trên cả nền tối lẫn nền động sáng |
| Chấm nhấn duy nhất | `--bh-accent-coral` | `#e9b7a8` | Chỉ dùng cho chấm mic tự động / nhịp thở / cảnh báo nhẹ |
| Trạng thái hệ thống | `--status-online` / `--status-warn` / `--status-error` | `#8fb3a0` / `#d9bc82` / `#d6938d` | Tông trầm, tuyệt đối không dùng xanh/đỏ neon |

---

## 2. Thang khoảng cách, Bo góc & Kiểu chữ

- **Spacing scale:** Chỉ dùng `4 / 8 / 12 / 16 / 24 / 32px`.
- **Border radius (nhất quán theo vai trò):**
  - `4px` (`--radius-sm`): ô nhập liệu, thẻ con, nút hành động gọn trong thanh điều khiển.
  - `8px` (`--radius-md`): khối lớn Phương án A (Khối Trái `152px`, Khối Phải A2 `204px`, thẻ nhân vật, thẻ nguồn AI, popover).
  - `999px` (`--radius-pill`): nút viên thuốc mảnh (mic tự động, dừng, CTA chính, bộ lọc chip) và công tắc tròn / chấm trạng thái.
- **Typography:**
  - Giao diện chính: `'Be Vietnam Pro'` (weight `300 / 400 / 500`, không bold quá nặng).
  - Tiêu đề trang & câu trích dẫn: `'Cormorant Garamond'` (serif mảnh, có dấu tiếng Việt).
  - Chỉ số / mã số (`01–04`, thời gian, số đếm): `'JetBrains Mono'`.
  - Tiếng Nhật: `'Shippori Mincho'`, ẩn mặc định trong Khung Chat và **chỉ hiện khi rê chuột / focus**.

---

## 3. Quy chuẩn bố cục Golden Screen (Phương án A2 + Blue Hour v2)

1. **Thanh trên cùng (`TopGlassHeader`):** Nổi trong suốt (`position: fixed`, `56px`, không thanh nền đặc chắn bầu trời), hiển thị tối giản bên trái (`● Đã kết nối · Nakano Miku · 21:44 · tuyết rơi nhẹ`) và liên kết chữ mảnh bên phải (`khung chat`, `Mở Sticker ▾`).
2. **Nền Giờ Xanh (`BlueHourSceneBackdrop` + `BlueHourSnowCanvas`):** Rừng thông hai tầng (`46` cây xa + `22` cây gần) vẽ nội tuyến bằng SVG xác định, vầng trăng mờ, sương chân trời và tuyết rơi nhẹ — không phụ thuộc URL dữ liệu ngoài, không bokeh/lấp lánh hồng.
3. **Khối Trái (`FloatingLeftDock` — Option A):** `152px`, `radius: 8px`, viền `1px`, **0 box-shadow**, đánh số `01–04` (`Sân khấu`, `Ký ức`, `Nhân vật`, `Cài đặt`), vạch đứng trắng `2px` bên trái mục chọn, chân khối có nút chuyển nhanh `Phim / Chat ›`.
4. **Khối Phải (`BlueHourRightPanel` — Option A2):** `204px`, `radius: 8px`, viền `1px`, **0 box-shadow**. **KHÔNG có 4 nút bấm Tâm trạng**. Chỉ gồm 2 ngăn ngăn cách bằng đường kẻ `1px`:
   - `Khung cảnh` (chọn nhanh 3 cảnh + thanh chỉnh đơn sắc mảnh **Lớp phủ bảo vệ nền sáng/động** 0–70%).
   - `Ký ức` (số ký ức đang nhớ, bấm mở tab Ký ức).
   - Tự ẩn khi mở Khung Chat hoặc khi bấm nút `Ẩn ›`.
5. **Sân khấu & Phụ đề (`StageSubtitleStrip`):** Phụ đề điện ảnh không viền nổi trực tiếp trên dải sương đáy (`bh-stage-bottom-fog`), kèm thanh nhập liệu đường kẻ đáy mảnh (`nói gì đó với miku…` + `Micro tự động` + `Dừng` + `↑`) khi ở chế độ Phim.
6. **Khung Chat (`MessengerChatPanel` + `ChatBubble`):** Hòa mượt cạnh phải với đường kẻ `1px`, tin nhắn kiểu biên tập không bong bóng hồng. Dòng tiếng Nhật `.chat-bubble-text-ja` **chỉ hiện khi rê chuột / focus** (vẫn giữ trong DOM cho accessibility & tests).
7. **Trang con (`Ký ức`, `Nhân vật`, `Cài đặt`):** Màn sương chuyển sắc toàn màn hình giữ bóng nhân vật mờ nhẹ bên trái, bố cục biên tập với đường kẻ mảnh `1px`, không hộp lồng hộp.

---

## 4. Danh sách DO NOT (Cấm kỵ Chống AI Slop)

- **CẤM** dùng `box-shadow` dày, viền phát sáng neon, gradient nền hồng/tím lòe loẹt (`#eb6f9e`, `#ff5c93`, bokeh hồng).
- **CẤM** bọc mọi nhóm thông tin nhỏ thành card lồng trong card — phải tách bằng khoảng thở và đường kẻ ngang `1px`.
- **CẤM** gắn icon trang trí vào các mục chữ trong thanh điều hướng Phương án A hoặc tiêu đề trang con.
- **CẤM** thêm subtitle dài dòng giải thích những gì người dùng đã thấy rõ; nút bấm tối đa 1–3 từ.
- **CẤM** đụng vào logic runtime (`useSidecarSession`, `useHandsFreeVoice`, `smartBargeIn`, `tauriBridge`, `backend/`).
- **CẤM** chạy animation tuyết khi `document.hidden === true` hoặc `prefers-reduced-motion: reduce`.
