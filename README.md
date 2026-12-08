# Project AIC — Desktop AI Companion (v0.5 / Milestone M0)

**Baseline:** Windows 11 Desktop · Tauri 2 + React/TypeScript · Python/FastAPI Managed Sidecar · Main Window + Minimal Character Overlay  
**AI Runtime:** Cloud-first · BYOK (`byok_direct`) mặc định · AI Access Strategy extensible (`managed_gateway` disabled in M0) · Local inference tùy chọn  
**Default Companion:** Nakano Miku (`miku_nakano`), Japanese-first (`ja-JP`) output with bilingual (`ja-JP` / `vi-VN`) subtitles in Main Window and Vietnamese-only transparent subtitle in Character Overlay.

---

## 1. Cấu trúc Repository & Tài liệu chuẩn v0.5

| Đường dẫn | Vai trò |
|---|---|
| `apps/desktop/` | Tauri 2 + React + TypeScript + Vite desktop shell (Main Window & Minimal Character Overlay) |
| `apps/desktop/src-tauri/` | Rust managed sidecar lifecycle, single-backend guard, IPC & dual-window controls |
| `backend/` | Python/FastAPI local loopback (`127.0.0.1`) sidecar, SQLite, Domain/ADR-014, Asset Pipeline & `SessionHub` |
| `docs/AIC_SRS_v0.5.md` | Đặc tả yêu cầu sản phẩm v0.5 |
| `docs/AIC_ARCHITECTURE_v0.5.md` | Kiến trúc hệ thống, AI Access Router (ADR-014), Credential & Privacy boundaries |
| `docs/AGENT_GITHUB_WORKFLOW_v0.5.md` | Quy trình Git/GitHub, Branch, PR, CI và kiểm duyệt |
| `CODE_REVIEW_POLICY.md` | Chính sách 13 nguyên tắc review kỹ thuật và 6 trạng thái Review Gate |

---

## 2. Yêu cầu môi trường trên Windows 11

1. **Python 3.12+** và **`uv`** (quản lý virtualenv & lockfile cho `backend/`).
2. **Node.js 20+** và **`npm`** (quản lý frontend tại `apps/desktop/`).
3. **Rust & Cargo** (`rustup`, toolchain `stable-x86_64-pc-windows-msvc`).
4. **Visual Studio 2022 C++ Build Tools** (chọn workload *Desktop development with C++*, bắt buộc để `link.exe` biên dịch ứng dụng Tauri 2 trên Windows) và **Microsoft Edge WebView2 Runtime** (có sẵn trên Windows 11).

---

## 3. Hướng dẫn cài đặt & chạy trên Windows PowerShell

### 3.1. Cài đặt dependencies
```powershell
# 1. Cài đặt Python backend dependencies (CPU & dev)
cd backend
uv sync --locked --extra dev --extra cpu
cd ..

# 2. Cài đặt Frontend dependencies
cd apps/desktop
npm ci
cd ..\..
```

### 3.2. Chạy ứng dụng Desktop đầy đủ (Tauri tự bật Python sidecar)
```powershell
cd apps/desktop
npm run tauri dev
```
- **Main Window:** Giao diện *Velvet Sakura Dark (Companion Stage)* mở tự động, Rust tự sinh `AIC_SESSION_TOKEN` trong RAM và khởi chạy `python -m app.cli --host 127.0.0.1 --port 0`.
- **Character Overlay:** Bấm **`Mở Overlay`** trên thanh header của Main Window để mở/ẩn cửa sổ nhân vật trong suốt (chỉ hiển thị sprite + 1 dòng phụ đề Tiếng Việt). Dùng nút **`Ghim: BẬT/TẮT`** và **`Xuyên chuột: TẮT/BẬT`** (mặc định **TẮT**) ngay trên Main Window để không bao giờ bị kẹt click-through. Chuột phải vào nhân vật trên Overlay để mở menu nhanh (`Mở Cửa sổ Chính`, `Bật/Tắt Ghim trên cùng`, `Ẩn Overlay`).

### 3.3. Chạy kiểm thử toàn bộ (Windows PowerShell)
```powershell
# Backend lint, typecheck & pytest
cd backend
uv run ruff check .
uv run mypy app tests
uv run pytest -q
cd ..

# Frontend typecheck, lint, unit/component tests & build
cd apps/desktop
npm run typecheck
npm run lint
npm test
npm run build
cd ..

# Rust sidecar & Tauri checks (yêu cầu đã cài Visual Studio C++ Build Tools)
cd apps/desktop/src-tauri
cargo check
cargo test
cd ..\..\..
```

### 3.4. Chạy thử Python sidecar độc lập (debug)
```powershell
cd backend
$env:AIC_SESSION_TOKEN = "dev-local-session-token-change-me"
uv run python -m app.cli --host 127.0.0.1 --port 0
```

---

## 4. Xử lý sự cố thường gặp (Troubleshooting)

- **Lỗi `error: linker 'link.exe' not found` khi chạy `cargo check` / `npm run tauri dev`:**
  Máy chưa cài Visual Studio C++ Build Tools. Cài `Microsoft.VisualStudio.2022.BuildTools` (workload *Desktop development with C++*), mở lại PowerShell mới và chạy lại.
- **Sidecar báo lỗi không tìm thấy Python `.venv`:**
  Chạy `cd backend; uv sync --locked --extra dev --extra cpu` để tạo `backend/.venv/Scripts/python.exe`.
- **Kiểm tra không còn tiến trình Python mồ côi sau khi tắt app:**
  Đóng Main Window sẽ tự tắt cả Overlay và dừng cây tiến trình Python sidecar. Có thể kiểm tra nhanh trong PowerShell:
  ```powershell
  Get-CimInstance Win32_Process -Filter "Name='python.exe'" | Select-Object ProcessId, CommandLine
  ```
- **Overlay không kéo thả hoặc không chuột phải được:**
  Kiểm tra công tắc `Xuyên chuột` trên thanh header của Main Window đang ở trạng thái **`Xuyên chuột: TẮT`**.

---

## 5. Trạng thái hoàn thành Milestone M0 — Foundation

| Hạng mục M0 | Trạng thái | Ghi chú kiểm chứng |
|---|---|---|
| **0.1** Domain Contracts & ADR-014 AI Access Router | Hoàn thành | Đã test offline (`backend/tests/`), `managed_gateway` disabled đúng chuẩn M0. |
| **0.2** FastAPI Health, Loopback & Auth Security | Hoàn thành | `127.0.0.1` loopback-only, `X-AIC-Session-Token` + CORS Tauri origins. |
| **0.3** SQLite Foundation & Versioned Migrations | Hoàn thành | Runtime DB trong `data/` (đã gitignore), CRUD conversations/messages pass. |
| **0.4** Character Pack Loader & Nakano Miku Core Pack | Hoàn thành | 5 core `.webp` sprites + `manifest.json`, path-traversal guard & fallback. |
| **0.5A / 0.5B** Asset Pipeline, IS-Net ONNX CPU & DirectML | Hoàn thành | Pipeline sanitize + tách nền an toàn (SSRF/decompression bomb tests). |
| **0.6** WebSocket `SessionHub`, `/config`, `/characters`, CLI | Hoàn thành | First-frame `auth` handshake, `visual.state` broadcast, `1001` drain. |
| **0.7** Tauri 2 Shell, Sidecar Lifecycle & Main Window UI | Hoàn thành | Frontend & Backend chạy thật trên Win 11; Rust `cargo check`/`cargo test` verified trên CI `windows-latest` (máy local thiếu MSVC `link.exe`). |
| **0.8** Minimal Character Overlay, Dual-Window Sync & README | Hoàn thành | 1 backend duy nhất, Overlay trong suốt (sprite + phụ đề VI), click-through mặc định TẮT; verify qua unit/component tests + CI `windows-latest`. |

### Ngoài phạm vi M0 (Roadmap M1+)
- **Milestone M1:** Hội thoại LLM BYOK thật, lưu API key vào Windows Credential Vault, Push-to-Talk STT/TTS thật, Nhật ký hội thoại thật.
- **Milestone M2:** Memory extraction chạy nền tự động, Relationship Profile & Memory Dashboard thật.
- **Tương lai (chỉ làm khi Owner duyệt riêng):** `managed_gateway` server/account/billing, Live2D, multi-character pack workflow.
