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
- **Milestone M1:** Đã hoàn thành bên dưới (BYOK Vault, Gemini LLM, Persona Miku, TTS tiếng Nhật Local/Cloud).
- **Milestone M2:** Push-to-Talk STT thật, Memory extraction chạy nền tự động, Relationship Profile & Memory Dashboard thật.
- **Tương lai (chỉ làm khi Owner duyệt riêng):** `managed_gateway` server/account/billing, Live2D, multi-character pack workflow.

---

## 6. Cấu hình & Vận hành Milestone M1 trên Windows 11 (Gemini BYOK + GPT-SoVITS Local TTS)

### A. Cấu hình Google Gemini (LLM · BYOK Direct)
1. Lấy API Key chính thức tại [Google AI Studio](https://aistudio.google.com/apikey).
2. Mở ứng dụng, vào tab **Cài đặt**, chọn chế độ **`BYOK Direct (Tự dùng API Key)`**, tick xác nhận khung minh bạch dữ liệu & chi phí (ADR-012), dán API key và bấm **`Lưu & Kiểm tra kết nối`**.
3. Khóa được lưu an toàn vào **Windows Credential Manager (`WinVaultKeyring`)** (tuyệt đối không lưu ra SQLite, `.env`, hay `localStorage`).

### B. Cấu hình Giọng nói Tiếng Nhật (TTS · `ja-JP`)
M1 hỗ trợ phối trộn độc lập **LLM = BYOK Direct** với một trong hai ổ cắm TTS:
- **Lựa chọn 1 — Local GPU (`GPT-SoVITS` trên loopback, miễn phí & riêng tư):**
  1. Khởi chạy server `GPT-SoVITS` cục bộ trên Windows tại `http://127.0.0.1:9880` (ví dụ `python api_v2.py -a 127.0.0.1 -p 9880`).
  2. Trong tab **Cài đặt → Cấu hình Giọng nói (TTS)**, bật **`Bật giọng nói tiếng Nhật (TTS)`**, chọn **`Local GPU (GPT-SoVITS)`**.
  3. Nhập đường dẫn file `.wav` mẫu trên máy cá nhân (`ref_audio_path`) và câu thoại mẫu tiếng Nhật (`prompt_text`), rồi bấm **`Lưu & Kiểm tra kết nối Local TTS`**.
- **Lựa chọn 2 — Cloud TTS (BYOK, dành cho máy không có GPU):**
  1. Chọn **`Cloud TTS (BYOK)`**, chọn nhà cung cấp (`OpenAI TTS` / `Fish Audio` / `Google Gemini TTS`), tick xác nhận minh bạch, nhập API Key TTS và bấm **`Lưu & Kiểm tra Cloud TTS`**.

### C. Nguyên tắc Phát Âm thanh & Ngôn ngữ (ADR-003 / ADR-008)
- **Single-Owner Audio Playback:** Chỉ **Cửa sổ Chính (Main Window)** tải audio từ `GET /api/v1/audio/{audio_id}` và phát ra loa; **Character Overlay** tuyệt đối không phát âm thanh để tránh dội 2 tiếng.
- **Japanese-First Speech:** Chỉ lời thoại tiếng Nhật (`ja-JP`) được đưa vào TTS; phụ đề Tiếng Việt (`vi-VN`) chỉ hiển thị trên UI/Overlay.
- Nếu server TTS chưa bật, lượt chat chữ vẫn hoàn tất bình thường và chỉ hiện cảnh báo nhẹ (NFR-05).

---

## 7. Trạng thái hoàn thành Milestone M1 — Companion Core (BYOK + Persona + TTS)

| Hạng mục M1 | Trạng thái | Ghi chú kiểm chứng |
|---|---|---|
| **1.1** BYOK OS Credential Vault & Settings UI | Hoàn thành | `OSKeyringCredentialStore` fail-closed (`WinVaultKeyring`), SQLite V2 `provider_profiles`, SSRF guard, `/api/v1/providers/*`, log redaction. |
| **1.2** Gemini LLM Adapter, Persona Miku & Live Chat | Hoàn thành | `GeminiLLMProvider` (`x-goog-api-key`), `ByokDirectStrategy`, `PromptComposer` (`persona.yaml`), `ConversationOrchestrator`, WS `user.text.submit`, REST `/conversations`, Journal UI + Overlay VI sync. |
| **1.3** Japanese TTS (`GPT-SoVITS` + `Cloud TTS`) & Single-Owner Audio | Hoàn thành | Loopback-locked `LocalGPTSoVitsTTSProvider`, `CloudTTSProvider`, `LocalAccessStrategy`, `EphemeralAudioStore`, `GET /api/v1/audio/{audio_id}`, Main-only playback + speaking waveform. |

---

## 8. Giao tiếp Giọng nói Rảnh tay (Milestone M2 — Voice I/O)

### A. Chế độ Rảnh tay (Hands-Free VAD), Barge-in & Chống vọng loa
- Bấm **`Rảnh tay: BẬT`** ngay trên thanh nhập liệu để Miku lắng nghe liên tục không cần bấm giữ nút (tự lọc tiếng gõ phím/thở ngắn `< 300ms`, tự ngắt câu sau `750ms` im lặng).
- **Cắt lời tức thì (Barge-in):** Khi Miku đang đọc hoặc đang xử lý, chỉ cần bạn nói xen vào, Main Window sẽ lập tức dừng phát âm thanh, hủy hàng đợi audio, xóa sạch blob RAM và gửi `user.turn.cancel` để hủy các câu TTS còn lại ở backend.
- **Chống vọng loa (Echo Guard):** Mặc định nâng ngưỡng VAD lên `2.2x` khi Miku đang nói; có thêm công tắc **`Chống vọng loa`** tạm ngưng thu VAD trong lúc Miku nói + `250ms` nhả tiếng khi dùng loa ngoài lớn.
- **Báo cáo độ trễ NFR-03:** Nhãn gọn `STT · LLM · TTS` hiển thị ngay cạnh trạng thái hội thoại.

### B. Cài đặt tùy chọn Local STT (`faster-whisper` Offline)
Mặc định Project AIC dùng luôn **Google Gemini Audio STT (BYOK)** từ API Key đã lưu. Nếu muốn nhận diện giọng nói hoàn toàn offline trên CPU/GPU máy bạn:
```powershell
cd "d:\Project AIC\backend"
uv sync --extra stt-local
```
Sau đó mở tab **Cài đặt → Nhận diện Giọng nói (STT)**, chọn **Local (faster-whisper Offline)** (`tiny` / `base` / `small`, `auto` / `cpu` / `cuda`) và bấm **Kiểm tra Local STT**.

### C. Bảng trạng thái hoàn thành Milestone M2 — Voice I/O

| Hạng mục M2 | Trạng thái | Ghi chú kiểm chứng |
|---|---|---|
| **2.1** Hands-Free VAD, Barge-in & Gemini Audio STT (BYOK) | Hoàn thành | `GeminiSTTProvider` (`x-goog-api-key`, 10 MB/60s cap), `POST /voice-turn` RAM-only, Web Audio `VoiceActivityDetector` + Barge-in `user.turn.cancel`. |
| **2.2** Sentence-Level Streaming TTS, Audio Queue & NFR-03 Latency | Hoàn thành | `split_japanese_sentences`, phát từng câu `tts.audio.chunk`, `AudioQueuePlayer` Single-Owner, Echo Guard (`2.2x` + `250ms` release), latency pill. |
| **2.3** Local `faster-whisper` STT (Opt-in) & Laptop Responsive UI | Hoàn thành | Optional extra `stt-local`, `LocalWhisperSTTProvider` lazy-load + `asyncio.to_thread` + idle eviction, `LocalAccessStrategy` STT, STT Settings UI + responsive stage `680px–800px`. |

---

## 9. Biểu cảm Sân khấu & Nâng cấp Ảnh Anime AI (Milestone M3 — Expressive Visuals)

### A. Nâng cấp ảnh nhân vật Placeholder thành Ảnh Anime tách nền (IS-Net DirectML / CPU)
1. Mở tab **Nhân vật** ở thanh điều hướng bên trái.
2. Tại mục **Nâng cấp Ảnh Anime AI (IS-Net · 1024×1536)**, giữ tick **`Tự động tách nền AI (IS-Net)`** (mặc định bật).
3. Bấm **`Tải ảnh anime (AI tự tách nền)`** ở từng biểu cảm (`Bình tĩnh`, `Vui vẻ`, `Ngại ngùng`, `Giận dỗi`, `An ủi`) để chọn ảnh PNG/JPG/WebP từ máy, hoặc bấm **`Tự tìm ảnh biểu cảm`** để tìm ảnh an toàn qua pipeline.
4. Ảnh được kiểm tra an toàn qua `ImageSanitizer`, tách nền bằng `IS-Net DirectML` (hoặc CPU / fallback nếu chưa có weights `isnet-anime.onnx`), chuẩn hóa căn chân giữa `1024×1536` WebP và lưu vào `data/characters/{character_id}/custom_assets/` (đã gitignore, không ghi đè file core trong Git). Cả **Main Window & Overlay** tự động đổi sang ảnh mới ngay lập tức; có thể bấm **`Xóa ảnh custom`** bất cứ lúc nào để quay về mặc định.

### B. Đổi Cảnh nền Sân khấu (`VisualState.scene`)
- Chọn nhanh 1 trong 3 cảnh nền ngay trên **Floating Right HUD** hoặc tab **Nhân vật**: `Đêm Anh Đào` (`default`), `Góc Học Tập Đêm` (`cozy_study`), `Hoàng Hôn Ấm` (`sunset_warm`). Cảnh nền chỉ áp dụng trên Main Window; **Character Overlay** vẫn giữ trong suốt 100%.

### C. Bảng trạng thái hoàn thành Milestone M3 — Expressive Visuals

| Hạng mục M3 | Trạng thái | Ghi chú kiểm chứng |
|---|---|---|
| **3.1** `EmotionVisualEngine`, Crossfade, Overlay Auto-Fade & `Nhân vật` Tab | Hoàn thành | `EmotionVisualEngine` allowlist effects + `220..350ms` crossfade, `AnimatedCharacterSprite` 2 lớp + `.miku-breathe`, Overlay auto-fade `5s..12s`, `CharactersPanel` thật. |
| **3.2** AI Anime Asset Import (`IS-Net DirectML`/CPU), Auto-Discover & Scenes | Hoàn thành | `CustomAssetStore` runtime overlay (`priority=200`), `POST /assets/import`, `POST /assets/auto-discover`, `DELETE /assets/custom/{id}`, 3 Scene presets trên Main Window. |

---

## 10. Ký ức Tự động & Hồ sơ Quan hệ (Milestone M4 — Automatic Memory & Relationship Profile)

### A. Cơ chế Ghi nhớ Nền & Bộ lọc An toàn Zero-Echo
- Sau mỗi lượt hội thoại hoàn tất (`turn.completed`), backend tự động trích xuất ký ức dài hạn (`preference`, `fact`, `goal`, `routine`, `relationship`), cập nhật độ tin cậy/xung đột và cộng điểm thân thiết (`bond_level`, `bond_xp`, `total_turns`, `preferred_topics`) vào SQLite.
- `SensitivityFilter` chặn lưu và chặn xuất mọi thông tin nhạy cảm (API key, session token, mật khẩu/PIN/OTP, thẻ thanh toán, số định danh, tài khoản ngân hàng, đặc điểm nhạy cảm) theo cơ chế zero-echo (không lặp lại chuỗi nhạy cảm trong thông báo lỗi).

### B. Tab "Ký ức" & Live Relationship HUD
- **Floating Right HUD:** Hiển thị trực tiếp `Bond Lv.{bond_level}`, thanh tiến độ `bond_xp%` và top ký ức `active` mới nhất từ SQLite (tự làm mới sau mỗi lượt chat hoặc thao tác trong tab Ký ức).
- **Tab Ký ức (`MemoryPanel`):** Cho phép bật/tắt ghi nhớ tự động (`PATCH /api/v1/memories/settings`), thêm ký ức thủ công, lọc theo trạng thái/loại, sửa inline, xóa mềm, hoàn tác từ Change Log (`POST /api/v1/memories/undo/{log_id}`), và xuất dữ liệu JSON an toàn (`GET /api/v1/memories/export`).

### C. Bảng trạng thái hoàn thành Milestone M4 — Automatic Memory & Relationship Profile

| Hạng mục M4 | Trạng thái | Ghi chú kiểm chứng |
|---|---|---|
| **4.1** Automatic Memory Engine, Sensitivity Filter & 8 `/api/v1/memories/*` APIs | Hoàn thành | `MemoryService`, `MemoryExtractor`, `SensitivityFilter` zero-echo, `RelationshipProfile` Bond Lv/XP, `memory_change_log` + Undo & Export an toàn. |
| **4.2** Memory Dashboard UI, Live Relationship HUD & M4 Closeout | Hoàn thành | `MemoryPanel` (CRUD, filter, inline edit, soft delete, undo, toggle, JSON export), live `FloatingRightHud`, auto-refresh sau `turn.completed`. |

---

## 11. Đồng hành Chủ động & Quản lý Lời nhắc (Milestone M5 — Proactive Companion)

### A. Cơ chế Policy Engine 7 bước (ADR-009 / NFR-21) & An toàn Opt-in
- Mặc định tính năng **Đồng hành chủ động đang TẮT (`enabled = false`)** theo nguyên tắc opt-in an toàn; người dùng chủ động bật và tùy chỉnh trong tab **Cài đặt → Đồng hành chủ động & Lời nhắc**.
- Mọi kích hoạt (`inactivity`, `reminder`, `bedtime`) đều đi qua `ProactivePolicyEngine` 7 bước **trước khi** sinh thoại và phát WebSocket `proactive.message`:
  1. Công tắc tổng (`enabled`)
  2. Công tắc theo loại (`inactivity_enabled`, `reminders_enabled`, `bedtime_enabled`)
  3. Trạng thái hoãn (`snoozed_until`)
  4. Khung Giờ yên tĩnh theo múi giờ IANA của người dùng (`quiet_hours_start` – `quiet_hours_end`)
  5. Chống trùng lặp (`dedupe_key`)
  6. Khoảng nghỉ giữa 2 lần nhắc (`cooldown_minutes`)
  7. Giới hạn tin nhắn chủ động mỗi ngày theo ngày địa phương (`max_messages_per_day`)
- `ProactiveScheduler` chạy nền an toàn (`asyncio.Task`, không sinh lời thoại khi bị policy chặn, chống log trùng lặp) và phát sự kiện `proactive.message` qua `SessionHub`.

### B. Giao diện Quản lý Lời nhắc, Thông báo Chủ động & Bất biến Overlay
- **Tab Cài đặt (`ProactivePanel`):** Cho phép bật/tắt công tắc tổng, 3 công tắc theo loại, cấu hình Giờ yên tĩnh, múi giờ IANA, giờ đi ngủ, cooldown, giới hạn ngày; thêm/hoàn tất/hoãn 15 phút/xóa lời nhắc; bấm **Kiểm tra kích hoạt ngay**; và xem lịch sử quyết định (`delivered` / `deferred` / `dropped`) kèm lý do tiếng Việt dễ hiểu.
- **Main Window (`App.tsx`):** Hiển thị dải thông báo kính mờ Velvet Sakura nhẹ nhàng phía trên sân khấu khi nhận `proactive.message` kèm các nút nhanh **Trả lời / Đã xem**, **Hoãn 15 phút**, và **Hoàn tất**, đồng thời đồng bộ biểu cảm & sprite nhân vật.
- **Character Overlay:** Giữ nguyên bất biến chỉ hiển thị sprite trong suốt + 1 dòng phụ đề tiếng Việt tự động ẩn (`auto-fade`), tuyệt đối không hiển thị hộp thoại hay nút bấm.

### C. Bảng trạng thái hoàn thành Milestone M5 — Proactive Companion

| Hạng mục M5 | Trạng thái | Ghi chú kiểm chứng |
|---|---|---|
| **5.1** Proactive Policy Engine, Reminders, Scheduler & 10 `/api/v1/proactive/*` APIs | Hoàn thành | SQLite V5 (`proactive_rules`, `reminders`, `proactive_events`), `ProactivePolicyEngine` 7-step guard, `ProactiveService` + `ProactiveScheduler`, `proactive.message` WS broadcast. |
| **5.2** Proactive Companion UI, Reminder Management, Live Delivery & M5 Closeout | Hoàn thành | 10 API client methods, `useProactive` + `useSidecarSession` `proactive.message` sync, `ProactivePanel` trong Settings, banner thông báo Main Window, Overlay VI-only invariant verified. |
