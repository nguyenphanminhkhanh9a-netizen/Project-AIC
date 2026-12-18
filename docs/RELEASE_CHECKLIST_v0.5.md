# Project AIC v0.5.0 — Release Checklist, Security Review & Windows 11 Installation Guide

**Release Version:** `0.5.0` (Milestones M0–M6 Complete)  
**Target Platform:** Windows 11 Desktop (`x86_64-pc-windows-msvc`)  
**Installer Format:** NSIS `.exe` (`installMode: "currentUser"`, no Administrator elevation required)  
**Governing References:** `docs/AIC_SRS_v0.5.md`, `docs/AIC_ARCHITECTURE_v0.5.md`, `CODE_REVIEW_POLICY.md`

---

## 1. Security & Privacy Review Table

All v0.5.0 release controls are implemented and enforced fail-closed in the local Python/FastAPI sidecar, Tauri 2 Rust shell, and WebView2 frontend:

| Security / Privacy Domain | Governing Policy / ADR | Implemented Mechanism & Code Anchors | Verification & Fail-Closed Guarantee |
|---|---|---|---|
| **1. OS Keyring (BYOK Credentials)** | ADR-012, FR-38, NFR-22, NFR-23 | `OSKeyringCredentialStore` in `backend/app/core/credential_store.py` uses Windows Credential Manager (`WinVaultKeyring` via `keyring`) under isolated namespace `project-aic:byok:{provider}:{profile_id}`. SQLite `provider_profiles` stores only non-secret `credential_ref` and metadata. | **Fail-closed:** `_resolve_verified_backend()` explicitly rejects `fail`/`null`/`plaintext`/`file`/`json`/`ini`/`sqlite`/`memory` keyring backends and raises `CredentialVaultUnavailableError` if `WinVaultKeyring` is unavailable on Windows. Zero plaintext fallback; raw keys are never stored in SQLite, `.env`, frontend storage, logs, or exports. |
| **2. Loopback-only Networking & Session Auth** | ADR-007, NFR-15, NFR-16 | `SidecarManager` (`apps/desktop/src-tauri/src/sidecar.rs`) generates a cryptographic 64-hex ephemeral `AIC_SESSION_TOKEN` via `getrandom`, passes it only via child env, and launches `python -m app.cli --host 127.0.0.1 --port 0`. `Settings` (`backend/app/core/config.py`) rejects non-loopback hosts (`0.0.0.0`) and empty tokens. | **Fail-closed:** `verify_session_token()` (`backend/app/core/security.py`) uses `secrets.compare_digest` and returns HTTP `401` on all protected `/api/v1/*` routes when `X-AIC-Session-Token` is missing or invalid (only `GET /api/v1/health` is public for the loopback probe). WebSocket `/api/v1/ws/conversations/{id}` enforces `is_allowed_origin()`, blocks query-string tokens, and closes unauthorized sessions with code `1008`. `_SessionTokenRedactionFilter` (`backend/app/cli.py`) and `redact_token()` (`sidecar.rs`) scrub tokens from logs. |
| **3. Zero-Echo Memory Filter** | ADR-005, FR-14, FR-36, NFR-20 | `SensitivityFilter` (`backend/app/memory/sensitivity_filter.py`) normalizes text (`NFKC` + strips zero-width/format characters) and blocks API keys (`AIza...`, `sk-...`, `ghp_...`, `github_pat_...`, `Bearer`), session tokens, passwords/PINs/OTPs, payment cards (Luhn + CVV/context), national IDs (CCCD/CMND/SSN), banking details (IBAN/SWIFT/STK), and sensitive personal traits. | **Zero-echo & fail-closed:** Applied on automatic turn extraction (`MemoryService`), manual `POST`/`PATCH` memory endpoints, undo (`POST /api/v1/memories/undo/{log_id}`), and `GET /api/v1/memories/export`. Error responses (`SensitivityViolationError`) return static category messages without echoing raw input. Export recursively validates keys (`_SENSITIVE_EXPORT_KEYS`) and values and fails closed with HTTP `500` (`export_sensitivity_violation`) if any sensitive item is present. |
| **4. Proactive Restraint** | ADR-009, FR-33–FR-35, NFR-21 | `ProactiveRuleRepository.get_or_create_default()` (`backend/app/storage/repositories.py`) defaults to strict opt-in (`enabled = False`, `inactivity_enabled = False`, `reminders_enabled = False`, `bedtime_enabled = False`). `ProactivePolicyEngine.evaluate()` (`backend/app/proactive/policy_engine.py`) gates every trigger before LLM generation or WebSocket delivery. | **7-step deterministic pre-generation gate:** (1) global `enabled`, (2) per-type toggle, (3) `snoozed_until`, (4) local IANA `timezone` quiet hours (default `22:00`–`08:00` in `Asia/Ho_Chi_Minh`), (5) `dedupe_key` suppression, (6) `cooldown_minutes` (`240`), (7) local calendar-day `max_messages_per_day` (`2`). Blocked triggers never invoke the LLM or emit `proactive.message`. |
| **5. CSP & Tauri Least Privilege** | ADR-007, ADR-008, NFR-16 | `apps/desktop/src-tauri/tauri.conf.json` sets `app.security.csp` to `default-src 'self'; connect-src 'self' http://127.0.0.1:* ws://127.0.0.1:* http://localhost:* ws://localhost:*; img-src 'self' blob: data:; media-src 'self' blob:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:`. `apps/desktop/src-tauri/capabilities/default.json` grants only `core:default` and `core:window:allow-start-dragging` to `["main", "overlay"]`. | **Minimal privilege:** No `'unsafe-eval'`, no wildcard `*` or arbitrary remote `http://*`/`https://*` origins in `connect-src`, `media-src 'self' blob:` allows WebView2 `blob:` TTS audio playback, and no `fs:*`, `shell:*`, `http:*`, `dialog:*`, `process:*`, or `devtools` capabilities are enabled. NSIS uses `installMode: "currentUser"` (`%LOCALAPPDATA%` / `HKCU`, no Admin required). |
| **6. Pack Integrity & CI/Release Governance** | ADR-004, ADR-013, NFR-26, NFR-27 | `CharacterPackLoader` (`backend/app/storage/character_pack.py`) validates manifest schema, prevents path traversal via `safe_resolve_path()`, verifies WebP/PNG magic bytes, and checks SHA-256 hashes when declared (`sora_kurosaki`). `.github/workflows/ci.yml` and `release-windows.yml` pin all Actions to 40-char commit SHAs. | **Tamper detection & release isolation:** Modified asset files fail `CharacterPackLoader.load_manifest(..., verify_files=True)` when `sha256` is declared. `release-windows.yml` triggers only on `workflow_dispatch` or `v*.*.*` tags (never `pull_request`) with `permissions: { contents: read }`. |

---

## 2. End-User Windows 11 `.exe` Build & Installation Guide

### 2.1. Prerequisites (Build & Runtime Environment)

To build the Windows 11 NSIS `.exe` installer from source and run the Python backend sidecar:

1. **Operating System:** Windows 11 (64-bit, `x86_64-pc-windows-msvc`).
2. **Microsoft Edge WebView2 Runtime:** Pre-installed on Windows 11.
3. **Python 3.12+** (tested `<3.14`) and **`uv`**: Package and virtual environment manager for `backend/`.
4. **Node.js 20+** and **`npm`**: Frontend toolchain for `apps/desktop/`.
5. **Rust & Cargo:** `rustup` with `stable-x86_64-pc-windows-msvc` target.
6. **Visual Studio 2022 Build Tools:** Workload **Desktop development with C++** (provides MSVC `link.exe` required by Cargo/Tauri on Windows).

Install project dependencies before building:

```powershell
# 1. Install Python backend dependencies (CPU + dev tools)
cd "d:\Project AIC\backend"
uv sync --locked --extra dev --extra cpu

# (Optional) Add DirectML GPU acceleration for IS-Net / ONNX TTS (incompatible with cpu extra in the same venv; see pyproject.toml)
# uv sync --locked --extra dev --extra directml

# (Optional) Add local Japanese G2P for ONNX Style-Bert-VITS2 voice packs
# uv sync --locked --extra tts-onnx

# (Optional) Add local offline STT (faster-whisper)
# uv sync --locked --extra stt-local

# 2. Install Frontend dependencies
cd "d:\Project AIC\apps\desktop"
npm ci
```

---

### 2.2. Building the Windows 11 `.exe` Installer & Verifying SHA-256

Run the release build script from the repository root using PowerShell (`powershell.exe` or `pwsh`):

```powershell
cd "d:\Project AIC"
pwsh -File scripts\build_windows_release.ps1
```

*(Note: Use `-SkipTests` to skip pre-build lint/typecheck/unit tests if already verified, `-NoBundle` to build only the release `.exe` without NSIS packaging, or `-OutDir dist\release` to copy the installer and `.sha256` file into a gitignored staging directory.)*

What `scripts\build_windows_release.ps1` executes in order:
1. Backend checks (`uv run ruff check .`, `uv run mypy app tests`, `uv run pytest -q`) and Frontend checks (`npm run typecheck`, `npm run lint`, `npm test`), unless `-SkipTests` is passed.
2. Frontend production bundle (`npm run build` -> populates `apps/desktop/dist/` before Cargo compilation).
3. Rust checks (`cargo check`, `cargo test -- --nocapture`), unless `-SkipTests` is passed.
4. Tauri NSIS bundle (`npm run tauri build -- --bundles nsis`).
5. Emits the installer `.exe` and matching `<installer>.exe.sha256` file in:
   `apps/desktop/src-tauri/target/release/bundle/nsis/`

Verify the installer checksum in PowerShell before distributing or running it:

```powershell
cd "d:\Project AIC\apps\desktop\src-tauri\target\release\bundle\nsis"
Get-Content *.sha256
Get-FileHash .\Project*.exe -Algorithm SHA256
```

Confirm the lowercase SHA-256 digest returned by `Get-FileHash` matches the 64-character hex string in the `.sha256` file.

---

### 2.3. Installing the NSIS `.exe` & Configuring Sidecar Launch

1. **Run the Installer (`currentUser`, no Admin required):**
   - Double-click the generated `Project AIC_0.5.0_x64-setup.exe` (or run it from Explorer).
   - Because `apps/desktop/src-tauri/tauri.conf.json` configures `"installMode": "currentUser"` with `["English", "Vietnamese"]` language resources, Windows installs the application under your user profile (`%LOCALAPPDATA%\Project AIC\`) without requesting Administrator (UAC) elevation.
2. **Sidecar Resolution for Standalone Installs (`SidecarManager`):**
   - The NSIS installer packages the Tauri 2 desktop binary (`Project AIC.exe`). At startup, `SidecarManager::resolve_backend_dir()` (`apps/desktop/src-tauri/src/sidecar.rs`) locates the Python backend (`app/cli.py`) in this exact order:
     1. Explicit environment variable `AIC_BACKEND_DIR` (must contain `app\cli.py`).
     2. Walking ancestors of the current working directory (`current_dir()`) looking for `backend\app\cli.py` or `app\cli.py`.
     3. Walking ancestors of the executable directory (`current_exe().parent()`) looking for `backend\app\cli.py` or `app\cli.py`.
   - `SidecarManager::resolve_python_executable(backend_dir)` locates Python in this order:
     1. Explicit environment variable `AIC_PYTHON_BIN` (path to `python.exe`).
     2. `<backend_dir>\.venv\Scripts\python.exe` (created by `uv sync`).
     3. Fallback `python` on `PATH`.
   - **Recommended setup when launching the installed `.exe` outside the repo:**
     - **Option A (Environment variables — recommended):** Set user environment variables (or a shortcut launcher script) pointing to your prepared backend & virtualenv:
       ```powershell
       $env:AIC_BACKEND_DIR = "D:\Project AIC\backend"
       $env:AIC_PYTHON_BIN  = "D:\Project AIC\backend\.venv\Scripts\python.exe"
       & "$env:LOCALAPPDATA\Project AIC\Project AIC.exe"
       ```
     - **Option B (Colocated `backend\` folder):** Copy the `backend\` directory (including `.venv\`) into `%LOCALAPPDATA%\Project AIC\backend\` alongside `Project AIC.exe`.
   - **Troubleshooting `SidecarStatusBanner`:** If `Project AIC.exe` opens and displays the `SidecarStatusBanner` alert (`Không tìm thấy thư mục backend chứa app/cli.py.` or Python spawn error), verify `AIC_BACKEND_DIR` points to a folder containing `app\cli.py` and run `uv sync --locked --extra cpu` in that folder so `.venv\Scripts\python.exe` exists, then click **Khởi động lại Sidecar**.
3. **First Launch Setup:**
   - Open **Cài đặt** → select **BYOK Direct** (e.g., Google Gemini API Key stored securely in Windows Credential Manager) or configure optional local providers.
   - Click **Mở Overlay** in the top header to toggle the transparent Character Overlay (always-on-top enabled, click-through **OFF** by default).

---

### 2.4. Adding Optional `.onnx` Voice Packs (Style-Bert-VITS2 Local TTS)

For offline Japanese (`ja-JP`) speech synthesis using Project AIC's sole local TTS engine — **Style-Bert-VITS2 ONNX** + **DeBERTa Soul Engine** (full details in `docs/guides/onnx_voice_pack_guide.md`):

1. Install the Japanese G2P extra in `backend/`:
   ```powershell
   cd "d:\Project AIC\backend"
   uv sync --locked --extra cpu --extra tts-onnx
   # Or with DirectML GPU:
   # uv sync --locked --extra directml --extra tts-onnx
   ```
2. Place your lawfully licensed Style-Bert-VITS2 ONNX files under the target character's `voice/` directory (`miku_nakano`, `sora_kurosaki`, or custom character ID):
   ```text
   backend/app/resources/characters/<character_id>/voice/
   ├── voice.onnx            # Exported Style-Bert-VITS2 ONNX model
   ├── config.json           # sampling_rate, symbols, style2id & emotion_to_style
   ├── style_vectors.npy     # 2D float32 array [num_styles, dim]
   └── voice_manifest.json   # SHA-256 verification manifest for voice.onnx
   ```
3. Generate the SHA-256 checksum for `voice_manifest.json`:
   ```powershell
   Get-FileHash .\voice.onnx -Algorithm SHA256
   ```
   Save `{"schema_version": "1.0", "engine": "style-bert-vits2-onnx", "sha256": "<64-char-lowercase-hex>"}` as `voice_manifest.json`.
4. In the app, go to **Cài đặt → Giọng nói & Micro → Gói giọng ONNX (Style-Bert-VITS2)** and import a `.zip` / `.aicvoice` pack (or download an official catalog pack). For an external directory on disk, expand **Tùy chỉnh nâng cao**, enter the folder path, click **Quét gói ONNX**, then click **Lưu & Kích hoạt ONNX**.

---

### 2.5. Adding Custom Anime Images (IS-Net Background Removal)

1. *(Optional, for AI neural background removal instead of heuristic fallback)* Download and verify `isnetis.onnx` (176,069,933 bytes, SHA-256 `f15622d853e8260172812b657053460e20806f04b9e05147d49af7bed31a6e99`) into `%USERPROFILE%\.cache\project_aic\models\isnetis.onnx` or `data\models\isnetis.onnx` following `docs/guides/isnet_anime_model_setup.md`, and set `AIC_PIPELINE_USE_MOCK_BG_PROVIDER=false` in `backend/.env` when running with real ONNX weights.
2. Launch Project AIC, open the **Nhân vật** tab in the left dock, and select the target character (`miku_nakano` or `sora_kurosaki`).
3. Scroll to **Nâng cấp Ảnh Anime AI (IS-Net · 1024×1536)**, keep **Tự động tách nền AI (IS-Net)** checked, and click **Tải ảnh anime (AI tự tách nền)** on any emotion slot (**Bình tĩnh**, **Vui vẻ**, **Ngại ngùng**, **Giận dỗi**, **An ủi**) to import a local PNG/JPG/WebP image.
4. Images pass `ImageSanitizer` checks, are normalized to bottom-center `1024×1536` WebP sprites, and are stored exclusively in gitignored `data/characters/{character_id}/custom_assets/` (`priority=200`). Both Main Window and Character Overlay update immediately; click **Xóa ảnh custom** at any time to revert to the core pack sprite.

---

## 3. Main Library Licenses & Character Content Ownership Notes

### 3.1. Core Library Licenses (Verified from Lockfiles)

| Layer | Library | Locked Version | License | Role in Project AIC |
|---|---|---|---|---|
| **Backend (Python)** | `fastapi` | `0.162.0` | MIT | Local loopback REST & WebSocket API server |
| **Backend (Python)** | `uvicorn` | `0.54.0` | BSD-3-Clause | ASGI server for managed Python sidecar |
| **Backend (Python)** | `pydantic` / `pydantic-settings` | `2.14.2` / `2.16.2` | MIT | Typed domain contracts, validation & env settings |
| **Backend (Python)** | `aiosqlite` | `0.22.1` | MIT | Async SQLite persistence (migrations V1–V6) |
| **Backend (Python)** | `pillow` | `13.0.0` | MIT-CMU (HPND) | Image sanitization, resizing & WebP normalization |
| **Backend (Python)** | `numpy` | `2.5.4` | BSD-3-Clause | Tensor pre/postprocessing & style vector math |
| **Backend (Python)** | `httpx` | `0.28.1` | BSD-3-Clause | Async HTTPS client for BYOK cloud & local providers |
| **Backend (Python)** | `keyring` | `25.7.0` | MIT | Windows Credential Manager (`WinVaultKeyring`) vault |
| **Backend (Python)** | `pyyaml` | `6.0.3` | MIT | Character `persona.yaml` and `voice.yaml` parsing |
| **Backend (Optional)** | `onnxruntime` / `onnxruntime-directml` | `1.31.1` / `1.24.4` | MIT | IS-Net anime segmentation & ONNX TTS inference |
| **Backend (Bundled Model)** | `silero_vad.onnx` (v5, `snakers4/silero-vad`) | `v5` (SHA-256 `f6f4407b41e05e277e7f5cfd9b9ae957b1dfe763c6076a934734c0b448e09b31`) | MIT | Bundled neural speech gate (`backend/app/resources/models/silero_vad.onnx`) filtering silence/noise before STT |
| **Backend (Optional)** | `faster-whisper` | `1.2.1` | MIT | Optional offline local STT adapter (`stt-local`) |
| **Backend (Optional)** | `pyopenjtalk-plus` | `0.4.1.post10` | MIT (wrapper) / BSD-3-Clause (OpenJTalk) | Optional Japanese G2P for ONNX TTS (`tts-onnx`) |
| **Desktop Shell (Rust)** | `tauri` / `tauri-build` | `2.13.0` / `2.8.0` | Apache-2.0 OR MIT | Dual-window desktop shell, WebView2 & NSIS bundler |
| **Desktop Shell (Rust)** | `serde` / `serde_json` | `1.0.229` / `1.0.157` | Apache-2.0 OR MIT | IPC & sidecar handshake JSON serialization |
| **Desktop Shell (Rust)** | `getrandom` | `0.4.4` | Apache-2.0 OR MIT | OS CSPRNG for 64-hex ephemeral `AIC_SESSION_TOKEN` |
| **Frontend (JS/TS)** | `@tauri-apps/api` / `@tauri-apps/cli` | `2.13.0` / `2.13.0` | Apache-2.0 OR MIT | Tauri IPC bindings & build/bundle CLI |
| **Frontend (JS/TS)** | `react` / `react-dom` | `18.3.1` / `18.3.1` | MIT | Main Window & Character Overlay UI |
| **Frontend (JS/TS)** | `vite` | `6.4.6` | MIT | Frontend bundler (`apps/desktop/dist/`) |
| **Frontend (JS/TS)** | `typescript` | `5.9.3` | Apache-2.0 | Static type safety across UI & state hooks |

### 3.2. Character Content & Asset Ownership Notes

- **`miku_nakano` (Nakano Miku):**
  - Fan/derivative persona configuration inspired by *Nakano Miku* from *The Quintessential Quintuplets (Go-tōbun no Hanayome)*.
  - The repository includes only lightweight, non-redistributed placeholder `.webp` sprites and text configuration (`persona.yaml`, `manifest.json`).
  - Users adding custom anime illustrations or voice models for `miku_nakano` must respect the original copyright holders and voice-actor likeness/voice rights (personal, local use only; **never** commit or redistribute third-party copyrighted artwork, audio samples, or `.onnx` voice weights).
- **`sora_kurosaki` (Sora Kurosaki / 黒崎 蒼):**
  - Original Project AIC character pack authored specifically for Project AIC (`persona.yaml`, `voice.yaml`, `manifest.json` with SHA-256 verified core `.webp` sprites).
- **User-Supplied Custom Assets & Voice Packs:**
  - Any custom sprites imported via the **Nhân vật** panel (`data/characters/{character_id}/custom_assets/`) and optional local `.onnx` voice packs (`backend/app/resources/characters/<character_id>/voice/`) remain strictly local on the user's machine, are excluded from Git via `.gitignore`, and remain under the licensing terms of the user's own source media/weights.
  - **No Copyrighted Voice Models (`ADR-015`):** Release installers and repository builds strictly exclude third-party/copyrighted voice weights (`.ckpt`, `.pth`, `.onnx`, `.wav` reference audio); users supply external BYOV packs locally.
  - **No Third-Party Commercial Sprites (`ADR-016`):** Release installers and repository builds strictly exclude third-party commercial Visual Novel sprite packs; external VN packs / `.aicpack` archives are imported strictly by the user on their local machine.
