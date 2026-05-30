"use strict";

const $ = (id) => document.getElementById(id);
const loginEl = $("login"), appEl = $("app");
const canvas = $("screen"), ctx = canvas.getContext("2d");
const statusEl = $("status"), fpsEl = $("fps"), pingEl = $("ping");
const hiddenInput = $("hidden-input");
const trackpadHint = $("trackpad-hint");

const TOKEN_KEY = "remote_token";

let ws = null;
let token = sessionStorage.getItem(TOKEN_KEY);
let frameCount = 0;
let lastFpsTs = performance.now();
let hostSize = { w: 1920, h: 1080 };
let reconnectAttempts = 0;
let reconnectTimer = null;
let trackpadMode = false;
let cursorNorm = { x: 0.5, y: 0.5 };  // virtual cursor in trackpad mode
let lastPingTs = 0;

// Auto-restore session if we already have a token
if (token) {
  loginEl.hidden = true;
  appEl.hidden = false;
  connect();
}

// ---------------- Auth ----------------
$("login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const password = $("password").value;
  const errEl = $("login-error");
  errEl.hidden = true;
  try {
    const fd = new FormData();
    fd.append("password", password);
    const res = await fetch("/login", { method: "POST", body: fd });
    if (!res.ok) throw new Error("Sai mật khẩu");
    const data = await res.json();
    token = data.token;
    sessionStorage.setItem(TOKEN_KEY, token);
    loginEl.hidden = true;
    appEl.hidden = false;
    connect();
  } catch (err) {
    errEl.textContent = err.message || String(err);
    errEl.hidden = false;
  }
});

// ---------------- WebSocket + auto-reconnect ----------------
function setStatus(text, klass) {
  statusEl.textContent = text;
  statusEl.classList.remove("connected", "reconnecting", "offline");
  if (klass) statusEl.classList.add(klass);
}

function connect() {
  clearTimeout(reconnectTimer);
  if (!token) { showLogin(); return; }
  setStatus(reconnectAttempts ? `reconnecting (${reconnectAttempts})` : "connecting…", "reconnecting");

  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  ws = new WebSocket(`${proto}//${location.host}/ws?token=${encodeURIComponent(token)}`);
  ws.binaryType = "arraybuffer";

  ws.addEventListener("open", () => {
    reconnectAttempts = 0;
    setStatus("connected", "connected");
  });

  ws.addEventListener("close", () => {
    setStatus("disconnected", "offline");
    if (reconnectAttempts >= 5) {
      // Likely auth invalid (server restarted) — clear and re-login
      sessionStorage.removeItem(TOKEN_KEY);
      token = null;
      showLogin();
      return;
    }
    reconnectAttempts++;
    const delay = Math.min(5000, 500 * Math.pow(1.6, reconnectAttempts));
    reconnectTimer = setTimeout(connect, delay);
  });

  ws.addEventListener("message", onMessage);
}

function showLogin() {
  loginEl.hidden = false;
  appEl.hidden = true;
}

function onMessage(ev) {
  if (typeof ev.data === "string") {
    try {
      const m = JSON.parse(ev.data);
      if (m.t === "P") {
        pingEl.textContent = `${Math.round(performance.now() - m.ts)} ms`;
      }
    } catch {}
    return;
  }
  const buf = new Uint8Array(ev.data);
  if (buf[0] !== 0x46) return; // 'F'
  const view = new DataView(ev.data);
  hostSize.w = view.getUint32(1, false);
  hostSize.h = view.getUint32(5, false);
  const blob = new Blob([buf.subarray(9)], { type: "image/jpeg" });
  const url = URL.createObjectURL(blob);
  const img = new Image();
  img.onload = () => {
    if (canvas.width !== img.width || canvas.height !== img.height) {
      canvas.width = img.width;
      canvas.height = img.height;
    }
    ctx.drawImage(img, 0, 0);
    URL.revokeObjectURL(url);
    frameCount++;
    const now = performance.now();
    if (now - lastFpsTs >= 1000) {
      fpsEl.textContent = `${frameCount} fps`;
      frameCount = 0;
      lastFpsTs = now;
    }
  };
  img.src = url;
}

function send(obj) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
}

// Ping every 2s for latency display
setInterval(() => {
  if (ws && ws.readyState === 1) {
    send({ t: "p", ts: performance.now() });
  }
}, 2000);

// ---------------- Mouse mapping ----------------
function pointerToNorm(e) {
  const r = canvas.getBoundingClientRect();
  const scale = Math.min(r.width / canvas.width, r.height / canvas.height);
  const drawW = canvas.width * scale, drawH = canvas.height * scale;
  const offX = (r.width - drawW) / 2, offY = (r.height - drawH) / 2;
  const x = (e.clientX - r.left - offX) / drawW;
  const y = (e.clientY - r.top - offY) / drawH;
  return { x: Math.max(0, Math.min(1, x)), y: Math.max(0, Math.min(1, y)) };
}

// ---------------- Direct (absolute) mode handlers ----------------
// Active pointers and their last positions, for trackpad multi-touch.
const pointers = new Map();
let trackpadGesture = null;  // { id, startX, startY, lastX, lastY, startTime, moved }
let twoFingerScroll = null;

canvas.addEventListener("pointerdown", (e) => {
  canvas.setPointerCapture(e.pointerId);
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

  if (trackpadMode) {
    if (pointers.size === 1) {
      trackpadGesture = {
        id: e.pointerId, startX: e.clientX, startY: e.clientY,
        lastX: e.clientX, lastY: e.clientY,
        startTime: performance.now(), moved: false, longPressFired: false,
      };
      // Long-press = right click
      trackpadGesture.longPressTimer = setTimeout(() => {
        if (trackpadGesture && !trackpadGesture.moved) {
          trackpadGesture.longPressFired = true;
          send({ t: "md", b: 2 });
          setTimeout(() => send({ t: "mu", b: 2 }), 40);
          if (navigator.vibrate) navigator.vibrate(30);
        }
      }, 500);
    } else if (pointers.size === 2) {
      // Begin two-finger scroll
      if (trackpadGesture && trackpadGesture.longPressTimer) clearTimeout(trackpadGesture.longPressTimer);
      trackpadGesture = null;
      twoFingerScroll = { lastY: avgY() };
    }
  } else {
    const p = pointerToNorm(e);
    send({ t: "mm", x: p.x, y: p.y });
    send({ t: "md", b: e.button });
  }
  e.preventDefault();
});

canvas.addEventListener("pointermove", (e) => {
  const prev = pointers.get(e.pointerId);
  if (prev) { prev.x = e.clientX; prev.y = e.clientY; }

  if (trackpadMode) {
    if (twoFingerScroll && pointers.size >= 2) {
      const y = avgY();
      const dy = y - twoFingerScroll.lastY;
      twoFingerScroll.lastY = y;
      // Reverse sign so dragging fingers down scrolls page down (natural for touch)
      send({ t: "ms", dx: 0, dy: -dy / 30 });
    } else if (trackpadGesture && e.pointerId === trackpadGesture.id) {
      const dx = e.clientX - trackpadGesture.lastX;
      const dy = e.clientY - trackpadGesture.lastY;
      trackpadGesture.lastX = e.clientX;
      trackpadGesture.lastY = e.clientY;
      if (Math.abs(e.clientX - trackpadGesture.startX) + Math.abs(e.clientY - trackpadGesture.startY) > 5) {
        trackpadGesture.moved = true;
      }
      // Map pixel delta to normalized using host resolution (1:1 feel)
      const sens = 1.4;
      cursorNorm.x = Math.max(0, Math.min(1, cursorNorm.x + (dx * sens) / hostSize.w));
      cursorNorm.y = Math.max(0, Math.min(1, cursorNorm.y + (dy * sens) / hostSize.h));
      send({ t: "mm", x: cursorNorm.x, y: cursorNorm.y });
    }
  } else {
    const p = pointerToNorm(e);
    send({ t: "mm", x: p.x, y: p.y });
  }
});

canvas.addEventListener("pointerup", (e) => {
  pointers.delete(e.pointerId);

  if (trackpadMode) {
    if (twoFingerScroll) {
      if (pointers.size < 2) twoFingerScroll = null;
      return;
    }
    if (trackpadGesture && e.pointerId === trackpadGesture.id) {
      clearTimeout(trackpadGesture.longPressTimer);
      if (!trackpadGesture.moved && !trackpadGesture.longPressFired) {
        // Quick tap = left click
        send({ t: "md", b: 0 });
        setTimeout(() => send({ t: "mu", b: 0 }), 30);
      }
      trackpadGesture = null;
    }
  } else {
    send({ t: "mu", b: e.button });
  }
  e.preventDefault();
});

canvas.addEventListener("pointercancel", (e) => {
  pointers.delete(e.pointerId);
  if (trackpadGesture && e.pointerId === trackpadGesture.id) {
    clearTimeout(trackpadGesture.longPressTimer);
    trackpadGesture = null;
  }
  if (twoFingerScroll && pointers.size < 2) twoFingerScroll = null;
});

function avgY() {
  let sum = 0, n = 0;
  for (const p of pointers.values()) { sum += p.y; n++; }
  return n ? sum / n : 0;
}

canvas.addEventListener("contextmenu", (e) => e.preventDefault());

// Smooth scroll: scale wheel delta (browsers vary; clamp to keep usable)
canvas.addEventListener("wheel", (e) => {
  const dy = Math.max(-5, Math.min(5, -e.deltaY / 40));
  const dx = Math.max(-5, Math.min(5, -e.deltaX / 40));
  send({ t: "ms", dx, dy });
  e.preventDefault();
}, { passive: false });

// ---------------- Keyboard ----------------
canvas.addEventListener("click", () => canvas.focus());

canvas.addEventListener("keydown", (e) => {
  send({ t: "kd", k: e.key });
  e.preventDefault();
});
canvas.addEventListener("keyup", (e) => {
  send({ t: "ku", k: e.key });
  e.preventDefault();
});

// Mobile hidden input
$("btn-keyboard").addEventListener("click", () => {
  hiddenInput.style.pointerEvents = "auto";
  hiddenInput.focus();
});
hiddenInput.addEventListener("keydown", (e) => send({ t: "kd", k: e.key }));
hiddenInput.addEventListener("keyup",   (e) => send({ t: "ku", k: e.key }));
hiddenInput.addEventListener("input", (e) => {
  if (e.data) send({ t: "txt", v: e.data });
  hiddenInput.value = "";
});

// ---------------- Special keys / sticky modifiers ----------------
const heldModifiers = new Set();

document.querySelectorAll('#modkeys .mk').forEach((btn) => {
  const key = btn.dataset.key;
  const isModifier = btn.classList.contains('modifier');
  btn.addEventListener('click', (e) => {
    e.preventDefault();
    if (isModifier) {
      if (heldModifiers.has(key)) {
        heldModifiers.delete(key);
        btn.classList.remove('active');
        send({ t: "ku", k: key });
      } else {
        heldModifiers.add(key);
        btn.classList.add('active');
        send({ t: "kd", k: key });
      }
    } else {
      // tap-and-release
      send({ t: "kd", k: key });
      setTimeout(() => send({ t: "ku", k: key }), 40);
      // Auto-release modifiers after a non-modifier press (common UX)
      // -> Actually keep them held until user taps again. Skip auto-release.
    }
    canvas.focus();
  });
});

// ---------------- Buttons ----------------
$("btn-trackpad").addEventListener("click", () => {
  trackpadMode = !trackpadMode;
  $("btn-trackpad").classList.toggle("active", trackpadMode);
  canvas.classList.toggle("trackpad", trackpadMode);
  if (trackpadMode) {
    trackpadHint.hidden = false;
    trackpadHint.classList.remove("fading");
    setTimeout(() => trackpadHint.classList.add("fading"), 2500);
    setTimeout(() => { trackpadHint.hidden = true; }, 3000);
  }
});

$("btn-paste").addEventListener("click", async () => {
  try {
    const txt = await navigator.clipboard.readText();
    if (txt) send({ t: "txt", v: txt });
  } catch {
    const txt = prompt("Văn bản cần paste:");
    if (txt) send({ t: "txt", v: txt });
  }
});

$("btn-fullscreen").addEventListener("click", () => {
  if (document.fullscreenElement) document.exitFullscreen();
  else document.documentElement.requestFullscreen();
});

$("btn-disconnect").addEventListener("click", () => {
  sessionStorage.removeItem(TOKEN_KEY);
  if (ws) { ws.onclose = null; ws.close(); }
  location.reload();
});

// Prevent accidental page scroll/zoom on mobile
document.addEventListener('touchmove', (e) => {
  if (e.target.closest('#screen-wrap')) e.preventDefault();
}, { passive: false });
