// Shared helpers for TV and phone screens
// Base folder of this page: "/" normally, "/bingo/" behind PraulBox
const BASE = location.pathname.replace(/[^/]*$/, "");
const MB = {
  connect(onMsg, onOpen) {
    let ws, retry = 500;
    const open = () => {
      ws = new WebSocket((location.protocol === "https:" ? "wss://" : "ws://") + location.host + BASE + "ws");
      ws.onopen = () => { retry = 500; MB.setConn(true); onOpen && onOpen(); };
      ws.onmessage = e => { try { onMsg(JSON.parse(e.data)); } catch (err) { console.error(err); } };
      ws.onclose = () => { MB.setConn(false); setTimeout(open, retry); retry = Math.min(retry * 2, 5000); };
    };
    open();
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible" && ws.readyState > 1) open();
    });
    return { send: m => ws && ws.readyState === 1 && ws.send(JSON.stringify(m)) };
  },
  setConn(ok) { const el = document.getElementById("conn"); if (el) el.classList.toggle("off", !ok); },
  offset: 0,
  syncClock(s) { MB.offset = s.serverNow - Date.now(); },
  now() { return Date.now() + MB.offset; },

  // Lines with 4 of 5 marked. Returns {near, hot, cells}: hot = a missing square matches the color in play
  oneAway(card, marks, color) {
    const L = [];
    for (let i = 0; i < 5; i++) { L.push([0, 1, 2, 3, 4].map(j => [i, j])); L.push([0, 1, 2, 3, 4].map(j => [j, i])); }
    L.push([0, 1, 2, 3, 4].map(i => [i, i])); L.push([0, 1, 2, 3, 4].map(i => [i, 4 - i]));
    const cells = new Set(); let hot = false;
    for (const l of L) {
      const open = l.filter(([r, c]) => !marks[r][c]);
      if (open.length === 1) { const [r, c] = open[0]; cells.add(r + "," + c); if (color && card[r][c] === color) hot = true; }
    }
    return { near: cells.size > 0, hot, cells };
  },
  // Draw a bingo card. opts: {colors, mini, clickable(r,c)->bool, onClick(r,c), lastMark, highlight: color, line}
  card(el, card, marks, opts) {
    el.innerHTML = "";
    el.className = "card" + (opts.mini ? " mini" : "");
    const lineSet = new Set((opts.line || []).map(([r, c]) => r + "," + c));
    card.forEach((row, r) => row.forEach((k, c) => {
      const d = document.createElement(opts.onClick ? "button" : "div");
      d.className = "cell";
      d.style.setProperty("--c", opts.colors[k].hex);
      if (marks[r][c]) d.classList.add("marked");
      if (lineSet.has(r + "," + c)) d.classList.add("win");
      if (opts.need && opts.need.has(r + "," + c) && !marks[r][c]) d.classList.add("need");
      if (opts.highlight && k === opts.highlight && !marks[r][c]) d.classList.add("hl");
      const can = opts.clickable && opts.clickable(r, c);
      if (opts.onClick) { d.disabled = !can; if (can) { d.classList.add("can"); d.onclick = () => opts.onClick(r, c); } }
      el.appendChild(d);
    }));
  },

  audio: null,
  unlockAudio() {
    try { MB.audio = MB.audio || new (window.AudioContext || window.webkitAudioContext)(); MB.audio.resume(); } catch (e) {}
  },
  beep(freq, dur, when = 0, type = "square", vol = 0.15) {
    const a = MB.audio; if (!a) return;
    const o = a.createOscillator(), g = a.createGain();
    o.frequency.value = freq; o.type = type;
    g.gain.setValueAtTime(vol, a.currentTime + when);
    g.gain.exponentialRampToValueAtTime(0.001, a.currentTime + when + dur);
    o.connect(g).connect(a.destination);
    o.start(a.currentTime + when); o.stop(a.currentTime + when + dur);
  },
  fanfare() { [523, 659, 784, 1047].forEach((f, i) => MB.beep(f, 0.25, i * 0.15, "triangle", 0.2)); },
  esc(s) { return String(s ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch])); },
  promptText(cat) {
    return {
      year: "What year was it released?", before2000: "Released before 2000?", decade: "Which decade?",
      solo: "Solo artist or group?", cover: "Is this the original version, or a cover?", title: "What's the song title?", artist: "Who's the group or singer?",
    }[cat.type];
  },
  fmtAnswer(cat, a) {
    if (a == null || a === "") return "—";
    if (cat.type === "decade") return a + "s";
    if (cat.type === "before2000") return a === "yes" ? "Yes" : "No";
    if (cat.type === "cover") return a === "cover" ? "Cover" : "Original";
    if (cat.type === "solo") return a === "solo" ? "Solo" : "Group";
    return a;
  },
};