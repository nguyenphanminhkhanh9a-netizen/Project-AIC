# PROJECT AIC — KIẾN TRÚC HỆ THỐNG VISUAL NOVEL AVATAR & CHARACTER MOD PACK (`ADR-016`)

> **Trạng thái:** Đề xuất chuẩn kiến trúc (`Proposed — Ready for Phase 0 Asset Verification`)  
> **Phiên bản:** `v1.0`  
> **Vị trí mục tiêu trong repo (khi commit):** `docs/specs/VN_AVATAR_ARCHITECTURE_v1.0.md`  
> **Liên kết kiến trúc:** Bổ sung `ADR-016` cho `docs/AIC_ARCHITECTURE_v0.5.md` · Đồng bộ với `VOICE_DISTRIBUTION_SPEC_v1.0.md` (`ADR-015`)  
> **Đối tượng áp dụng:** Project Owner, Orchestrator, Implementer Agents, Independent Reviewer

---

## 1. Mục tiêu & Nguyên tắc Thiết kế Cốt lõi

### 1.1. Mục tiêu
Nâng cấp hệ thống hiển thị nhân vật chính của **Project AIC** từ mô hình **ảnh đơn xoay vòng (Fanart Scraper + IS-Net + FIFO 24h)** sang mô hình **Visual Novel Layered Sprite (`Body + Eyes + Mouth`)** kết hợp kiến trúc **External Character Mod Pack (`.aicpack`)**, đạt 5 tiêu chí:
1. **Nhất quán thẩm mỹ 100%:** Cùng 1 nét vẽ, không viền răng cưa, không lẹm tóc, vận hành 100% offline.
2. **Nhân vật "sống" thực sự:** Chớp mắt tự nhiên, nhép môi đồng bộ âm lượng giọng nói thật (Web Audio RMS), thở nhẹ, phản ứng cơ thể theo cảm xúc, đổi tư thế (`pose`) và trang phục (`outfit`) mượt mà.
3. **Đồng bộ tuyệt đối đa cửa sổ:** Chạy đồng nhất trên cả **Sân khấu chính (`CompanionStage`)** lẫn **Sticker ngoài màn hình (`CharacterOverlay`, co giãn `220px – 640px`)** mà không bao giờ lệch tọa độ mắt/miệng.
4. **Sẵn sàng thương mại hóa & Hệ sinh thái Mod/DLC:** Tách hoàn toàn dữ liệu nhân vật ra khỏi bộ cài `.exe`; dùng chung một chuẩn Mod Pack cho cả **Gói Nhân vật Gốc chính chủ bán thu phí (OC DLC)** và **Gói Mod cộng đồng tự nạp (BYOC)**.
5. **An toàn tuyệt đối, không phá hồi quy:** Cơ chế tự nhận diện (`Auto-Fallback`) — nhân vật có `vn_rig.json` chạy VN 3 lớp và tự tắt FIFO/cào ảnh; nhân vật chưa có vẫn dùng ảnh tĩnh cũ bình thường.

### 1.2. Ranh giới Pháp lý & Thương mại (Bắt buộc)

> [!IMPORTANT]
> - **Gói bán thu phí (Commercial DLC):** Chỉ áp dụng cho **Original Characters (OC)** thuộc quyền sở hữu của Project AIC (ví dụ `sora_kurosaki` hoặc các OC đặt vẽ PSD tách 3 lớp + giọng ONNX có giấy phép thương mại).
> - **Gói Mod bên thứ 3 (Community / Personal BYOC):** Các nhân vật có bản quyền anime/game (ví dụ *Nakano Miku* từ game MAGES./5pb.) **TUYỆT ĐỐI KHÔNG** commit vào Git, không đóng gói trong bộ cài `.exe`/`.msi`, và không phân phối/bán trên máy chủ của nhà phát triển. Người dùng tự nạp từ thư mục cục bộ ngoài ứng dụng (ví dụ `D:\Characters\miku-vn-pack`).

---

## 2. Ngăn xếp Công nghệ & Framework (Tech Stack)

Project AIC **giữ nguyên 100% lõi công nghệ đang có** (không đẻ thêm backend trùng lặp trong Rust, không thêm engine nặng như WebGL/Live2D/Unity):

| Tầng hệ thống | Công nghệ / Framework hiện có | Vai trò trong hệ thống VN Avatar | Thư viện thêm mới? |
|---|---|---|---|
| **Desktop Shell** | **Tauri 2** (`@tauri-apps/api ^2.2.0`, Rust) | Quản lý cửa sổ chính, cửa sổ Sticker trong suốt, System Tray, hộp thoại chọn thư mục Mod Pack. **Không xử lý logic VN hay LLM.** | **Không** |
| **Frontend UI & Renderer** | **React `18.3` + TypeScript `5.7` + Vite `6.2`** | Component trừu tượng `AvatarStage` ghép 3 lớp ảnh theo tọa độ phần trăm (`%`), bộ máy Auto-Blink, Idle Decay, CSS Motion & Pose Crossfade. | **Không** (thuần React + CSS GPU transform) |
| **Audio Lip-Sync Engine** | **Web Audio API** (`AudioContext` + `AnalyserNode`) tích hợp vào `AudioQueuePlayer` | Đo biên độ âm thanh RMS thời gian thực từ luồng phát giọng nói GPT-SoVITS / ONNX để đóng/hé/mở miệng chính xác theo nhịp nói; tự fallback sang nhịp chữ khi tắt tiếng. | **Không** (API chuẩn trình duyệt WebView2) |
| **Đồng bộ 2 Cửa sổ** | **`stageSyncBridge.ts`** (Tauri Event + `BroadcastChannel`) | Đồng bộ tức thời `emotion`, `intensity`, `outfitId`, `poseId`, `expressionVariantId`, `isSpeaking`, `mouthLevel` từ Sân khấu chính ra Sticker Desktop. | **Không** |
| **Managed Sidecar Backend** | **Python `3.12+` + FastAPI `0.115+` + Pydantic v2 `2.8+` + Pillow `13+` + SQLite (`aiosqlite`)** | Quét & kiểm định External Mod Pack (`vn_rig.json`), bảo vệ chống Path Traversal / Zip-Slip, kiểm tra Magic Bytes PNG/WebP, phục vụ ảnh cục bộ với `Cache-Control: immutable`, vận hành `EmotionVisualEngine` 9 cảm xúc và điều phối giọng nói PR #48. | **Không** (dùng đúng `dependencies` hiện có trong `pyproject.toml`) |
| **Bộ công cụ tạo Mod (Offline Tooling)** | **Python CLI (`Pillow` + `NumPy`) + `calibrator.html` (HTML/JS thuần)** | Chạy độc lập ngoài app (chỉ dành cho người tạo Mod/OC): cắt sprite sheet thành `body.png`, `eyes/`, `mouths/`, căn tọa độ mắt/miệng từng pixel và xuất file `vn_rig.json`. | **Không đóng gói vào App** (0 MB ảnh hưởng bộ cài `.exe`) |
| **Kiểm thử & Chất lượng** | **Pytest (`pytest-asyncio`) + Ruff + Mypy** (Backend) · **Vitest `3.0` + Testing Library + `tsc --noEmit`** (Frontend) | Kiểm thử đơn vị schema, fallback, lip-sync, đồng bộ 9 cảm xúc, anti-repeat pose/variant, bảo mật path traversal. | **Không** |

> [!TIP]
> **Tại sao dùng Tọa độ Tỷ lệ Phần trăm (`%`) hoặc `<canvas>` nội bộ thay vì Pixel cứng?**  
> Sticker Overlay có thể resize tự do từ `220px` đến `640px`, còn Sân khấu chính co giãn theo màn hình Full HD / 2K / 4K. Mọi tọa độ mắt và miệng được lưu theo hệ tọa độ ảnh gốc (`canvas.width × canvas.height`) trong `vn_rig.json`, sau đó Frontend tính:
> `left = (x / W) * 100%`, `top = (y / H) * 100%`, `width = (w / W) * 100%`, `height = (h / H) * 100%` đặt trong hộp giữ đúng `aspect-ratio: W / H`. Nhờ đó mắt & miệng **khít 100% trên mọi độ phân giải**.

---

## 3. Sơ đồ Kiến trúc Hệ thống

### 3.1. Sơ đồ Kiến trúc Tổng thể (End-to-End Architecture)

```mermaid
flowchart TB
    subgraph External["Kho Mod / DLC Ngoai App (vi du: D:/Characters/)"]
        MOD_OC["Goi OC Chinh chu (Ban thu phi)\nSora Kurosaki (.aicpack)"]
        MOD_BYOC["Goi Mod Cong dong (Nguoi dung tu nap)\nMiku VN Pack (vn_rig.json)"]
    end

    subgraph Sidecar["Python FastAPI Managed Sidecar (backend/app)"]
        LOADER["CharacterPackLoader & VnRigValidator\n(Path Traversal + Magic Bytes + SHA256)"]
        ORCH["ConversationOrchestrator\n(LLM 9 Emotions + Intensity)"]
        VENG["EmotionVisualEngine\n(Auto-Detect: VN Mode vs Static Fallback)"]
        PROS["TTS Prosody & Voice Engine\n(9 Emotions: GPT-SoVITS / ONNX)"]
        API["REST /api/v1/characters/*\n+ WebSocket Events + Asset HTTP Cache"]
    end

    subgraph Frontend["Tauri 2 WebView — React + TypeScript (apps/desktop/src)"]
        AUDIO["AudioQueuePlayer\n+ Web Audio AnalyserNode (RMS Lip-Sync)"]
        STAGE["AvatarStage (Truu tuong hoa)\n- Mode A: VnLayeredRenderer (3 lop %)\n- Mode B: AnimatedCharacterSprite (Fallback)"]
        BRIDGE["stageSyncBridge.ts\n(Tauri Event + BroadcastChannel)"]
        WIN_MAIN["Cua so chinh: CompanionStage"]
        WIN_STICKER["Cua so phu: CharacterOverlay (220-640px)"]
    end

    MOD_OC --> LOADER
    MOD_BYOC --> LOADER
    LOADER --> VENG
    ORCH -->|"VisualState (9 emotions + intensity)"| VENG
    ORCH -->|"Dialogue + Emotion + Intensity"| PROS
    VENG --> API
    PROS --> API
    API -->|"WebSocket + Immutable Assets"| STAGE
    API -->|"Audio Chunks WAV"| AUDIO
    AUDIO -->|"isSpeaking + mouthLevel (0/1/2)"| STAGE
    STAGE --> WIN_MAIN
    STAGE -->|"Snapshot + Speaking State"| BRIDGE
    BRIDGE --> WIN_STICKER
```

### 3.2. Cấu trúc Thư mục Chuẩn Gói Mod Nhân vật (`.aicpack` / External Folder)

```mermaid
flowchart LR
    ROOT["character_pack_root/ (hoac file .aicpack ZIP)"]
    ROOT --> M["manifest.json\n(Metadata, ID, version, license_type)"]
    ROOT --> P["config/persona.yaml\n(Tinh cach, prompt, nickname)"]
    ROOT --> RIG["vn_rig.json\n(Toa do %, 9 cam xuc, Pose, Outfit)"]
    ROOT --> OUTFITS["outfits/"]
    ROOT --> VOICE["voice/ (Tuy chon)\n(ONNX hoac GPT-SoVITS ref)"]
    ROOT --> CORE["assets/core/ (Tuy chon)\n(Anh tinh fallback)"]

    OUTFITS --> O1["school_uniform/"]
    OUTFITS --> O2["bluedress_day/"]
    O1 --> POSE1["poses/front_relaxed/\n- body.png\n- eyes/*.png\n- mouths/*.png"]
    O1 --> POSE2["poses/hand_chest/\n- body.png\n- eyes/*.png\n- mouths/*.png"]
    O1 --> POSE3["poses/arms_folded/\n- body.png\n- eyes/*.png\n- mouths/*.png"]
```

### 3.3. Luồng Xử lý Thời gian Thực cho 1 Lượt Hội thoại (Sequence Diagram)

```mermaid
sequenceDiagram
    actor User as Nguoi dung
    participant Main as Main Window (React)
    participant Sidecar as Python Sidecar
    participant TTS as Voice Engine (PR #48)
    participant Audio as AudioQueue + AnalyserNode
    participant Avatar as VnLayeredRenderer
    participant Sticker as Sticker Overlay

    User->>Main: Gui tin nhan / Noi qua Micro
    Main->>Sidecar: WS user_message
    Sidecar->>Sidecar: LLM tra ve JSON (text, emotion in 9 tags, intensity)
    Sidecar->>Sidecar: EmotionVisualEngine chon Pose + Face Variant (chong lap)
    par Phat trang thai hinh anh
        Sidecar-->>Main: WS visual_state (emotion, intensity, outfit, pose, variant)
        Main->>Avatar: Cap nhat lop Mat/Mieng (hoac Crossfade Pose 200ms + CSS Motion)
        Main->>Sticker: stageSyncBridge.emit(snapshot)
    and Phat giong noi
        Sidecar->>TTS: Tong hop giong noi voi Prosody 9 cam xuc
        TTS-->>Main: Audio Chunk WAV
        Main->>Audio: Play audio + do RMS moi 50ms
        loop Khi dang phat tieng
            Audio-->>Avatar: mouthLevel = 0 (khep) / 1 (he) / 2 (mo)
            Audio-->>Sticker: Dong bo isSpeaking + mouthLevel
        end
    end
    Audio-->>Avatar: onSpeakingChange(false) -> Khoa mieng ve khung 0 (khep dung sac thai)
    Note over Avatar,Sticker: Sau 25s khong tuong tac (Idle Decay): ha em ve neutral
```

### 3.4. Máy Trạng thái Biểu cảm, Chớp mắt & Nhép môi (State Machine)

```mermaid
stateDiagram-v2
    [*] --> IdleNeutral: Khoi dong App

    IdleNeutral --> ActiveExpression: Nhan visual_state moi (9 cam xuc)
    ActiveExpression --> PoseCrossfade: Cam xuc nhay nhom Pose khac\nhoac giu 1 Pose >= 3 luot
    ActiveExpression --> FaceSwapOnly: Cung nhom Pose (chi doi Mat/Mieng)

    PoseCrossfade --> SpeakingSync: isSpeaking = true
    FaceSwapOnly --> SpeakingSync: isSpeaking = true
    PoseCrossfade --> PostSpeechHold: isSpeaking = false (tat tieng)
    FaceSwapOnly --> PostSpeechHold: isSpeaking = false (tat tieng)

    state SpeakingSync {
        [*] --> MouthClosed
        MouthClosed --> MouthHalf: RMS > nguong thap
        MouthHalf --> MouthOpen: RMS > nguong cao
        MouthOpen --> MouthHalf: RMS giam
        MouthHalf --> MouthClosed: Ngat cau / im lang
    }

    SpeakingSync --> PostSpeechHold: Het cau noi (ep mouth[0])
    PostSpeechHold --> ActiveExpression: Nhan luot chat moi
    PostSpeechHold --> IdleNeutral: Idle Decay (25s sau cam xuc manh\nsurprised / angry / excited)
```

---

## 4. Đặc tả Hệ thống 9 Cảm xúc & Schema `vn_rig.json`

### 4.1. Bảng 9 Cảm xúc Thống nhất (Toàn hệ thống: LLM · Visual · Voice Prosody)

Giữ nguyên 5 nhãn cũ (`neutral`, `happy`, `shy`, `pout`, `comforting`) để **tương thích ngược 100%** với dữ liệu hội thoại/ký ức cũ và bổ sung 4 nhãn mới (`sad`, `surprised`, `thinking`, `angry`):

| # | Tag chuẩn | Biến thể theo `intensity` | Auto-Blink | Nhóm Pose ưu tiên | CSS Motion phản ứng | Voice Prosody (GPT-SoVITS / ONNX) |
|---|---|---|---|---|---|---|
| 1 | `neutral` | Chuẩn | Có (`3–5s`) | `front_relaxed` | Thở đều (`scaleY 1.008`, `3.6s`) | Tốc độ `1.00`, nhiệt độ chuẩn |
| 2 | `happy` | `< 0.75`: cười mở mắt<br>`>= 0.75`: **cười híp mắt (`excited`)** | `< 0.75`: Có<br>`>= 0.75`: Tắt | `front_relaxed`, `hand_chest` | Nhún 1 nhịp (`-5px`) / Nhún 2 nhịp (`-8px`) | Tốc độ `1.03–1.06`, cao độ tươi sáng |
| 3 | `shy` | `< 0.6`: hơi ngại<br>`>= 0.6`: đỏ mặt liếc mắt | Có (chớp nhanh nhẹ) | `hand_chest`, `side_glance` | Nghiêng / lắc nhẹ `±1.2deg` | Tốc độ `0.95`, ngập ngừng nhẹ |
| 4 | `pout` | `< 0.6`: bĩu môi nhẹ<br>`>= 0.6`: phồng má dỗi | Có | `arms_folded`, `side_glance` | Rung ngang `±3px` trong `160ms` | Tốc độ `1.02`, nhấn dỗi |
| 5 | `comforting` | Dịu dàng, ấm áp | Có (chớp chậm) | `hand_chest`, `front_relaxed` | Thở sâu êm dịu | Tốc độ `0.93`, tông trầm ấm |
| 6 | `sad` *(Mới)* | Mắt rũ, mày cụp | Có (chớp chậm) | `side_glance`, `front_relaxed` | Hạ nhẹ `translateY(+4px)` | Tốc độ `0.90`, hạ cao độ trầm buồn |
| 7 | `surprised` *(Mới)* | Mắt mở to, miệng chữ O | Có | `hand_chest`, `front_relaxed` | Giật nảy `translateY(-8px)` (`220ms`) | Tốc độ `1.06`, năng lượng cao |
| 8 | `thinking` *(Mới)* | Nhìn chếch, miệng mím | Có | `arms_folded`, `side_glance` | Nghiêng đầu nhẹ `1.5deg` | Tốc độ `0.94`, chậm rãi suy tư |
| 9 | `angry` *(Mới)* | Mày cau, ánh mắt nghiêm | Có | `arms_folded` | Rung ngắn 1 nhịp mạnh hơn `pout` | Tốc độ `1.04`, giọng dứt khoát |

- **Bản đồ đồng nghĩa & Fallback an toàn (Backend):** `excited -> happy (intensity=0.9)`, `blush/embarrassed -> shy`, `smile/joy -> happy`, `upset/annoyed -> pout`, `shock -> surprised`, `curious/ponder -> thinking`, `mad/furious -> angry`, không khớp → `neutral`.

### 4.2. Cơ chế Xoay vòng 3 Tầng (Thay thế FIFO 24h cho VN Mode)
1. **Tầng 1 — Trang phục (`Outfit`):** Đổi theo khung giờ thực (`06:00–13:00` đồng phục / `13:00–19:00` đồ đi chơi / `19:00–06:00` váy tối hoặc đồ ở nhà) hoặc khóa thủ công bởi người dùng.
2. **Tầng 2 — Tư thế (`Pose`):** Đổi khi cảm xúc chuyển sang nhóm tư thế khác hoặc sau cooldown `3 lượt` trong cùng 1 dáng; luôn chuyển bằng crossfade `180–220ms` (không nhảy pose mỗi câu tránh giật hình).
3. **Tầng 3 — Biến thể mặt (`Variant`):** Nếu cùng một cảm xúc lặp lại 2 câu liên tiếp, chọn biến thể mặt khác trong mảng `expressions[emotion]` (chống lặp bằng `last_variant_id`).

### 4.3. Đặc tả Schema `vn_rig.json` (`schema_version: "1.0"`)

```json
{
  "schema_version": "1.0",
  "character_id": "miku_nakano",
  "render_mode": "vn_layered",
  "default_outfit": "bluedress_day",
  "outfit_schedule": {
    "enabled": true,
    "slots": [
      { "start_hour": 6, "end_hour": 13, "outfit_id": "school_uniform" },
      { "start_hour": 13, "end_hour": 19, "outfit_id": "bluedress_day" },
      { "start_hour": 19, "end_hour": 6, "outfit_id": "casual_night" }
    ]
  },
  "idle_decay_seconds": 25,
  "outfits": {
    "bluedress_day": {
      "label": "Váy Xanh (Ban ngày)",
      "default_pose": "front_relaxed",
      "emotion_to_poses": {
        "neutral": ["front_relaxed", "hand_chest"],
        "happy": ["front_relaxed", "hand_chest"],
        "shy": ["hand_chest", "side_glance"],
        "pout": ["arms_folded", "side_glance"],
        "comforting": ["hand_chest", "front_relaxed"],
        "sad": ["side_glance", "front_relaxed"],
        "surprised": ["hand_chest", "front_relaxed"],
        "thinking": ["arms_folded", "side_glance"],
        "angry": ["arms_folded"]
      },
      "poses": {
        "front_relaxed": {
          "canvas": { "width": 1024, "height": 1536 },
          "body": "outfits/bluedress_day/poses/front_relaxed/body.png",
          "layers": {
            "eye_rect": { "x": 380, "y": 240, "w": 260, "h": 140 },
            "mouth_rect": { "x": 450, "y": 385, "w": 120, "h": 80 }
          },
          "expressions": {
            "happy": [
              {
                "id": "happy_soft",
                "min_intensity": 0.0,
                "max_intensity": 0.74,
                "blink": true,
                "eyes": ["eyes/e01_open.png", "eyes/e01_half.png", "eyes/e01_closed.png"],
                "mouth": ["mouths/m01_closed.png", "mouths/m01_half.png", "mouths/m01_open.png"],
                "motion": "hop_soft"
              },
              {
                "id": "happy_excited",
                "min_intensity": 0.75,
                "max_intensity": 1.0,
                "blink": false,
                "eyes": ["eyes/e04_smile_closed.png"],
                "mouth": ["mouths/m02_closed.png", "mouths/m02_half.png", "mouths/m02_open.png"],
                "motion": "hop_double"
              }
            ]
          }
        }
      }
    }
  }
}
```

---

## 5. Ranh giới Module & Vùng Cấm Chạm (Do-Not-Touch)

### 5.1. Ranh giới file thay đổi dự kiến
- **Backend (Thêm mới):**
  - `backend/app/domain/vn_rig.py` — Pydantic models cho `VnRigManifest`, `VnOutfit`, `VnPose`, `VnExpressionVariant`, `LayerRect`.
  - `backend/app/storage/vn_pack_loader.py` — Load + kiểm định `vn_rig.json` (từ `characters/<id>/` hoặc External Mod Pack path đã đăng ký trong `app_settings`), chống path traversal & xác thực magic bytes.
- **Backend (Mở rộng tương thích ngược):**
  - `backend/app/orchestrator/visual_engine.py` — Nâng cấp `KNOWN_EMOTIONS` lên 9 cảm xúc + bản đồ đồng nghĩa + chọn `outfitId`/`poseId`/`variantId` khi nhân vật ở chế độ `vn_layered` (tự động giữ luồng cũ khi ở chế độ `static`).
  - `backend/app/orchestrator/prompt_composer.py` — Cập nhật danh sách 9 cảm xúc hợp lệ trong hướng dẫn JSON output của LLM.
  - `backend/app/providers/gpt_sovits_tts.py` — Mở rộng bảng `resolve_emotion_prosody()` cho 4 cảm xúc mới (`sad`, `surprised`, `thinking`, `angry`).
  - `backend/app/api/v1/characters.py` — Endpoint trả metadata `vn_rig`, phục vụ file layer VN có `Cache-Control: public, max-age=31536000, immutable`, và đăng ký/quét thư mục External Mod Pack; tự tắt vòng xoay FIFO nền cho nhân vật đang dùng `vn_layered`.
- **Frontend (Thêm mới):**
  - `apps/desktop/src/components/VnLayeredSprite.tsx` — Bộ ghép 3 lớp tỷ lệ `%`, Auto-Blink timer, CSS Motion, Pose Crossfade, Idle Decay.
  - `apps/desktop/src/components/AvatarStage.tsx` — Lớp vỏ trừu tượng bọc cả `VnLayeredSprite` và `AnimatedCharacterSprite` (auto-fallback, sẵn sàng cho mở rộng 2.5D / VRM / Live2D tương lai mà không sửa Backend).
  - `apps/desktop/src/lib/lipSyncAnalyser.ts` — Bộ đo Web Audio RMS gọn nhẹ kết nối với `AudioQueuePlayer`.
- **Frontend (Mở rộng):**
  - `apps/desktop/src/lib/types.ts` — Mở rộng `EmotionKey` lên 9 giá trị + kiểu `VnRigSummary` / `VisualStatePayload`.
  - `apps/desktop/src/lib/audioQueue.ts` — Phát tín hiệu `onMouthLevelChange(0 | 1 | 2)` bên cạnh `onSpeakingChange`.
  - `apps/desktop/src/lib/stageSyncBridge.ts` — Bổ sung thông tin `vnState` (`outfitId`, `poseId`, `variantId`, `isSpeaking`, `mouthLevel`) đồng bộ ra Sticker.
  - `apps/desktop/src/components/CompanionStage.tsx` & `CharacterOverlay.tsx` — Chuyển sang dùng chung `AvatarStage`.
  - `apps/desktop/src/components/CharactersPanel.tsx` — Thêm bảng chọn **External VN Mod Pack**, chọn **Trang phục (Outfit)**, thử nhanh **9 cảm xúc**, ẩn điều khiển FIFO khi nhân vật đang chạy VN Mode.

### 5.2. Danh sách Vùng Cấm Chạm (Do-Not-Touch trong PR #1 & PR #2)
- `backend/app/storage/database.py`, `backend/app/storage/repositories.py` (trừ lưu 1 key cấu hình đường dẫn Mod Pack vào bảng `app_settings` sẵn có).
- `backend/app/providers/openai_compatible_llm.py`, `backend/app/providers/gemini_llm.py` (không đụng logic gọi API LLM hay reasoning budget).
- `backend/app/providers/gpt_sovits_manager.py` (không đụng vòng đời khởi động server giọng nói PR #46/#47).
- `backend/app/pipeline/custom_import.py` & `backend/app/storage/custom_asset_store.py` (giữ nguyên toàn vẹn làm fallback ở PR #1/#2; chỉ bỏ qua gọi auto-rotate khi nhân vật ở chế độ VN).
- `apps/desktop/src-tauri/src/` (không viết logic VN trong Rust; chỉ mở rộng dialog chọn thư mục nếu chưa có sẵn trong `tauriBridge.ts`).

---

## 6. Lộ trình & Checklist Hạng mục Phát triển

### Giai đoạn 0 — Kiểm chứng Asset Thực tế & Bộ Công cụ Modder (Trên ổ `D:`, chưa đụng repo) — ✅ HOÀN TẤT
- [x] Tải cả 2 gói sprite sheet PNG gốc của Miku (*Five Memories Spent with You* `1/2` & `2/2`) vào `D:\Characters\raw_sheets\`.
- [x] Kiểm tra trực tiếp cấu trúc pixel thực tế (xác nhận 3 lớp `body + eye_rect + mouth_rect`, không cần `blush_rect`, phát hiện mắt xếp dính sát mép & thứ tự `[Hờ, Mở, Nhắm]`).
- [x] Viết script Python cắt tự động (`D:\Characters\tools\slice_vn_sheet.py` bằng Pillow + NumPy) & nâng cấp hoàn chỉnh `D:\Characters\miku-vn-pack\` gồm **4 trang phục · 18 tư thế · 10 sắc thái biểu cảm** soi mắt thật (`72/72` tổ hợp kiểm định qua `VnPackLoader`).
- [x] Dựng công cụ cục bộ `D:\Characters\tools\calibrator.html` + `open_calibrator.ps1`.
- [x] Chốt lại schema `vn_rig.json` v1.0 từ kết quả chạy thật.

### Giai đoạn 1 (`PR #1` → Đã Merge: **PR #49**) — Lõi 9 Cảm xúc + VN Layered Engine + Dual-Window Renderer
- [x] Tạo Git tag sao lưu trước khi bắt đầu (`backup-before-vn-avatar`).
- [x] **Backend Domain & Loader:** Triển khai `vn_rig.py` + `vn_pack_loader.py` với path-traversal guard, magic-bytes check, cache `(pack_root, mtime_ns)` qua `asyncio.to_thread` (`0.2ms` cache hit) và unit tests.
- [x] **Backend 9 Emotions Sync:** Mở rộng 5 → 9 cảm xúc đồng bộ tại `visual_engine.py`, `prompt_composer.py`, `gpt_sovits_tts.py` + bản đồ đồng nghĩa/fallback an toàn.
- [x] **Backend Auto-Fallback & FIFO Guard:** Tắt hẳn tác vụ nền FIFO/scraper khi nhân vật đang ở `vn_layered`; nhân vật không có VN pack (`Sora`) chạy fallback ảnh tĩnh như cũ.
- [x] **Frontend `AvatarStage` & `VnLayeredSprite`:** Render 3 lớp bằng tọa độ `%`, in-flow `body` khóa tỷ lệ trên mọi độ phân giải/Sticker, Auto-Blink `2.8–5.2s`, Pose Crossfade `200ms` không bóng mờ, CSS Breathing + 9 Emotion Motion, Idle Decay `25s` thực sự đổi mắt/miệng về `neutral`.
- [x] **Frontend Audio-Driven Lip-Sync (khi bật TTS):** Tích hợp `Web Audio AnalyserNode` (RMS) vào `AudioQueuePlayer` + `dispose()` sạch `AudioContext`.
- [ ] *(Còn thiếu — nhỏ)* **Fallback nhép môi khi tắt tiếng (Mute TTS):** Hiện tại khi tắt âm thanh hoàn toàn, `AudioQueuePlayer` không chạy nên miệng chưa tự mấp máy theo nhịp hiện chữ.
- [ ] *(Còn thiếu — cho bản thương mại OC)* **Auto-detect `characters/<id>/vn_rig.json` nội bộ:** Hiện `vn_pack_loader.py` chỉ đọc từ đường dẫn ngoài lưu trong `app_settings`; cần hỗ trợ tự đọc thêm `pack_dir/vn_rig.json` đi kèm sẵn trong bộ cài cho nhân vật gốc (`Sora Kurosaki`).
- [x] **Dual-Window Sticker Sync:** Mở rộng `stageSyncBridge.ts` và thay `AnimatedCharacterSprite` bằng `AvatarStage` ở cả `CompanionStage` và `CharacterOverlay`.
- [x] **Kiểm định PR #1:** Pass 100% `pytest`, `ruff`, `mypy`, `vitest`, `tsc --noEmit`, `vite build`, 4/4 CI xanh + Review độc lập (`REVIEW_APPROVED`, PR #49 Merged).

### Giai đoạn 2 (`PR #2` → Đã Merge: **PR #50**, còn 1 phần mở rộng `PR #2.5`) — Trình Quản lý External Mod Pack & Tủ Trang phục
- [x] **Nạp thư mục Mod Pack cục bộ:** Dán đường dẫn thư mục ngoài (`D:\Characters\miku-vn-pack`), áp dụng & gỡ ngay lập tức không cần build lại `.exe` (chỉ hiển thị `vn_pack_folder_name`, không lộ đường dẫn ổ đĩa).
- [ ] *(Còn thiếu — quan trọng cho phân phối/bán Mod)* **Nhập file nén `.aicpack` / `.zip` (Upload + giải nén an toàn chống Zip-Slip & Zip Bomb):** Hiện người dùng phải tự giải nén rồi dán đường dẫn thư mục, chưa có nút chọn file `.aicpack`/`.zip` hay nút duyệt thư mục (Folder Picker).
- [x] **Tủ Trang phục (Outfit Switcher):** Chọn trang phục thủ công + công tắc tự đổi theo khung giờ (`PUT /vn-outfit`) đồng bộ `ConversationOrchestrator` & Sticker.
- [ ] *(Còn thiếu — nhỏ)* **Tôn trọng `outfit_schedule.enabled: true` mặc định từ `vn_rig.json`:** `get_vn_outfit_pref()` đang mặc định trả `False` nếu người dùng chưa từng bấm công tắc, chưa kế thừa mặc định từ `vn_rig.json`.
- [x] **Bảng Thử Nhanh 9 Cảm xúc & Ẩn gọn FIFO cũ:** Hiện đủ 9 nút tâm trạng khi ở VN Mode; tự thu gọn tủ ảnh FIFO cũ kèm nút mở dự phòng.
- [x] **Kiểm định PR #2:** Pass 100% `111/111` Vitest, Backend tests, live API test trên `D:\Characters\miku-vn-pack`, 4/4 CI xanh (`REVIEW_APPROVED`, PR #50 Merged).

### Tài liệu đặc tả trong Repo (`Docs Sync` — Chưa commit vào `d:\Project AIC\docs\specs\`)
- [ ] Commit `docs/specs/VOICE_DISTRIBUTION_SPEC_v1.0.md` (`ADR-015`) và `docs/specs/VN_AVATAR_ARCHITECTURE_v1.0.md` (`ADR-016`) + nối link vào `docs/AIC_ARCHITECTURE_v0.5.md` và `docs/RELEASE_CHECKLIST_v0.5.md`.

### Giai đoạn 3 (`PR #3` — Tùy chọn trước khi Đóng gói Thương mại)
- [ ] Sau khi Sếp trải nghiệm thực tế VN 3 lớp ổn định 1–2 tuần, chọn 1 trong 2 phương án cho bộ cào ảnh 3 nguồn + IS-Net cũ:
  - **Phương án 3A (Tối ưu bán thương mại):** Gỡ sạch scraper 3 nguồn + model tách nền IS-Net (~150 MB) khỏi bản build `.exe`, chỉ giữ lõi nạp ảnh tĩnh fallback nhẹ cho nhân vật đơn giản.
  - **Phương án 3B (Tái sử dụng tính năng):** Bỏ bước tách nền IS-Net, tách lõi FIFO thành tính năng phụ "Gallery / Miku gửi ảnh vào khung chat" có công tắc bật/tắt hoàn toàn.
- [ ] Chuẩn bị bộ **Official OC VN Pack đầu tiên cho `Sora Kurosaki`** (100% bản quyền sạch) để đóng gói cùng bản phát hành thương mại.

---

## 7. Tiêu chí Nghiệm thu (Acceptance Criteria)

- [x] **Chính xác hình học:** Mắt và miệng khớp khít `0px` lệch cả trên màn hình chính lẫn Sticker Overlay (`in-flow body` + tọa độ `%` + `object-fit: fill`).
- [x] **Độ mượt & Tài nguyên:** Cache `vn_rig.json` đạt `0.2ms/lượt`, preload `0-flicker`, không phát sinh request mạng khi ở VN Mode.
- [x] **Nhép môi thực tế (khi bật TTS):** `AnalyserNode` RMS đóng/hé/mở miệng theo âm lượng giọng nói và reset về `0` khi hết/dừng âm thanh.
- [ ] **An toàn Bảo mật `.aicpack`:** Đã kiểm chứng chặn path traversal (`../`) & magic bytes PNG/WebP; **còn thiếu** kiểm chứng Zip-Slip & giới hạn giải nén Zip Bomb (đi cùng tính năng nhập `.aicpack`).
- [x] **Sạch Bản quyền Repo:** `0` ảnh sprite/tài nguyên bản quyền trong `d:\Project AIC`.

---

## 8. Kết quả Kiểm chứng Thực tế Giai đoạn 0 (`Verified on Real MAGES. Assets`)

> **Trạng thái Giai đoạn 0:** **HOÀN TẤT & ĐÃ XÁC MINH PIXEL-EXACT** trên gói `03 - Miku (1/2)` (`219.16 MB`, `302` file, `9` thư mục trang phục, `141` sheet riêng bộ `bluedress-day`).


### 4 Phát hiện Kỹ thuật Quan trọng rút ra từ File Thật (Bắt buộc áp dụng vào `PR #1`)
1. **Chốt đúng 3 lớp (`body` + `eye_rect` + `mouth_rect`), KHÔNG cần thêm `blush_rect` hay `brow_rect`:**
   - Má hồng nằm sẵn trên `body.png`; lông mày + tóc mái phủ mắt nằm sẵn trong ô hình chữ nhật mờ đục `eyes/*.png`. Khi ghép đè lên `body.png` đạt độ khít tuyệt đối (đã đo kiểm `border_diff = 0.000` trên `hand_chest` & `arms_hold`, `0.125` trên `front_relaxed`, `1.693` trên `side_glance`).
2. **Quy tắc Chống Bóng Mờ (No-Ghosting Crossfade Rule):**
   - Vì trên `body.png` có vẽ sẵn mắt nhắm và miệng khép gốc, **tuyệt đối KHÔNG fade opacity riêng lẻ từng thẻ mắt/miệng** (sẽ bị lộ bóng mắt nhắm phía dưới).
   - Thay đổi mắt/miệng trong cùng 1 Pose → **đổi khung hình tức thì (`0ms`)**.
   - Thay đổi Pose (`front_relaxed` ↔ `hand_chest`) → **crossfade nguyên cả cụm 3 lớp (`oldShell` ↔ `newShell`) trong `180–220ms`**.
3. **Bắt buộc Eager Preload các ô mắt & miệng của Pose đang hoạt động:**
   - Mỗi Pose chỉ có ~15–20 ô mắt và ~12–18 ô miệng (tổng `< 400 KB`). `VnLayeredSprite.tsx` phải preload sẵn toàn bộ URL mắt/miệng của Pose hiện tại vào bộ nhớ trình duyệt (`new Image()`) để khi chớp mắt (`60ms/khung`) và nhép môi (`50–100ms/khung`) **không bao giờ bị chớp trắng hoặc trễ khung hình**.
4. **Chuẩn hóa thứ tự khung mắt ở tầng Modder Tooling:**
   - Game MAGES. đóng gói 3 ô mắt liên tiếp theo thứ tự `[Hờ, Mở, Nhắm]` và xếp dính sát mép không có khe trong suốt. Bộ công cụ cục bộ trên ổ `D:` (`D:\Characters\tools\slice_vn_sheet.py` + `calibrator.html`) đã tự động cắt chuẩn, tự căn tọa độ `eye_rect`/`mouth_rect`, và xuất `vn_rig.json` theo đúng chuẩn `[Mở, Hờ, Nhắm]`.

