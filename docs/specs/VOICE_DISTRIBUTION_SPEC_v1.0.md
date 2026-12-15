# PROJECT AIC — ĐẶC TẢ PHÂN PHỐI GIỌNG NÓI THƯƠNG MẠI (VOICE DISTRIBUTION SPEC v1.0 / ADR-015)

- **Trạng thái:** Approved Blueprint — Sẵn sàng giao AI Agent triển khai ở giai đoạn đóng gói phát hành (`v1.0 Commercial Release`)
- **Mục tiêu:** Quy chuẩn hóa kiến trúc phân phối giọng nói 3 tầng cho bản cài `.exe`/`.msi` thương mại của **Project AIC** — vừa chạy tức thì trên 80% máy tính văn phòng không có GPU, vừa giữ cổng mở rộng cao cấp cho người dùng có card NVIDIA RTX, vừa an toàn tuyệt đối về bản quyền thương mại.
- **Tài liệu liên quan:**
  - `docs/AIC_ARCHITECTURE_v0.5.md` (ADR-003, ADR-004, ADR-007, ADR-014, **ADR-015**)
  - `docs/RELEASE_CHECKLIST_v0.5.md` (Mục 2 & Mục 3)
  - `docs/guides/onnx_voice_pack_guide.md`
  - `CODE_REVIEW_POLICY.md` & `AGENTS.md`

---

## 1. Tổng quan Kiến trúc Giọng nói Thương mại 3 Tầng (ADR-015)

Thay vì ép mọi người dùng tải bộ cài 6–8 GB hoặc bắt người dùng phổ thông mở dòng lệnh, Project AIC phân phối theo **3 tầng độc lập** phù hợp cấu hình phần cứng từng khách hàng:

```mermaid
flowchart TD
    Installer["Bộ cài Project AIC (.exe / .msi, ~50–80 MB, không chứa trọng số)"] --> Onboarding["Mở app lần đầu (Onboarding)"]
    Onboarding --> Tier1["Tầng 1: ONNX Nhẹ máy (Mặc định · 80% PC thường)"]
    Onboarding --> Tier2["Tầng 2: Cloud TTS (BYOK / Pro Gateway)"]
    Onboarding --> Tier3["Tầng 3: GPT-SoVITS Cao cấp (BYOV · Máy có RTX >= 6 GB VRAM)"]

    Tier1 --> T1Flow["Tự tải gói giọng nhân vật gốc (~120–180 MB) + SHA-256"]
    T1Flow --> T1Run["onnxruntime (DirectML GPU / CPU fallback · 0.2–0.5s/câu)"]

    Tier3 --> T3Install["Cài 1 chạm Shared Runtime (~4.5 GB · Chọn ổ D:/E: · Resume + SHA-256)"]
    T3Install --> T3Packs["Nhập Voice Pack rời từng nhân vật (~250 MB/pack · manifest.json)"]
    T3Packs --> T3HotSwap["Đổi nóng trọng số (/set_gpt_weights + /set_sovits_weights · ~1s)"]
```

| Tầng | Đối tượng khách hàng | Kích thước tải thêm | Phần cứng tối thiểu | Tốc độ phản hồi |
| :--- | :--- | :--- | :--- | :--- |
| **Tầng 1 — ONNX Nhẹ máy (Mặc định)** | Người dùng phổ thông, laptop văn phòng không có card rời | `~90–180 MB` / nhân vật gốc | Mọi PC Windows 11 (CPU thường hoặc iGPU DirectML) | `0.2 – 0.5s` / câu |
| **Tầng 2 — Cloud TTS** | Máy yếu muốn giọng cảm xúc hoặc dùng gói Pro | `0 MB` | Internet + API key / Gateway | `0.5 – 1.0s` / câu |
| **Tầng 3 — GPT-SoVITS BYOV (Pro / Mod)** | Fan anime có card đồ họa NVIDIA RTX | `~4.5 GB` Shared Runtime (1 lần) + `~250 MB` / gói giọng | NVIDIA GPU `>= 6 GB VRAM`, ổ trống `>= 10 GB` | `1.2 – 2.0s` / câu (FP32) |

---

## 2. Ranh giới Pháp lý & Bản quyền Thương mại (Commercial IP Guardrails)

> [!CAUTION]
> **Nguyên tắc sống còn khi bán app thương mại (Steam, itch.io, website cá nhân):**
> 1. **TUYỆT ĐỐI KHÔNG đóng gói, lưu trữ hay phân phối** hình ảnh, tên thương hiệu hoặc trọng số giọng nói (`.onnx`, `.ckpt`, `.pth`, `.wav`) của nhân vật anime bản quyền (ví dụ *Nakano Miku* / diễn viên lồng tiếng *Itou Miku*) trong bộ cài `.exe`, kho tải chính thức của Project AIC hay Git repository.
> 2. **Tách sạch bộ cài thương mại khỏi bản thử nghiệm cá nhân:**
>    - Bộ cài thương mại bán ra **chỉ bao gồm Nhân vật Gốc (Original Characters — OC)** thuộc quyền sở hữu của Project AIC (ví dụ `sora_kurosaki` và các nhân vật gốc do Project AIC tạo mới).
>    - Mọi tệp cấu hình thử nghiệm mang tính fan-derivative (như `miku_nakano`) phải được loại bỏ khỏi gói phát hành thương mại trước khi build `.exe` (kiểm tra trong `docs/RELEASE_CHECKLIST_v0.5.md`).
> 3. **Nguồn tạo file `voice.onnx` hợp pháp 100% cho Tầng 1 (chọn 1 trong 2 phương án sạch):**
>    - **Phương án 1 (Khuyên dùng cho bản bán chính thức — Giọng anime độc quyền):** Thuê diễn viên lồng tiếng nữ Nhật độc lập (VA/Vtuber freelance) có **hợp đồng cấp quyền huấn luyện & phân phối TTS thương mại bằng văn bản (Commercial TTS License)**, thu `20–30 phút` thoại sạch phòng thu (đủ 5 sắc thái: `neutral`, `happy`, `shy`, `pout`, `comforting`) → huấn luyện **Style-Bert-VITS2** → xuất `voice.onnx` (`~120–180 MB`) + `style_vectors.npy` + `voice_manifest.json` (SHA-256).
>    - **Phương án 2 (Chi phí 0 đồng cho giai đoạn Beta / MVP thương mại):** Dùng mô hình giấy phép thương mại tự do thuần túy như **Kokoro-82M ONNX INT8** (`~88 MB`, giấy phép `Apache-2.0`) hoặc giọng Style-Bert-VITS2 nguồn mở đã xác minh giấy phép thương mại rõ ràng (tuyệt đối tránh model giấy phép `Non-Commercial` / `Research-only` và tuyệt đối không distill từ audio của ElevenLabs/OpenAI).
> 4. **Cổng BYOV Tầng 3 hoàn toàn trung lập:** Project AIC chỉ đóng vai trò công cụ chạy gói giọng định dạng mở `manifest.json` do người dùng tự cung cấp cục bộ trên máy cá nhân (tương tự mô hình workshop/mod của Desktop Mate, VTube Studio).

---

## 3. Đặc tả Mảnh ghép 1 — Trình tải Giọng Mặc định ONNX Lần đầu (PR Giai đoạn 1)

### 3.1. Tại sao chọn `Style-Bert-VITS2 ONNX` (và không convert GPT-SoVITS sang ONNX)
- GPT-SoVITS là kiến trúc Autoregressive kèm RoBERTa + HuBERT: dù xuất sang ONNX vẫn nặng `1.8–2.5 GB` và chậm `8–15s/câu` trên CPU thường.
- **Style-Bert-VITS2 ONNX** là kiến trúc Non-Autoregressive: chỉ nặng `~120–180 MB`, đọc `0.2–0.5s` trên CPU thường, hỗ trợ pha trộn cảm xúc qua `style_vectors.npy`, và khớp sẵn với `backend/app/providers/onnx_sbv2_tts.py`.

### 3.2. Yêu cầu kỹ thuật Backend (`backend/`)
1. **Nhúng sẵn Japanese G2P trong bản build Sidecar:**
   - Đảm bảo môi trường build phát hành (PyInstaller / Nuitka / bundled runtime) cài sẵn `pyopenjtalk-prebuilt` (hoặc `pyopenjtalk-plus` có wheel Windows sẵn) để `is_japanese_phonemizer_installed()` luôn trả `True` ngay khi khách cài `.exe`.
2. **Dịch vụ tải & xác minh Gói giọng ONNX (`backend/app/providers/onnx_voice_installer.py`):**
   - Hỗ trợ đọc danh mục tải gói giọng chính thức (chỉ trỏ tới nguồn HTTPS tin cậy, khóa allowlist domain ví dụ GitHub Releases / CDN của Project AIC — không cho nhập URL tùy ý tránh SSRF).
   - **Tải có tiến trình & chống hỏng file:**
     - Cho phép chọn thư mục dữ liệu (mặc định nằm trong thư mục dữ liệu ngoài repo `data/characters/<character_id>/voice/` hoặc thư mục người dùng chọn, tự kiểm tra dung lượng trống `>= 500 MB`).
     - Tải về tệp tạm `.part`, hỗ trợ **HTTP Range Resume** nếu rớt mạng, hỗ trợ nút **Hủy tải** (dọn sạch `.part`).
     - Sau khi tải xong **bắt buộc xác minh SHA-256** khớp với `voice_manifest.json` trước khi đổi tên sang `voice.onnx` (atomic rename). Nếu sai hash → xóa ngay tệp tạm và báo lỗi tiếng Việt rõ ràng.
   - Chống tải song song trùng lặp bằng `asyncio.Lock` theo `character_id`.
3. **API Endpoints (yêu cầu `verify_session_token`):**
   - `GET /api/v1/providers/tts/onnx/catalog` — trả danh sách gói giọng ONNX mặc định cho các nhân vật gốc kèm trạng thái (`installed`, `downloading`, `not_installed`, kích thước MB, tiến trình `%`).
   - `POST /api/v1/providers/tts/onnx/install` — nhận `{character_id, target_dir?}`, khởi chạy tải nền trả về job status.
   - `GET /api/v1/providers/tts/onnx/install/status?character_id=...` — trả `{state, downloaded_bytes, total_bytes, percent, error}`.
   - `POST /api/v1/providers/tts/onnx/install/cancel` — hủy tải an toàn và xóa file `.part`.

### 3.3. Yêu cầu giao diện Frontend (`apps/desktop/src/`)
- Tuân thủ hệ màu **Obsidian Sakura** và **Floating Toast** đồng bộ.
- Trong **Cài đặt → Giọng nói & Micro → Local TTS → ONNX Nhẹ máy** (và gợi ý gọn trong màn hình chào mừng lần đầu nếu chưa có giọng):
  - Hiển thị trạng thái gói giọng của nhân vật hiện tại (`Chưa tải · ~150 MB` / `Đang tải 64%` / `Sẵn sàng · DirectML hoặc CPU`).
  - Nút **"Tải giọng mặc định (Miễn phí · Chạy mọi máy)"**, thanh tiến trình mượt theo `%` + MB, nút **"Hủy"**, và nút **"Nghe thử giọng"** ngay sau khi tải xong.
  - Khi tải xong tự động chuyển profile TTS kích hoạt sang `tts_onnx_default` và lưu sạch vào SQLite.

---

## 4. Đặc tả Mảnh ghép 2 — Cài đặt 1 chạm Shared GPT-SoVITS Runtime & Đổi nóng Đa nhân vật (PR Giai đoạn 2)

### 4.1. Tách kiến trúc: 1 Shared Runtime dùng chung + Nhiều Voice Pack nhẹ (`~250 MB/nhân vật`)
Khắc phục nhược điểm cũ (mỗi gói nhân vật phải nhân bản lại 6 GB Python + PyTorch + RoBERTa + HuBERT):

```text
<UserSelectedDrive>:\ProjectAIC-VoiceRuntime\     # Cài ĐÚNG 1 LẦN DUY NHẤT (~4.5 GB)
├── runtime_manifest.json                         # Phiên bản runtime, danh sách file & SHA-256
├── .venv\                                        # Python 3.10 + PyTorch 2.5.1+cu124 + deps đã khóa phiên bản
├── ffmpeg\bin\ffmpeg.exe                         # FFmpeg essentials (tải từ GitHub Releases)
├── runtime_source\api_v2.py                      # Mã nguồn inference GPT-SoVITS v2 chuẩn
├── shared\
│   ├── chinese-roberta-wwm-ext-large\            # Trọng số BERT dùng chung mọi nhân vật
│   └── chinese-hubert-base\                      # Trọng số HuBERT dùng chung mọi nhân vật
├── nltk_data\                                    # Dữ liệu NLTK cô lập (không chạm ổ C:)
├── .tmp\  &  .cache\                             # Toàn bộ cache/temp bị khóa chặt trong ổ này
└── voice_packs\                                  # Mỗi nhân vật chỉ ~250–300 MB!
    ├── <character_a>\
    │   ├── manifest.json                         # variants (A/G2...), references (ref1/2/3...), default_variant
    │   ├── GPT_weights_v2\*.ckpt
    │   ├── SoVITS_weights_v2\*.pth
    │   └── references\*.wav + *.txt
    └── <character_b>\
        └── ...
```

> [!IMPORTANT]
> **Tương thích ngược bắt buộc:** `GPTSoVitsServerManager` vẫn phải tiếp tục chạy mượt với cấu trúc gói đơn lẻ hiện tại (như `D:\Voices\miku-gpt-sovits` có sẵn `.venv` + `runtime_source` + `shared` bên trong) đồng thời hỗ trợ cấu trúc **Shared Runtime + `voice_packs/<id>`** mới!

### 4.2. Yêu cầu kỹ thuật One-Click Runtime Installer (`backend/app/providers/gpt_sovits_installer.py`)
1. **Kiểm tra phần cứng & ổ đĩa trước khi tải (Preflight Check):**
   - Chạy kiểm tra GPU (`nvidia-smi --query-gpu=name,memory.total --format=csv,noheader,nounits`, `shell=False`, timeout 3s). Nếu không có GPU NVIDIA hoặc VRAM `< 6000 MiB` → trả cảnh báo rõ ràng (khuyên dùng Tầng 1 ONNX, vẫn cho phép người dùng nâng cao xác nhận nếu muốn).
   - Kiểm tra thư mục đích người dùng chọn (bắt buộc cho phép chọn ổ `D:`, `E:`, ..., **tuyệt đối không ép ổ `C:`**): kiểm tra quyền ghi và dung lượng trống **`>= 10 GB`** qua `shutil.disk_usage(target_dir)`.
2. **Tải gói Portable Runtime đóng gói sẵn (99.9% ổn định — không phụ thuộc PyPI/C++ compiler):**
   - Tải gói nén Portable Runtime từ URL chính thức (HTTPS allowlist), hỗ trợ **HTTP Range Resume**, tiến trình `%` + tốc độ MB/s, nút **Hủy** (dọn sạch file `.part`), **xác minh SHA-256 toàn gói**, sau đó giải nén an toàn (chống **Zip Slip / path traversal** trên từng entry trước khi extract!).
   - Ghi lại đường dẫn `shared_runtime_dir` vào cấu hình ứng dụng và cập nhật `PATH` cục bộ cho subprocess trỏ thẳng `<shared_runtime_dir>\ffmpeg\bin` (không cần sửa Registry Windows hay yêu cầu khởi động lại máy!).
3. **Nhập gói giọng rời (Import Voice Pack) & Đổi nóng đa nhân vật:**
   - Hỗ trợ nhập gói giọng từ **thư mục có `manifest.json`** hoặc **file `.zip`** (giải nén an toàn chống Zip Slip vào `<shared_runtime_dir>\voice_packs\<pack_id>\`, kiểm tra `manifest.json` và sự tồn tại của `.ckpt`/`.pth`/`references/*.wav`).
   - Liên kết từng `character_id` trong Project AIC với `voice_pack_id` tương ứng (`character_voice_bindings` trong `extra_config_json` hoặc bảng cấu hình).
   - **Đổi nóng trọng số khi đổi nhân vật trên Sân khấu:** Khi người dùng chuyển nhân vật (ví dụ từ Nhân vật A sang Nhân vật B) mà cả hai đều dùng GPT-SoVITS v2 trên cùng Shared Runtime + cùng `precision` (`FP32`/`FP16`), `GPTSoVitsServerManager` gọi trực tiếp `GET /set_gpt_weights` + `GET /set_sovits_weights` trong **`~1 giây`** mà không cần tắt/bật lại tiến trình Python!
4. **API Endpoints mới (yêu cầu `verify_session_token`):**
   - `GET /api/v1/providers/tts/gpt-sovits/preflight?target_dir=...` — trả thông tin GPU (`has_nvidia`, `gpu_name`, `vram_mb`, `recommended`), dung lượng trống ổ đĩa (`free_gb`, `required_gb: 10`), và trạng thái Shared Runtime hiện tại.
   - `POST /api/v1/providers/tts/gpt-sovits/runtime/install` — nhận `{target_dir}`, bắt đầu tải & giải nén Portable Runtime trong nền (khóa bằng `asyncio.Lock`).
   - `GET /api/v1/providers/tts/gpt-sovits/runtime/install/status` — trả tiến trình tải/xác minh SHA-256/giải nén (`idle`, `downloading`, `verifying`, `extracting`, `installed`, `cancelled`, `error`).
   - `POST /api/v1/providers/tts/gpt-sovits/runtime/install/cancel` — hủy cài đặt và dọn tệp tạm.
   - `POST /api/v1/providers/tts/gpt-sovits/packs/import` — nhập gói giọng rời (thư mục hoặc `.zip`) và gắn với nhân vật.

### 4.3. Yêu cầu giao diện Frontend (`apps/desktop/src/components/ProviderSettingsPanel.tsx`)
- Trong **Cài đặt → Giọng nói & Micro → GPT-SoVITS Cao cấp**:
  - **Khối Preflight & Cài đặt Bộ máy (hiển thị khi chưa cài Shared Runtime):**
    - Hiện rõ thông tin phần cứng phát hiện được (ví dụ: `NVIDIA GeForce RTX 4050 · 6 GB VRAM · Đạt chuẩn` hoặc cảnh báo vàng nếu không có card NVIDIA).
    - Ô chọn **Thư mục cài đặt bộ máy** (ưu tiên gợi ý ổ ngoài như `D:\ProjectAIC-VoiceRuntime` nếu tồn tại, hiện sẵn dung lượng trống `Còn trống 120 GB / Cần 10 GB`).
    - Nút **"Cài đặt tự động bộ máy GPT-SoVITS (~4.5 GB)"**, thanh tiến trình tải/kiểm tra/giải nén rõ ràng theo từng giai đoạn, nút **Hủy**.
  - **Khối Quản lý Gói giọng theo Nhân vật (sau khi đã có Runtime):**
    - Danh sách gói giọng đã nhập + nút **"Nhập gói giọng (.zip / thư mục)"**, cho phép gán gói giọng riêng cho từng nhân vật trong Project AIC.
    - Giữ nguyên 100% các nút đã có ở PR #46 & #47 (Bật/Tắt máy chủ, Tự bật khi mở app, Variant `A`/`G2`, `FP32`/`FP16`, `reference3`, Đồng bộ chữ–tiếng, Nghe thử giọng).

---

## 5. Lộ trình Chia PR & Tiêu chí Nghiệm thu cho AI Agent sau này

Khi Project Owner kích hoạt giai đoạn đóng gói phát hành, **BẮT BUỘC tách thành 2 PR độc lập** (không gộp chung để tránh PR quá lớn) và tuân thủ đủ Quy trình 9 bước trong `CODE_REVIEW_POLICY.md`:

### PR Giai đoạn 1 — `feat(tts): tier-1 first-run onnx voice pack downloader & integrity verifier`
- **Phạm vi:** `onnx_voice_installer.py`, 4 endpoint `/api/v1/providers/tts/onnx/*`, UI tải giọng mặc định ONNX + thanh `%` + nút Hủy + Nghe thử, cập nhật hướng dẫn build sidecar kèm `pyopenjtalk-prebuilt`.
- **Tiêu chí nghiệm thu (Tests bắt buộc):**
  - Mock HTTP Range Resume + hủy tải dọn sạch `.part`.
  - Xác minh SHA-256: khớp hash → atomic move thành công; lệch hash → từ chối & xóa `.part` không làm hỏng file cũ.
  - Chặn SSRF / domain ngoài allowlist & chặn path traversal.
  - Không làm vỡ `pytest` backend và `vitest` frontend hiện có.

### PR Giai đoạn 2 — `feat(tts): tier-3 one-click shared gpt-sovits runtime installer & multi-character hot-swap`
- **Phạm vi:** `gpt_sovits_installer.py`, mở rộng `gpt_sovits_manager.py` hỗ trợ cả Shared Runtime + `voice_packs/<id>` lẫn gói đơn lẻ cũ, đổi nóng trọng số khi chuyển nhân vật, 5 endpoint preflight/install/import, UI cài đặt 1 chạm chọn ổ đĩa.
- **Tiêu chí nghiệm thu (Tests bắt buộc):**
  - Preflight test: mock `nvidia-smi` có GPU >= 6 GB, không có GPU, và ổ đĩa thiếu dung lượng (< 10 GB).
  - Zip Slip security test: file `.zip` chứa entry `../../evil.dll` bị chặn hoàn toàn trước khi giải nén.
  - SHA-256 verification + cancel cleanup + `asyncio.Lock` chống cài trùng.
  - Backward compatibility test: gói đơn lẻ cấu trúc cũ (như `D:\Voices\miku-gpt-sovits`) vẫn `inspect_voice_pack` & `start_server` (`custom:` YAML + `FP32` + `shared/`) hoạt động 100%.
  - Hot-swap test: chuyển nhân vật A → B gọi `/set_gpt_weights` + `/set_sovits_weights` mà không restart tiến trình.
  - Frontend test: hiển thị cảnh báo GPU, dung lượng ổ đĩa, tiến trình cài đặt, và giữ nguyên 100% test `GptSovitsVoicePackSettings.test.tsx`.
