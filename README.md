# Remote Desktop P2P

Điều khiển máy Linux này từ điện thoại hoặc PC khác qua trình duyệt web. Truyền dữ liệu trực tiếp giữa hai máy — không qua server bên thứ 3.

## Yêu cầu

- Linux với phiên X11 (Wayland không hỗ trợ tốt cho `pynput` / `mss`).
  - Kiểm tra: `echo $XDG_SESSION_TYPE` — phải là `x11`.
  - Trên Ubuntu, chọn "Ubuntu on Xorg" ở màn hình đăng nhập nếu đang dùng Wayland.
- Python 3.10+

## Cài đặt

```bash
cd /home/baobao/Projects/app_remot
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
```

## Tạo cert tự ký (cho HTTPS — khuyến nghị)

HTTPS giúp trình duyệt cho phép paste clipboard, fullscreen keyboard, và là an toàn hơn nhiều trên mạng public.

```bash
mkdir -p certs
openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \
  -keyout certs/key.pem -out certs/cert.pem \
  -subj "/CN=remote-desktop"
```

## Chạy server

```bash
export REMOTE_PASSWORD='mat-khau-manh-cua-ban'
python server.py --cert certs/cert.pem --key certs/key.pem
```

Tùy chọn:
- `--port 8443` — port lắng nghe (mặc định 8443)
- `--fps 20` — số frame/giây (giảm nếu mạng yếu)
- `--quality 60` — chất lượng JPEG 1–95
- `--scale 0.75` — thu nhỏ độ phân giải khi truyền (giảm bandwidth)

Bỏ `--cert/--key` nếu muốn chạy HTTP plain (chỉ nên dùng trong LAN tin cậy).

## Mở port ra internet (port forwarding)

1. Tìm IP nội bộ của máy này: `hostname -I`.
2. Vào trang admin của router (thường http://192.168.1.1).
3. Tìm mục "Port Forwarding" / "Virtual Server".
4. Thêm rule: external port `8443` → internal IP `<máy này>` port `8443`, giao thức TCP.
5. Tìm IP public: `curl -s ifconfig.me`.
6. Truy cập từ điện thoại/PC khác: `https://<IP public>:8443`.

**Khuyến nghị**: dùng DDNS (DuckDNS, No-IP, Cloudflare DNS) để có domain cố định thay vì nhớ IP. IP public thay đổi sẽ làm bạn không truy cập được.

## Sử dụng

1. Mở `https://<host>:8443` trên thiết bị điều khiển.
2. Trình duyệt sẽ cảnh báo cert tự ký — chọn "Advanced" → "Proceed" (chỉ cần làm lần đầu).
3. Nhập password (giá trị bạn đã set ở `REMOTE_PASSWORD`).
4. Sau khi vào, click vào màn hình để focus và bắt đầu điều khiển.

### Phím tắt và chức năng

- **Chuột**: di chuyển, click trái/phải/giữa, scroll — đều hoạt động.
- **Bàn phím**: bấm vào màn hình rồi gõ. Trên mobile, nhấn nút "⌨ Bàn phím" để mở bàn phím ảo.
- **Paste**: nút "📋 Paste" — đẩy clipboard từ client sang host.
- **Fullscreen**: nút "⛶ Fullscreen" — full màn hình client.

## Bảo mật

- **LUÔN dùng HTTPS** khi mở ra internet. Password đi qua plain HTTP có thể bị nghe lén.
- Đặt password mạnh (32+ ký tự ngẫu nhiên).
- Cân nhắc đổi port mặc định khỏi `8443` để giảm scan tự động.
- Server có rate-limit nhẹ (delay 1 giây mỗi lần login sai). Nếu bị brute-force, đặt thêm `fail2ban` hoặc giới hạn IP ở router.
- Không có 3rd-party server nào — toàn bộ traffic đi thẳng giữa hai máy của bạn.

## Giới hạn đã biết

- Wayland chưa hỗ trợ: cần phiên X11.
- Audio: chưa truyền âm thanh.
- Multi-monitor: chỉ capture monitor primary.
- Hiệu năng: MJPEG đơn giản, ổn ở 20 fps độ phân giải 1080p qua mạng nội bộ / WAN tốc độ tốt. Để mượt hơn cần WebRTC/H.264 — có thể nâng cấp sau.

## File trong project

- `server.py` — Python host (aiohttp + mss + pynput).
- `static/index.html`, `client.js`, `style.css` — web client.
- `requirements.txt` — Python deps.
