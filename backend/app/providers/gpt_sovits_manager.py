"""Managed BYOV Local GPT-SoVITS Voice Pack Manager (multi-character).

Inspects external user-provided GPT-SoVITS voice packs (`manifest.json`),
manages the local `api_v2.py` loopback subprocess lifecycle (`127.0.0.1`),
isolates caches/temp files inside `pack_dir`, and cleans up VRAM on shutdown.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import os
import sys
import time
from collections import deque
from pathlib import Path
from typing import Any, Literal
from urllib.parse import urlparse

import httpx
import yaml
from pydantic import BaseModel, Field

from app.providers.gpt_sovits_tts import validate_local_loopback_url


class VoicePackError(RuntimeError):
    """Structured error raised by Voice Pack inspection or server lifecycle."""

    def __init__(self, error_code: str, message: str, *, status_code: int = 400) -> None:
        self.error_code = error_code
        self.message = message
        self.status_code = status_code
        super().__init__(message)


class VoicePackVariant(BaseModel):
    """Single model weight variant inside a GPT-SoVITS voice pack."""

    id: str
    gpt_path: str
    sovits_path: str
    exists: bool = False


class VoicePackReference(BaseModel):
    """Single reference WAV + prompt transcript inside a GPT-SoVITS voice pack."""

    name: str
    audio_path: str
    prompt_text: str = ""
    seconds: float | None = None
    exists: bool = False


class VoicePackInspectionResult(BaseModel):
    """Structured metadata parsed from `<pack_dir>/manifest.json`."""

    pack_dir: str
    character: str = "unknown"
    architecture: str = "gpt-sovits-v2"
    default_variant: str = "A"
    variants: list[VoicePackVariant] = Field(default_factory=list)
    references: list[VoicePackReference] = Field(default_factory=list)
    recommended_variant: str = "A"
    recommended_reference: str = ""
    recommended_precision: Literal["fp32", "fp16"] = "fp32"
    python_executable: str = ""


ServerStateLiteral = Literal[
    "running",
    "starting",
    "stopped",
    "external_running",
    "error",
]


class GptSovitsServerStatus(BaseModel):
    """Runtime status of the local GPT-SoVITS loopback server."""

    state: ServerStateLiteral
    managed: bool = False
    base_url: str = "http://127.0.0.1:9880"
    pack_dir: str | None = None
    variant: str | None = None
    precision: Literal["fp32", "fp16"] | None = None
    pid: int | None = None
    last_error: str | None = None


def _safe_resolve_within(root: Path, raw_path: str) -> Path:
    """Resolve `raw_path` strictly inside `root`, blocking traversal or external symlinks."""
    if not raw_path or not isinstance(raw_path, str):
        raise VoicePackError(
            "invalid_voice_pack_path",
            "Đường dẫn bên trong gói giọng không được để trống.",
        )
    candidate_raw = Path(raw_path.strip())
    if candidate_raw.is_absolute():
        resolved = candidate_raw.resolve()
    else:
        resolved = (root / candidate_raw).resolve()
    root_resolved = root.resolve()
    try:
        resolved.relative_to(root_resolved)
    except ValueError as exc:
        raise VoicePackError(
            "path_traversal_blocked",
            f"Đường dẫn '{raw_path}' vượt ra ngoài thư mục gói giọng '{root_resolved}'.",
            status_code=400,
        ) from exc
    return resolved


def _detect_pack_python(pack_root: Path) -> Path:
    """Locate the isolated `.venv` Python executable inside `pack_root`."""
    candidates = (
        [
            pack_root / ".venv" / "Scripts" / "python.exe",
            pack_root / ".venv" / "bin" / "python",
        ]
        if sys.platform.startswith("win")
        else [
            pack_root / ".venv" / "bin" / "python",
            pack_root / ".venv" / "Scripts" / "python.exe",
        ]
    )
    for candidate in candidates:
        if candidate.is_file():
            return candidate.resolve()
    raise VoicePackError(
        "voice_pack_python_missing",
        (
            "Không tìm thấy môi trường Python (.venv) trong thư mục gói giọng. "
            "Hãy kiểm tra `.venv/Scripts/python.exe` bên trong thư mục bạn đã chọn."
        ),
        status_code=400,
    )


def _parse_variants(pack_root: Path, raw_variants: Any) -> list[VoicePackVariant]:
    items: list[tuple[str, dict[str, Any]]] = []
    if isinstance(raw_variants, dict):
        for key, value in raw_variants.items():
            if isinstance(value, dict):
                items.append((str(key).strip(), value))
    elif isinstance(raw_variants, list):
        for value in raw_variants:
            if isinstance(value, dict):
                vid = str(value.get("id") or value.get("name") or "").strip()
                if vid:
                    items.append((vid, value))

    variants: list[VoicePackVariant] = []
    for vid, entry in items:
        if not vid:
            continue
        raw_gpt = str(entry.get("gpt_path") or entry.get("gpt") or "").strip()
        raw_sovits = str(entry.get("sovits_path") or entry.get("sovits") or "").strip()
        gpt_resolved = _safe_resolve_within(pack_root, raw_gpt) if raw_gpt else None
        sovits_resolved = _safe_resolve_within(pack_root, raw_sovits) if raw_sovits else None
        exists = bool(
            gpt_resolved is not None
            and sovits_resolved is not None
            and gpt_resolved.is_file()
            and sovits_resolved.is_file()
        )
        variants.append(
            VoicePackVariant(
                id=vid,
                gpt_path=str(gpt_resolved) if gpt_resolved is not None else "",
                sovits_path=str(sovits_resolved) if sovits_resolved is not None else "",
                exists=exists,
            )
        )
    return variants


def _read_sibling_prompt_text(audio_path: Path) -> str:
    txt_path = audio_path.with_suffix(".txt")
    if txt_path.is_file():
        with contextlib.suppress(OSError):
            return txt_path.read_text(encoding="utf-8").strip()
    return ""


def _parse_references(
    pack_root: Path,
    refs_dir: Path,
    raw_references: Any,
) -> list[VoicePackReference]:
    items: list[tuple[str, dict[str, Any]]] = []
    if isinstance(raw_references, dict):
        for key, value in raw_references.items():
            if isinstance(value, dict):
                items.append((str(key).strip(), value))
            elif isinstance(value, str):
                items.append((str(key).strip(), {"prompt_text": value}))
    elif isinstance(raw_references, list):
        for value in raw_references:
            if isinstance(value, dict):
                name = str(value.get("name") or value.get("id") or "").strip()
                if name:
                    items.append((name, value))

    references: list[VoicePackReference] = []
    for name, entry in items:
        if not name:
            continue
        raw_audio = str(
            entry.get("audio_path") or entry.get("path") or entry.get("file") or ""
        ).strip()
        if raw_audio:
            audio_resolved = _safe_resolve_within(pack_root, raw_audio)
        else:
            filename = name if name.lower().endswith(".wav") else f"{name}.wav"
            audio_resolved = _safe_resolve_within(pack_root, str(Path("references") / filename))

        prompt_text = str(
            entry.get("prompt_text") or entry.get("text") or entry.get("transcript") or ""
        ).strip()
        if not prompt_text:
            prompt_text = _read_sibling_prompt_text(audio_resolved)

        raw_seconds = entry.get("seconds") or entry.get("duration")
        seconds: float | None = None
        if isinstance(raw_seconds, (int, float)) and not isinstance(raw_seconds, bool):
            seconds = float(raw_seconds)

        references.append(
            VoicePackReference(
                name=name,
                audio_path=str(audio_resolved),
                prompt_text=prompt_text,
                seconds=seconds,
                exists=audio_resolved.is_file(),
            )
        )

    if refs_dir.is_dir():
        seen_paths = {os.path.normcase(str(Path(ref.audio_path).resolve())) for ref in references}
        for wav_file in sorted(refs_dir.glob("*.wav"), key=lambda p: p.name.lower()):
            resolved_wav = _safe_resolve_within(pack_root, str(wav_file.relative_to(pack_root)))
            norm_key = os.path.normcase(str(resolved_wav))
            if norm_key in seen_paths:
                continue
            seen_paths.add(norm_key)
            references.append(
                VoicePackReference(
                    name=wav_file.stem,
                    audio_path=str(resolved_wav),
                    prompt_text=_read_sibling_prompt_text(resolved_wav),
                    seconds=None,
                    exists=True,
                )
            )
    return references


def inspect_voice_pack(pack_dir: str) -> VoicePackInspectionResult:
    """Inspect a BYOV GPT-SoVITS voice pack directory and validate structure."""
    clean_dir = pack_dir.strip() if isinstance(pack_dir, str) else ""
    if not clean_dir:
        raise VoicePackError(
            "voice_pack_missing",
            "Vui lòng nhập đường dẫn thư mục gói giọng GPT-SoVITS.",
            status_code=400,
        )

    pack_root = Path(clean_dir).expanduser().resolve()
    if not pack_root.is_dir():
        raise VoicePackError(
            "voice_pack_not_found",
            f"Không tìm thấy thư mục gói giọng tại '{pack_root}'.",
            status_code=404,
        )

    manifest_path = _safe_resolve_within(pack_root, "manifest.json")
    if not manifest_path.is_file():
        raise VoicePackError(
            "voice_pack_manifest_missing",
            f"Thiếu file manifest.json trong '{pack_root}'.",
            status_code=400,
        )

    api_v2_path = _safe_resolve_within(pack_root, "runtime_source/api_v2.py")
    if not api_v2_path.is_file():
        raise VoicePackError(
            "voice_pack_runtime_missing",
            f"Thiếu runtime_source/api_v2.py trong '{pack_root}'.",
            status_code=400,
        )

    refs_dir = _safe_resolve_within(pack_root, "references")
    if not refs_dir.is_dir():
        raise VoicePackError(
            "voice_pack_references_missing",
            f"Thiếu thư mục references/ trong '{pack_root}'.",
            status_code=400,
        )

    python_exe = _detect_pack_python(pack_root)

    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise VoicePackError(
            "voice_pack_manifest_invalid",
            f"Không thể đọc manifest.json hợp lệ: {exc}",
            status_code=400,
        ) from exc

    if not isinstance(manifest, dict):
        raise VoicePackError(
            "voice_pack_manifest_invalid",
            "manifest.json phải là một JSON object.",
            status_code=400,
        )

    variants = _parse_variants(pack_root, manifest.get("variants"))
    references = _parse_references(pack_root, refs_dir, manifest.get("references"))

    default_variant = str(manifest.get("default_variant") or "").strip()
    if not default_variant and variants:
        default_variant = variants[0].id

    existing_variant_ids = [v.id for v in variants if v.exists]
    if "A" in existing_variant_ids:
        recommended_variant = "A"
    elif default_variant and default_variant in existing_variant_ids:
        recommended_variant = default_variant
    elif existing_variant_ids:
        recommended_variant = existing_variant_ids[0]
    else:
        recommended_variant = default_variant or "A"

    existing_ref_names = [r.name for r in references if r.exists]
    if "reference3" in existing_ref_names:
        recommended_reference = "reference3"
    elif existing_ref_names:
        recommended_reference = existing_ref_names[0]
    elif references:
        recommended_reference = references[0].name
    else:
        recommended_reference = ""

    return VoicePackInspectionResult(
        pack_dir=str(pack_root),
        character=str(manifest.get("character") or pack_root.name),
        architecture=str(manifest.get("architecture") or "gpt-sovits-v2"),
        default_variant=default_variant or recommended_variant,
        variants=variants,
        references=references,
        recommended_variant=recommended_variant,
        recommended_reference=recommended_reference,
        recommended_precision="fp32",
        python_executable=str(python_exe),
    )


def _validate_port(port: int) -> int:
    if not isinstance(port, int) or isinstance(port, bool) or not (1024 <= port <= 65535):
        raise VoicePackError(
            "invalid_port",
            "Cổng máy chủ giọng nói phải nằm trong khoảng 1024..65535.",
            status_code=400,
        )
    return port


def extract_loopback_port(base_url: str | None, default_port: int = 9880) -> tuple[str, int]:
    """Validate loopback URL and extract `(normalized_base_url, port)`."""
    if not base_url or not base_url.strip():
        return f"http://127.0.0.1:{default_port}", default_port
    clean_url = validate_local_loopback_url(base_url)
    parsed = urlparse(clean_url)
    port = parsed.port or (443 if parsed.scheme == "https" else 80)
    return clean_url, port


_extract_loopback_port = extract_loopback_port


class GPTSoVitsServerManager:
    """Lifecycle manager for the local GPT-SoVITS loopback server subprocess."""

    def __init__(
        self,
        *,
        startup_timeout_seconds: float = 90.0,
        poll_interval_seconds: float = 0.4,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self._lock = asyncio.Lock()
        self._startup_timeout_seconds = startup_timeout_seconds
        self._poll_interval_seconds = poll_interval_seconds
        self._transport = transport
        self._process: asyncio.subprocess.Process | None = None
        self._stderr_lines: deque[str] = deque(maxlen=40)
        self._stderr_task: asyncio.Task[None] | None = None
        self._state: ServerStateLiteral = "stopped"
        self._port: int = 9880
        self._base_url: str = "http://127.0.0.1:9880"
        self._pack_dir: str | None = None
        self._variant: str | None = None
        self._precision: Literal["fp32", "fp16"] | None = None
        self._last_error: str | None = None

    def is_starting(self) -> bool:
        """Return True while the managed GPT-SoVITS server is booting."""
        return self._state == "starting"

    def record_boot_error(self, message: str) -> None:
        """Record a non-fatal auto-start failure without masking running state."""
        if self._state != "running":
            self._state = "error"
            self._last_error = message

    def _is_managed_process_alive(self) -> bool:
        return self._process is not None and self._process.returncode is None

    async def _probe_loopback(self, base_url: str, *, timeout: float = 1.5) -> bool:
        try:
            async with httpx.AsyncClient(
                timeout=httpx.Timeout(timeout),
                follow_redirects=False,
                transport=self._transport,
            ) as client:
                resp = await client.get(base_url)
                return resp.status_code < 500
        except httpx.HTTPError:
            return False

    async def _switch_weights_on_running_server(
        self,
        base_url: str,
        variant: VoicePackVariant,
    ) -> None:
        try:
            async with httpx.AsyncClient(
                timeout=httpx.Timeout(15.0),
                follow_redirects=False,
                transport=self._transport,
            ) as client:
                gpt_resp = await client.get(
                    f"{base_url}/set_gpt_weights",
                    params={"weights_path": variant.gpt_path},
                )
                if gpt_resp.status_code >= 400:
                    raise VoicePackError(
                        "weight_switch_failed",
                        f"Không thể đổi trọng số GPT sang phiên bản {variant.id} (HTTP {gpt_resp.status_code}).",
                        status_code=502,
                    )
                sovits_resp = await client.get(
                    f"{base_url}/set_sovits_weights",
                    params={"weights_path": variant.sovits_path},
                )
                if sovits_resp.status_code >= 400:
                    raise VoicePackError(
                        "weight_switch_failed",
                        f"Không thể đổi trọng số SoVITS sang phiên bản {variant.id} (HTTP {sovits_resp.status_code}).",
                        status_code=502,
                    )
        except httpx.HTTPError as exc:
            raise VoicePackError(
                "weight_switch_failed",
                f"Lỗi kết nối khi đổi phiên bản giọng nói: {exc}",
                status_code=502,
            ) from exc

    @staticmethod
    def _build_managed_config(
        pack_root: Path,
        *,
        variant: VoicePackVariant,
        precision: Literal["fp32", "fp16"],
        device: Literal["cuda", "cpu"],
    ) -> Path:
        cfg_path = _safe_resolve_within(pack_root, "active_inference_managed.yaml")
        is_half = precision == "fp16"

        def _find_pretrained_dir(name: str) -> Path | None:
            for base in (
                pack_root / "shared",
                pack_root / "models",
                pack_root / "runtime_source" / "GPT_SoVITS" / "pretrained_models",
            ):
                candidate = base / name
                if candidate.is_dir():
                    return candidate.resolve()
            return None

        bert_dir = _find_pretrained_dir("chinese-roberta-wwm-ext-large")
        cnhubert_dir = _find_pretrained_dir("chinese-hubert-base")
        custom_cfg: dict[str, Any] = {
            "version": "v2",
            "device": device,
            "is_half": is_half,
            "t2s_weights_path": variant.gpt_path,
            "vits_weights_path": variant.sovits_path,
        }
        if bert_dir is not None:
            custom_cfg["bert_base_path"] = str(bert_dir)
        if cnhubert_dir is not None:
            custom_cfg["cnhuhbert_base_path"] = str(cnhubert_dir)

        payload: dict[str, Any] = {
            "version": "v2",
            "custom": custom_cfg,
        }

        cfg_path.write_text(
            yaml.safe_dump(payload, allow_unicode=True, sort_keys=False),
            encoding="utf-8",
        )
        return cfg_path

    @staticmethod
    def _build_isolated_env(pack_root: Path) -> dict[str, str]:
        env = dict(os.environ)
        tmp_dir = (pack_root / ".tmp").resolve()
        hf_dir = (pack_root / ".cache" / "huggingface").resolve()
        torch_dir = (pack_root / ".cache" / "torch").resolve()
        nltk_dir = (pack_root / "nltk_data").resolve()

        tmp_dir.mkdir(parents=True, exist_ok=True)
        hf_dir.mkdir(parents=True, exist_ok=True)
        torch_dir.mkdir(parents=True, exist_ok=True)
        nltk_dir.mkdir(parents=True, exist_ok=True)

        env["TEMP"] = str(tmp_dir)
        env["TMP"] = str(tmp_dir)
        env["HF_HOME"] = str(hf_dir)
        env["TORCH_HOME"] = str(torch_dir)
        if any(nltk_dir.iterdir()) or not env.get("NLTK_DATA", "").strip():
            env["NLTK_DATA"] = str(nltk_dir)
        env["PYTHONUTF8"] = "1"
        env["PYTHONIOENCODING"] = "utf-8"
        return env

    def _current_status_unlocked(
        self,
        *,
        base_url: str | None = None,
        external_alive: bool = False,
    ) -> GptSovitsServerStatus:
        resolved_url = base_url or self._base_url
        managed_alive = self._is_managed_process_alive()
        if managed_alive and self._state == "running":
            return GptSovitsServerStatus(
                state="running",
                managed=True,
                base_url=resolved_url,
                pack_dir=self._pack_dir,
                variant=self._variant,
                precision=self._precision,
                pid=self._process.pid if self._process else None,
                last_error=None,
            )
        if managed_alive and self._state == "starting":
            return GptSovitsServerStatus(
                state="starting",
                managed=True,
                base_url=resolved_url,
                pack_dir=self._pack_dir,
                variant=self._variant,
                precision=self._precision,
                pid=self._process.pid if self._process else None,
                last_error=None,
            )
        if external_alive:
            return GptSovitsServerStatus(
                state="external_running",
                managed=False,
                base_url=resolved_url,
                pack_dir=self._pack_dir,
                variant=self._variant,
                precision=self._precision,
                pid=None,
                last_error=None,
            )
        return GptSovitsServerStatus(
            state="error" if self._state == "error" and self._last_error else "stopped",
            managed=False,
            base_url=resolved_url,
            pack_dir=self._pack_dir,
            variant=self._variant,
            precision=self._precision,
            pid=None,
            last_error=self._last_error,
        )

    async def get_status(self, *, base_url: str | None = None) -> GptSovitsServerStatus:
        """Return current server status without blocking on long-running start_server locks."""
        target_url, _ = _extract_loopback_port(base_url, self._port)
        if self._is_managed_process_alive() and self._state in ("running", "starting"):
            return self._current_status_unlocked(base_url=target_url)
        if self._state == "starting":
            return GptSovitsServerStatus(
                state="starting",
                managed=True,
                base_url=target_url,
                pack_dir=self._pack_dir,
                variant=self._variant,
                precision=self._precision,
                pid=self._process.pid if self._process else None,
                last_error=None,
            )
        external_alive = await self._probe_loopback(target_url, timeout=1.2)
        if self._is_managed_process_alive() and self._state in ("running", "starting"):
            return self._current_status_unlocked(base_url=target_url)
        return self._current_status_unlocked(
            base_url=target_url,
            external_alive=external_alive,
        )

    async def start_server(
        self,
        *,
        pack_dir: str,
        variant: str | None = None,
        precision: Literal["fp32", "fp16"] = "fp32",
        device: Literal["cuda", "cpu"] = "cuda",
        port: int = 9880,
    ) -> GptSovitsServerStatus:
        """Start or reconfigure the local GPT-SoVITS loopback server."""
        safe_port = _validate_port(port)
        base_url = f"http://127.0.0.1:{safe_port}"
        inspection = inspect_voice_pack(pack_dir)
        pack_root = Path(inspection.pack_dir)

        selected_variant_id = (variant or inspection.recommended_variant).strip()
        selected_variant = next(
            (v for v in inspection.variants if v.id == selected_variant_id),
            None,
        )
        if selected_variant is None or not selected_variant.exists:
            raise VoicePackError(
                "voice_pack_variant_missing",
                f"Không tìm thấy đầy đủ file trọng số cho phiên bản '{selected_variant_id}'.",
                status_code=400,
            )

        async with self._lock:
            if self._is_managed_process_alive() and self._port == safe_port:
                if self._pack_dir == inspection.pack_dir and self._precision == precision:
                    if self._variant != selected_variant.id:
                        await self._switch_weights_on_running_server(base_url, selected_variant)
                        self._variant = selected_variant.id
                    self._state = "running"
                    self._last_error = None
                    return self._current_status_unlocked(base_url=base_url)
                await self._stop_server_unlocked(safe_port)
            elif self._is_managed_process_alive():
                await self._stop_server_unlocked(self._port)
            else:
                if await self._probe_loopback(base_url, timeout=1.2):
                    self._state = "external_running"
                    self._last_error = None
                    return self._current_status_unlocked(
                        base_url=base_url,
                        external_alive=True,
                    )

            cfg_path = self._build_managed_config(
                pack_root,
                variant=selected_variant,
                precision=precision,
                device=device,
            )
            env = self._build_isolated_env(pack_root)
            runtime_dir = _safe_resolve_within(pack_root, "runtime_source")

            self._state = "starting"
            self._port = safe_port
            self._base_url = base_url
            self._pack_dir = inspection.pack_dir
            self._variant = selected_variant.id
            self._precision = precision
            self._last_error = None

            try:
                proc = await asyncio.create_subprocess_exec(
                    inspection.python_executable,
                    "api_v2.py",
                    "-c",
                    str(cfg_path),
                    "-a",
                    "127.0.0.1",
                    "-p",
                    str(safe_port),
                    cwd=str(runtime_dir),
                    env=env,
                    stdout=asyncio.subprocess.DEVNULL,
                    stderr=asyncio.subprocess.PIPE,
                )
            except OSError as exc:
                self._state = "error"
                self._last_error = f"Không thể khởi chạy máy chủ GPT-SoVITS: {exc}"
                raise VoicePackError(
                    "server_spawn_failed",
                    self._last_error,
                    status_code=500,
                ) from exc

            self._process = proc
            self._stderr_lines.clear()
            if proc.stderr is not None:
                self._stderr_task = asyncio.create_task(self._drain_stderr(proc.stderr))
            deadline = time.monotonic() + self._startup_timeout_seconds
            while time.monotonic() < deadline:
                if proc.returncode is not None:
                    await self._cancel_stderr_task()
                    stderr_tail = " | ".join(list(self._stderr_lines)[-4:])
                    self._process = None
                    self._state = "error"
                    self._last_error = (
                        "Máy chủ GPT-SoVITS bị thoát sớm khi khởi động."
                        + (f" Chi tiết: {stderr_tail}" if stderr_tail else "")
                    )
                    raise VoicePackError(
                        "server_crashed_on_startup",
                        self._last_error,
                        status_code=500,
                    )
                if await self._probe_loopback(base_url, timeout=1.0):
                    self._state = "running"
                    self._last_error = None
                    return self._current_status_unlocked(base_url=base_url)
                await asyncio.sleep(self._poll_interval_seconds)

            await self._stop_server_unlocked(safe_port)
            self._state = "error"
            self._last_error = (
                f"Máy chủ GPT-SoVITS không phản hồi sau {int(self._startup_timeout_seconds)} giây."
            )
            raise VoicePackError(
                "server_startup_timeout",
                self._last_error,
                status_code=504,
            )

    async def _drain_stderr(self, stream: asyncio.StreamReader) -> None:
        """Continuously drain subprocess stderr into a bounded buffer to prevent pipe deadlock."""
        with contextlib.suppress(OSError, ValueError):
            while True:
                line = await stream.readline()
                if not line:
                    break
                decoded = line.decode("utf-8", errors="replace").strip()
                if decoded:
                    self._stderr_lines.append(decoded)

    async def _cancel_stderr_task(self) -> None:
        task = self._stderr_task
        self._stderr_task = None
        if task is not None:
            if not task.done():
                task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task

    async def _terminate_process_tree_windows(self, pid: int) -> None:
        """Force-terminate a Windows process and all child processes (e.g., `uv` -> `python`)."""
        with contextlib.suppress(OSError, TimeoutError):
            killer = await asyncio.create_subprocess_exec(
                "taskkill",
                "/F",
                "/T",
                "/PID",
                str(pid),
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.DEVNULL,
            )
            await asyncio.wait_for(killer.wait(), timeout=3.0)

    async def _stop_server_unlocked(self, port: int) -> None:
        target_url = f"http://127.0.0.1:{port}/control"
        with contextlib.suppress(httpx.HTTPError):
            async with httpx.AsyncClient(
                timeout=httpx.Timeout(3.0),
                follow_redirects=False,
                transport=self._transport,
            ) as client:
                await client.get(target_url, params={"command": "exit"})

        proc = self._process
        if proc is not None:
            if proc.returncode is None:
                try:
                    await asyncio.wait_for(proc.wait(), timeout=3.0)
                except TimeoutError:
                    if os.name == "nt" and isinstance(proc.pid, int) and proc.pid > 0:
                        await self._terminate_process_tree_windows(proc.pid)
                    if proc.returncode is None:
                        with contextlib.suppress(ProcessLookupError):
                            proc.terminate()
                        try:
                            await asyncio.wait_for(proc.wait(), timeout=3.0)
                        except TimeoutError:
                            with contextlib.suppress(ProcessLookupError):
                                proc.kill()
                            with contextlib.suppress(Exception):
                                await proc.wait()
            self._process = None
        await self._cancel_stderr_task()
        self._state = "stopped"

    async def stop_server(self, *, port: int | None = None) -> GptSovitsServerStatus:
        """Stop the local GPT-SoVITS loopback server and release VRAM."""
        async with self._lock:
            target_port = _validate_port(port) if port is not None else self._port
            await self._stop_server_unlocked(target_port)
            self._last_error = None
            return self._current_status_unlocked(base_url=f"http://127.0.0.1:{target_port}")

    async def shutdown(self) -> None:
        """Terminate any managed server subprocess on application shutdown."""
        async with self._lock:
            if self._is_managed_process_alive() or self._state in ("running", "starting"):
                await self._stop_server_unlocked(self._port)
