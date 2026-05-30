"""Remote desktop server: stream screen + receive input via WebSocket.

Usage:
    REMOTE_PASSWORD=yourpass python server.py [--host 0.0.0.0] [--port 8443]
                                              [--quality 60] [--fps 20]
                                              [--scale 1.0] [--cert cert.pem --key key.pem]

After starting, open https://<your-ip>:8443 on phone/PC browser.
For internet access, port-forward the chosen port on your router to this machine.
"""

import argparse
import asyncio
import io
import json
import logging
import os
import secrets
import ssl
import struct
import sys
import zlib
from pathlib import Path

from aiohttp import WSMsgType, web
from PIL import Image
from pynput.keyboard import Controller as KeyboardCtl, Key, KeyCode
from pynput.mouse import Button, Controller as MouseCtl

try:
    import mss
except ImportError:
    print("Missing dependency: mss. Run: pip install -r requirements.txt", file=sys.stderr)
    raise

log = logging.getLogger("remote")

STATIC_DIR = Path(__file__).parent / "static"

# Map of browser KeyboardEvent.key/code -> pynput Key
SPECIAL_KEYS = {
    "Enter": Key.enter, "Escape": Key.esc, "Backspace": Key.backspace,
    "Tab": Key.tab, "CapsLock": Key.caps_lock, "Shift": Key.shift,
    "Control": Key.ctrl, "Alt": Key.alt, "Meta": Key.cmd, "ContextMenu": Key.menu,
    "ArrowUp": Key.up, "ArrowDown": Key.down, "ArrowLeft": Key.left, "ArrowRight": Key.right,
    "Home": Key.home, "End": Key.end, "PageUp": Key.page_up, "PageDown": Key.page_down,
    "Insert": Key.insert, "Delete": Key.delete,
    "F1": Key.f1, "F2": Key.f2, "F3": Key.f3, "F4": Key.f4, "F5": Key.f5,
    "F6": Key.f6, "F7": Key.f7, "F8": Key.f8, "F9": Key.f9, "F10": Key.f10,
    "F11": Key.f11, "F12": Key.f12,
    " ": Key.space, "Space": Key.space,
}

MOUSE_BUTTONS = {0: Button.left, 1: Button.middle, 2: Button.right}


def resolve_key(name: str):
    if name in SPECIAL_KEYS:
        return SPECIAL_KEYS[name]
    if len(name) == 1:
        return KeyCode.from_char(name)
    return None


class ScreenStreamer:
    """Captures the primary monitor in a background thread, exposes latest JPEG."""

    def __init__(self, quality: int, fps: int, scale: float):
        self.quality = quality
        self.interval = 1.0 / max(1, fps)
        self.scale = scale
        self.latest: bytes | None = None
        self.frame_id = 0
        self.width = 0           # captured monitor pixel width
        self.height = 0          # captured monitor pixel height
        self.origin_x = 0        # captured monitor offset in virtual desktop
        self.origin_y = 0
        self.cond = asyncio.Condition()
        self._stop = asyncio.Event()
        self._last_crc = 0

    async def run(self):
        loop = asyncio.get_running_loop()
        while not self._stop.is_set():
            result = await loop.run_in_executor(None, self._grab)
            if result is not None:
                jpeg, w, h, ox, oy = result
                async with self.cond:
                    self.latest = jpeg
                    self.width, self.height = w, h
                    self.origin_x, self.origin_y = ox, oy
                    self.frame_id += 1
                    self.cond.notify_all()
            await asyncio.sleep(self.interval)

    def _grab(self):
        with mss.MSS() as sct:
            mon = sct.monitors[1]  # primary monitor
            raw = sct.grab(mon)
            crc = zlib.crc32(bytes(raw.bgra))
            if crc == self._last_crc:
                return None  # screen unchanged - skip encoding & send
            self._last_crc = crc
            img = Image.frombytes("RGB", raw.size, raw.bgra, "raw", "BGRX")
            w0, h0 = img.size
            if self.scale != 1.0:
                img = img.resize((int(w0 * self.scale), int(h0 * self.scale)), Image.BILINEAR)
            buf = io.BytesIO()
            img.save(buf, format="JPEG", quality=self.quality)
            return buf.getvalue(), w0, h0, mon["left"], mon["top"]

    def stop(self):
        self._stop.set()


class InputController:
    def __init__(self, region_provider):
        self.kb = KeyboardCtl()
        self.mouse = MouseCtl()
        # Returns (origin_x, origin_y, width, height) of the captured monitor
        # in the X virtual desktop coordinate space.
        self._region = region_provider

    def handle(self, msg: dict):
        t = msg.get("t")
        if t == "mm":  # mouse move (normalized 0..1 within captured monitor)
            ox, oy, w, h = self._region()
            self.mouse.position = (ox + int(msg["x"] * w), oy + int(msg["y"] * h))
        elif t == "md":  # mouse down
            self.mouse.press(MOUSE_BUTTONS.get(msg.get("b", 0), Button.left))
        elif t == "mu":  # mouse up
            self.mouse.release(MOUSE_BUTTONS.get(msg.get("b", 0), Button.left))
        elif t == "ms":  # mouse scroll
            self.mouse.scroll(msg.get("dx", 0), msg.get("dy", 0))
        elif t == "kd":  # key down
            k = resolve_key(msg.get("k", ""))
            if k is not None:
                self.kb.press(k)
        elif t == "ku":  # key up
            k = resolve_key(msg.get("k", ""))
            if k is not None:
                self.kb.release(k)
        elif t == "txt":  # paste text directly
            self.kb.type(msg.get("v", ""))


def make_app(password: str, streamer: ScreenStreamer, controller: InputController) -> web.Application:
    # Single random session token issued after password check; required for WS.
    session_token = secrets.token_urlsafe(32)

    async def index(_request):
        return web.FileResponse(STATIC_DIR / "index.html")

    async def login(request):
        data = await request.post()
        if data.get("password") != password:
            await asyncio.sleep(1)  # mild brute-force slowdown
            return web.json_response({"ok": False}, status=401)
        return web.json_response({"ok": True, "token": session_token})

    async def ws_handler(request):
        token = request.query.get("token", "")
        if not secrets.compare_digest(token, session_token):
            return web.Response(status=401, text="auth required")

        ws = web.WebSocketResponse(max_msg_size=4 * 1024 * 1024)
        await ws.prepare(request)
        log.info("client connected: %s", request.remote)

        # Sender task: push latest frame whenever it changes.
        async def sender():
            last_id = -1
            try:
                while not ws.closed:
                    async with streamer.cond:
                        await streamer.cond.wait_for(lambda: streamer.frame_id != last_id)
                        frame = streamer.latest
                        last_id = streamer.frame_id
                        w, h = streamer.width, streamer.height
                    if frame is None:
                        continue
                    # Binary frame format: 'F' + uint32 w + uint32 h + jpeg
                    header = b"F" + struct.pack(">II", w, h)
                    await ws.send_bytes(header + frame)
            except ConnectionResetError:
                pass

        send_task = asyncio.create_task(sender())
        try:
            async for msg in ws:
                if msg.type == WSMsgType.TEXT:
                    try:
                        data = json.loads(msg.data)
                        if data.get("t") == "p":
                            # ping: echo back the client timestamp
                            await ws.send_str(json.dumps({"t": "P", "ts": data.get("ts", 0)}))
                        else:
                            controller.handle(data)
                    except Exception as e:
                        log.warning("bad input msg: %s", e)
                elif msg.type == WSMsgType.ERROR:
                    log.warning("ws error: %s", ws.exception())
                    break
        finally:
            send_task.cancel()
            try:
                await send_task
            except asyncio.CancelledError:
                pass
            log.info("client disconnected: %s", request.remote)
        return ws

    app = web.Application()
    app.router.add_get("/", index)
    app.router.add_post("/login", login)
    app.router.add_get("/ws", ws_handler)
    app.router.add_static("/static/", STATIC_DIR)
    return app


async def main_async(args):
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")

    password = os.environ.get("REMOTE_PASSWORD")
    if not password:
        print("ERROR: set REMOTE_PASSWORD env var before starting.", file=sys.stderr)
        sys.exit(2)

    streamer = ScreenStreamer(quality=args.quality, fps=args.fps, scale=args.scale)
    controller = InputController(
        lambda: (streamer.origin_x, streamer.origin_y,
                 streamer.width or 1, streamer.height or 1)
    )
    app = make_app(password, streamer, controller)

    ssl_ctx = None
    if args.cert and args.key:
        ssl_ctx = ssl.create_default_context(ssl.Purpose.CLIENT_AUTH)
        ssl_ctx.load_cert_chain(args.cert, args.key)

    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, args.host, args.port, ssl_context=ssl_ctx)
    await site.start()

    streamer_task = asyncio.create_task(streamer.run())
    scheme = "https" if ssl_ctx else "http"
    log.info("Listening on %s://%s:%d", scheme, args.host, args.port)
    log.info("Open the URL on phone/PC, log in with REMOTE_PASSWORD.")

    try:
        await asyncio.Event().wait()  # run forever
    finally:
        streamer.stop()
        streamer_task.cancel()
        await runner.cleanup()


def parse_args():
    p = argparse.ArgumentParser(description="Remote desktop server")
    p.add_argument("--host", default="0.0.0.0")
    p.add_argument("--port", type=int, default=8443)
    p.add_argument("--quality", type=int, default=60, help="JPEG quality (1-95)")
    p.add_argument("--fps", type=int, default=20)
    p.add_argument("--scale", type=float, default=1.0, help="Downscale factor (e.g. 0.75)")
    p.add_argument("--cert", help="TLS cert PEM (optional)")
    p.add_argument("--key", help="TLS key PEM (optional)")
    return p.parse_args()


if __name__ == "__main__":
    try:
        asyncio.run(main_async(parse_args()))
    except KeyboardInterrupt:
        pass
