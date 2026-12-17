# Hướng dẫn Ký Số Phát hành & Tự Cập Nhật (Tauri 2 ed25519 Updater)

Project AIC sử dụng cơ chế xác thực chữ ký số **ed25519** tích hợp sẵn trong Tauri 2 (`tauri-plugin-updater`). Bản cài đặt nội bộ chưa gắn khóa công khai sẽ chạy ở chế độ `unconfigured` (fail-closed, không tự tải hoặc bỏ qua xác thực).

## 1. Tạo cặp khóa ký số ed25519
Chạy lệnh sau tại thư mục gốc repo (tuyệt đối không commit khóa bí mật lên Git):

```powershell
cd apps/desktop
npx tauri signer generate -w "$env:USERPROFILE\.tauri\project-aic.key"
```

Lệnh này tạo ra:
- Khóa bí mật (file `.key`) + mật khẩu bảo vệ.
- Chuỗi khóa công khai (`pubkey` dạng base64) hiển thị trên terminal.

## 2. Cấu hình GitHub Secrets cho Workflow Phát hành
Vào **Repository Settings → Secrets and variables → Actions** và thêm 3 biến:
1. `TAURI_SIGNING_PRIVATE_KEY`: Toàn bộ nội dung file `.key` vừa tạo.
2. `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`: Mật khẩu đặt khi tạo khóa (để trống nếu không đặt).
3. `AIC_UPDATER_PUBKEY`: Chuỗi khóa công khai (`pubkey`) tương ứng.

Khi tạo tag `v*.*.*`, workflow [release-windows.yml](../.github/workflows/release-windows.yml) sẽ truyền các biến trên để `scripts/build_windows_release.ps1` xuất bộ cài `.exe` kèm file chữ ký `.sig`.

## 3. Cấu trúc `latest.json` trên GitHub Releases
Tải tệp `latest.json` lên đúng bản phát hành **Latest Release** (URL mặc định: `https://github.com/nguyenphanminhkhanh9a-netizen/Project-AIC/releases/latest/download/latest.json`) với cấu trúc:

```json
{
  "version": "0.6.0",
  "notes": "Mô tả các điểm mới trong phiên bản v0.6.0",
  "pub_date": "2026-12-20T10:00:00Z",
  "platforms": {
    "windows-x86_64": {
      "signature": "<nội_dung_file_dot_sig>",
      "url": "https://github.com/nguyenphanminhkhanh9a-netizen/Project-AIC/releases/download/v0.6.0/Project.AIC_0.6.0_x64-setup.exe"
    }
  }
}
```
