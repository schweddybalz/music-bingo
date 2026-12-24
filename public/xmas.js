// 🎄 Christmas edition look: falling snow + a ring of lights around the screen edge.
// One see-through canvas on top of the page; taps go straight through it.
const XMAS = (() => {
  const css = document.createElement("style");
  css.textContent = `
    #xmasFx { position: fixed; z-index: 40; pointer-events: none;
      top: env(safe-area-inset-top); left: env(safe-area-inset-left);
      width: calc(100% - env(safe-area-inset-left) - env(safe-area-inset-right));
      height: calc(100% - env(safe-area-inset-top) - env(safe-area-inset-bottom)); }
    html.xmas { --bg: #07150f; --panel: #10261b; --panel2: #193828; --muted: #a5bfb0; --pink: #d62839; }
    html.xmas .logo { color: #fff; text-shadow: 0 0 18px rgba(214, 40, 57, 0.9); }
    html.xmas body.phone { padding: calc(env(safe-area-inset-top) + 30px) 28px calc(env(safe-area-inset-bottom) + 34px); }
    html.xmas body.phone header .logo { font-size: 1.02rem; white-space: nowrap; }
    html.xmas body.phone.hosting { padding-bottom: 275px; }
    html.xmas #hostBar { background: #10261b; padding: 12px 26px calc(env(safe-area-inset-bottom) + 28px); }
    html.xmas body.tv header { padding: 30px 40px 12px; }
    html.xmas body.tv main { padding: 0 40px 38px; }`;
  document.head.append(css);

  const COLORS = ["#ff3b3b", "#2ee65c", "#ffc93c", "#3da5ff", "#ff6ad5"];
  const still = matchMedia("(prefers-reduced-motion: reduce)");   // phone set to "Reduce Motion": lights stay on, no snow or blinking
  let on = false, cv, cx, W = 0, H = 0, dpr = 1, flakes = [], bulbs = [], wire, sprites = [], raf = 0, last = 0, title = null;

  // Draw each bulb once, lit and dim, then just stamp it
  function sprite(color, lit, r) {
    const s = document.createElement("canvas"), n = Math.ceil(r * 6 * dpr); s.width = s.height = n;
    const c = s.getContext("2d"); c.scale(dpr, dpr); const m = r * 3;
    if (lit) { const g = c.createRadialGradient(m, m, 0, m, m, m); g.addColorStop(0, color + "cc"); g.addColorStop(0.45, color + "44"); g.addColorStop(1, color + "00"); c.fillStyle = g; c.fillRect(0, 0, m * 2, m * 2); }
    c.globalAlpha = lit ? 1 : 0.4; c.fillStyle = color; c.beginPath(); c.ellipse(m, m, r * 0.8, r * 1.15, 0, 0, 7); c.fill();
    if (lit) { c.fillStyle = "rgba(255,255,255,.75)"; c.beginPath(); c.ellipse(m - r * 0.25, m - r * 0.4, r * 0.22, r * 0.38, 0, 0, 7); c.fill(); }
    return s;
  }
  function layout() {
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    W = cv.clientWidth; H = cv.clientHeight; if (!W || !H) return;
    cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); cx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const big = W > 800, r = big ? 7 : 4.5, inset = big ? 13 : 9, gap = big ? 46 : 30, sag = big ? 6 : 4;
    // Pegs all the way around, the wire dipping inward between them with a bulb at each dip
    wire = new Path2D(); bulbs = [];
    const side = (x0, y0, x1, y1, nx, ny) => {
      const len = Math.hypot(x1 - x0, y1 - y0), n = Math.max(2, Math.round(len / gap));
      for (let i = 0; i < n; i++) {
        const a = i / n, b = (i + 1) / n, mid = (a + b) / 2, at = t => [x0 + (x1 - x0) * t, y0 + (y1 - y0) * t];
        const [ax, ay] = at(a), [bx, by] = at(b), [mx, my] = at(mid);
        wire.moveTo(ax, ay); wire.quadraticCurveTo(mx + nx * sag * 2, my + ny * sag * 2, bx, by);
        bulbs.push({ x: mx + nx * (sag + r * 0.6), y: my + ny * (sag + r * 0.6), rot: Math.atan2(ny, nx) - Math.PI / 2 });
      }
    };
    const i = inset * 0.45, R = W - i, B = H - i;
    side(i, i, R, i, 0, 1); side(R, i, R, B, -1, 0); side(R, B, i, B, 0, -1); side(i, B, i, i, 1, 0);
    sprites = COLORS.map(c => [sprite(c, false, r), sprite(c, true, r)]); sprites.size = r * 6;
    const want = Math.round(Math.min(big ? 130 : 55, W * H / (big ? 9000 : 6000)));
    flakes = Array.from({ length: want }, () => flake(Math.random() * H, big));
    paint(0, 0);
  }
  function flake(y, big) {
    const z = Math.random();   // 0 = far (small, slow, faint) … 1 = near
    return { x: Math.random() * W, y, r: (big ? 1.5 : 1.1) + z * (big ? 3.2 : 2.2), v: 22 + z * 46, sway: 8 + Math.random() * 16, ph: Math.random() * 7, a: 0.3 + z * 0.45 };
  }
  function paint(t, dt) {
    cx.clearRect(0, 0, W, H);
    if (!still.matches) {
      cx.fillStyle = "#fff";
      for (const f of flakes) {
        f.y += f.v * dt; if (f.y > H + 6) { f.y = -6; f.x = Math.random() * W; }
        cx.globalAlpha = f.a; cx.beginPath(); cx.arc(f.x + Math.sin(t * 0.8 + f.ph) * f.sway, f.y, f.r, 0, 7); cx.fill();
      }
      cx.globalAlpha = 1;
    }
    cx.strokeStyle = "#2f6b46"; cx.lineWidth = 1.5; cx.stroke(wire);
    const beat = still.matches ? -1 : Math.floor(t / 0.7), s = sprites.size;
    bulbs.forEach((b, i) => {
      const lit = beat < 0 || (i + beat) % 3 !== 0;   // two out of three lit, the dark one walks along the string
      cx.save(); cx.translate(b.x, b.y); cx.rotate(b.rot); cx.drawImage(sprites[i % COLORS.length][lit ? 1 : 0], -s / 2, -s / 2, s, s); cx.restore();
    });
  }
  function frame(now) {
    if (!on) return;
    raf = requestAnimationFrame(frame);
    if (now - last < 30) return;   // ~30 a second is plenty and easy on batteries
    const dt = Math.min(0.1, (now - last) / 1000); last = now;
    if (W && H && wire) paint(now / 1000, dt);
  }
  return {
    set(v) {
      v = !!v; if (v === on) return; on = v;
      document.documentElement.classList.toggle("xmas", on);
      const logo = document.getElementById("logo");
      if (logo) logo.textContent = on ? "🎄 CHRISTMAS HITSTER" : "MUSIC BINGO";
      title = title || document.title; document.title = on ? "🎄 Christmas Hitster" : title;
      if (!cv) {
        cv = document.createElement("canvas"); cv.id = "xmasFx"; cv.setAttribute("aria-hidden", "true"); document.body.append(cv); cx = cv.getContext("2d");
        new ResizeObserver(() => on && layout()).observe(cv);
      }
      cv.hidden = !on; cancelAnimationFrame(raf);
      if (on) { layout(); last = performance.now(); raf = requestAnimationFrame(frame); }
      window.dispatchEvent(new Event("resize"));   // the TV refits its player cards to the new margins
    },
  };
})();
