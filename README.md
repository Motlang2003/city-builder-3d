# City Builder 3D — Thành Phố Giả Lập

Mô phỏng xây dựng thành phố 3D tương tác trên hòn đảo giữa đại dương, viết bằng **Three.js** (không cần build, không cần npm install).

## Tính năng

- Xây dựng: đường phố, nhà, chung cư, tháp văn phòng, công viên, phá dỡ
- Môi trường sống động: đảo giữa biển với sóng nước shader, bầu trời chuyển ngày/đêm có mặt trời, mặt trăng, sao, mây trôi, đồi núi xa xa, cây cối và đá tự nhiên
- Xe hơi tự lái trên mạng đường (đèn pha sáng về đêm)
- Kinh tế đơn giản: ngân sách, dân số, thuế thu mỗi 3 giây
- Lưu / tải thành phố (localStorage), hoàn tác (Ctrl+Z)

## Chạy thử

Cần serve qua HTTP (ES modules):

```bash
python3 -m http.server 8123
# mở http://localhost:8123
```

## Điều khiển

| Thao tác | Chức năng |
|---|---|
| Kéo chuột trái | Xoay camera |
| Lăn chuột | Thu phóng |
| Kéo chuột phải | Di chuyển camera |
| Click trái | Đặt / phá công trình |
| Shift + kéo | Vẽ đường liên tục |
| Phím 1–6 | Đổi nhanh công cụ |
| D | Ngày / đêm |
| Ctrl+Z | Hoàn tác |

## Deploy (Vercel)

Site tĩnh thuần, `index.html` nằm ngay **gốc repo** — import repo vào Vercel với thiết lập mặc định là chạy ngay:
- Framework Preset: *Other*
- Build Command: *(để trống)*
- Output Directory: *(để trống)*
- Root Directory: *(để trống — KHÔNG đặt gì)*

Mỗi lần `git push` lên `main` là Vercel tự động deploy lại.

