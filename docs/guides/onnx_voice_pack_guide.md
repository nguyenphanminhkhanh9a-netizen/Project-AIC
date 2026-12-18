# Hướng dẫn Đóng gói Character Voice Pack ONNX (Style-Bert-VITS2)

Tài liệu này hướng dẫn cách chuẩn bị và cài đặt **Voice Pack ONNX** cho nhân vật (ví dụ `miku_nakano`) để Project AIC đọc trực tiếp giọng tiếng Nhật (`ja-JP`) bằng `onnxruntime` (DirectML GPU trên Windows hoặc CPU) ngay trên máy — đây là động cơ giọng nói cục bộ duy nhất của ứng dụng (kết hợp bộ thổi hồn ngữ điệu DeBERTa ONNX).

---

## 1. Cấu trúc thư mục chuẩn (ADR-004)

Đặt toàn bộ file giọng nói vào thư mục `voice/` bên trong Character Pack tương ứng:

```text
backend/app/resources/characters/<character_id>/voice/
├── voice.onnx            # Model Style-Bert-VITS2 đã xuất sang ONNX
├── config.json           # Cấu hình sampling_rate, symbols, style2id & emotion_to_style
├── style_vectors.npy     # Mảng NumPy 2D [num_styles, dim] (float32)
└── voice_manifest.json   # (Khuyên dùng) SHA-256 kiểm tra toàn vẹn voice.onnx
```

> **Lưu ý bản quyền:** Tuyệt đối **không commit** file `.onnx`, `.npy` weights hoặc file âm thanh mẫu bản quyền lên Git repository.

---

## 2. Định dạng `config.json` & Ánh xạ cảm xúc (`emotion_to_style`)

Project AIC truyền trực tiếp `emotion` (`neutral`, `happy`, `shy`, `pout`, `comforting`) và `intensity` (`0.0..1.0`) từ mỗi lượt trả lời sang `OnnxStyleBertVits2TTSProvider`:

```json
{
  "sampling_rate": 44100,
  "symbols": ["_", "^", "$", "a", "i", "u", "e", "o", "k", "s", "t", "n", "h", "m", "y", "r", "w", "N"],
  "style2id": {
    "Neutral": 0,
    "Happy": 1,
    "Shy": 2,
    "Angry": 3,
    "Gentle": 4
  },
  "emotion_to_style": {
    "neutral": "Neutral",
    "happy": "Happy",
    "shy": "Shy",
    "pout": "Angry",
    "comforting": "Gentle"
  }
}
```

- Khi `intensity` nằm giữa `0.0` và `1.0`, provider sẽ pha trộn tuyến tính giữa vector `Neutral` và vector cảm xúc đích để giọng nói lên xuống tự nhiên.

---

## 3. Tạo `voice_manifest.json` (Xác minh SHA-256)

Trên Windows PowerShell, lấy mã băm SHA-256 của `voice.onnx`:

```powershell
Get-FileHash .\voice.onnx -Algorithm SHA256
```

Sau đó tạo file `voice_manifest.json`:

```json
{
  "schema_version": "1.0",
  "engine": "style-bert-vits2-onnx",
  "sha256": "<dán-chuỗi-64-ký-tự-hex-chữ-thường-vào-đây>"
}
```

Nếu `voice.onnx` bị hỏng hoặc bị thay đổi sai khác với `sha256`, Project AIC sẽ từ chối nạp model ngay để đảm bảo an toàn.

---

## 4. Cài đặt gói G2P tiếng Nhật & Kiểm tra trên App

1. Cài thêm optional extra `tts-onnx` (`pyopenjtalk-plus`) trong `backend/`:
   ```powershell
   cd "d:\Project AIC\backend"
   uv sync --extra tts-onnx
   ```
2. Mở Project AIC → **Cài đặt → Giọng nói & Micro → Gói giọng ONNX (Style-Bert-VITS2)** → bấm **Nhập gói giọng (.zip / .aicvoice)** (hoặc tải gói mặc định chính thức ngay bên dưới). Nếu đặt gói ở thư mục ngoài ổ đĩa, mở ngăn gập **Tùy chỉnh nâng cao** → nhập đường dẫn thư mục ngoài và bấm **Quét gói ONNX**, sau đó bấm **Lưu & Kích hoạt ONNX**.
