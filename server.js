// Music Bingo — multiplayer Hitster-style bingo
// TV/iPad: /tv   Phones: /  (join by QR code)
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const express = require("express");
const { WebSocketServer } = require("ws");
const QRCode = require("qrcode");

const PORT = Number(process.env.PORT || 8086);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const PUBLIC_URL = (process.env.PUBLIC_URL || "").replace(/\/$/, "");
const JOIN_URL = PUBLIC_URL ? PUBLIC_URL + "/" : "";   // e.g. https://…ts.net/bingo/ behind PraulBox
const HA_URL = (process.env.HA_URL || "").replace(/\/$/, "");
const HA_TOKEN = process.env.HA_TOKEN || "";
const HOST_PIN = process.env.HOST_PIN || ""; // optional: required to open /tv controls
const SAVE_FILE = path.join(DATA_DIR, "game.json");
fs.mkdirSync(DATA_DIR, { recursive: true });

/* ---------------- Music (Spotify + song pool) ---------------- */
const spotify = require("./spotify")({
  dataDir: DATA_DIR,
  clientId: process.env.SPOTIFY_CLIENT_ID || "",
  clientSecret: process.env.SPOTIFY_CLIENT_SECRET || "",
  redirectUri: process.env.SPOTIFY_REDIRECT_URI || `http://127.0.0.1:${PORT}/spotify/callback`,
});
const GENRES = { pop: "Pop", rock: "Rock", hiphop: "Hip-Hop", rnb: "R&B / Soul", dance: "Dance / Disco", alt: "Alternative", poppunk: "Pop Punk / Emo", ska: "Ska" };
const DECADES = [1950, 1960, 1970, 1980, 1990, 2000, 2010, 2020];   // 1950 = "50s & earlier"
const readJSON = (f, d) => { try { return JSON.parse(fs.readFileSync(path.join(DATA_DIR, f), "utf8")); } catch { return d; } };
const writeJSON = (f, v) => fs.writeFile(path.join(DATA_DIR, f), JSON.stringify(v), () => {});
const songKey = s => norm(s.artist) + "|" + norm(s.title);
const ALLSONGS = fs.readFileSync(path.join(__dirname, "songs.txt"), "utf8").split("\n")
  .filter(l => l.trim() && !l.startsWith("#"))
  .map(l => { const [year, artist, title, genre, solo, orig, alt] = l.split("|").map(x => x.trim());
    const s = { year: Number(year), artist, title, genre, solo: solo === "s" ? "solo" : "group", src: "builtin" };
    if (genre === "xmas") { s.cover = { o: "original", c: "cover" }[orig] || null; s.alt = alt ? alt.split(";").map(x => x.trim()) : []; }
    return s; });
const BUILTIN = ALLSONGS.filter(s => s.genre !== "xmas");
const XMAS = ALLSONGS.filter(s => s.genre === "xmas");   // 🎄 Christmas edition: its own list, never mixed into regular games
const xmasOn = () => !!game.settings.xmas;
let playlists = readJSON("playlists.json", {});   // id -> {name, tracks:[...]}
let played = new Set(readJSON("played.json", []));
let yearFix = readJSON("yearfix.json", {});        // songKey -> corrected year
let leaderboard = readJSON("leaderboard.json", { race: [], strikes: [] });   // co-op best runs
let ripped = readJSON("ripped.json", []);          // songs the host ripped up: [{key,title,artist,year}]
const rippedKeys = () => new Set(ripped.map(r => r.key));
const songYear = s => yearFix[songKey(s)] || s.year;

function songPool() {
  if (xmasOn()) { const gone = rippedKeys(); return XMAS.filter(s => !gone.has(songKey(s))); }
  const m = game.settings.music, out = [];
  const decOk = y => m.decades.includes(y < 1960 ? 1950 : y >= 2020 ? 2020 : Math.floor(y / 10) * 10);
  if (m.builtin) for (const s of BUILTIN) if (m.genres.includes(s.genre) && decOk(songYear(s))) out.push(s);
  for (const id of m.playlists) {
    const pl = playlists[id]; if (!pl) continue;
    for (const t of pl.tracks) if (t.year && decOk(songYear(t))) out.push(Object.assign({ src: "playlist", playlist: pl.name, solo: t.solo === "g" ? "group" : null }, t, { solo: t.solo === "g" ? "group" : null }));
  }
  const seen = rippedKeys();   // ripped-up songs never come back
  return out.filter(s => { const k = songKey(s); if (seen.has(k)) return false; seen.add(k); return true; });
}
let recentTitles = [];   // Christmas has several versions of the same song: keep them well apart
function pickSong(needCover) {
  let pool = songPool();
  if (needCover) pool = pool.filter(s => s.cover);   // "Original or cover?" needs a song with a clear answer
  if (!pool.length) return null;
  let fresh = pool.filter(s => !played.has(songKey(s)));
  if (!fresh.length) { for (const s of pool) played.delete(songKey(s)); fresh = pool; toTV({ t: "toast", msg: "Every song in the pool has been played — starting over" }); }
  if (xmasOn()) { const apart = fresh.filter(s => !recentTitles.includes(titleKey(s.title))); if (apart.length) fresh = apart; }
  const s = fresh[rand(fresh.length)];
  if (xmasOn()) recentTitles = [...recentTitles, titleKey(s.title)].slice(-12);
  played.add(songKey(s)); writeJSON("played.json", [...played]);
  return Object.assign({}, s, { year: songYear(s) });
}
// Home Assistant helper (used to play songs on Sonos and for lights)
/* ---------- Home-only lights & speakers ----------
   Someone using the game from outside the house (through the public Funnel link) can't drive the
   Hue lights or the home speakers. A connection counts as "home" if it comes from a LAN / tailnet
   address (directly, or through PraulBox on the LAN/tailnet), or through the public link from this
   house's own internet address. */
const homeWan = { v4: null, v6: null };
async function refreshWan() {
  for (const [k, url] of [["v4", "https://api.ipify.org"], ["v6", "https://api64.ipify.org"]]) {
    try { const r = await fetch(url, { signal: AbortSignal.timeout(5000) }); if (r.ok) homeWan[k] = (await r.text()).trim(); } catch (e) {}
  }
}
refreshWan(); setInterval(refreshWan, 10 * 60 * 1000);
const v6prefix = ip => ip && ip.includes(":") ? ip.toLowerCase().split(":").slice(0, 4).join(":") : null;
// Which address did this connection really come from? Walk X-Forwarded-For from the right, skipping hops
// that are this NAS itself (loopback, Docker networks: PraulBox/Caddy, Tailscale Funnel, docker-proxy).
// Anything an outside client writes into the header sits further left and is never reached.
const v4num = ip => { const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(ip); return m ? ((m[1] << 24) | (m[2] << 16) | (m[3] << 8) | +m[4]) >>> 0 : null; };
const inNet = (ip, cidr) => { const [net, bits] = cidr.split("/"), n = v4num(ip); if (n === null) return false;
  const mask = Number(bits) ? (~0 << (32 - bits)) >>> 0 : 0; return ((n & mask) >>> 0) === ((v4num(net) & mask) >>> 0); };
const LOCAL_HOPS = ["127.0.0.0/8", "172.16.0.0/12"];   // this NAS: loopback + Docker networks
const HOME_NETS = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16"];   // LAN, tailnet, loopback
const isLocalHop = ip => ip === "::1" || LOCAL_HOPS.some(c => inNet(ip, c));
const isPrivate = ip => HOME_NETS.some(c => inNet(ip, c)) || /^(::1$|f[cd][0-9a-f]{2}:|fe[89ab][0-9a-f]:)/i.test(ip);   // + IPv6 ULA (tailnet fd7a:…) / link-local
const clean = ip => String(ip || "").trim().replace(/^::ffff:/i, "").replace(/^\[|\]$/g, "");
function clientInfo(req) {
  const peer = clean(req.socket.remoteAddress);
  const hops = (req.headers["x-forwarded-for"] || "").split(",").map(clean).filter(Boolean);
  let ip = peer;
  if (isLocalHop(peer)) while (hops.length) { ip = hops.pop(); if (!isLocalHop(ip)) break; }
  // Funnel marks its requests; those are only "home" from this house's own internet address.
  const funnel = !!req.headers["tailscale-funnel-request"];
  const wanMatch = ip === homeWan.v4 || ip === homeWan.v6 || (v6prefix(ip) && v6prefix(ip) === v6prefix(homeWan.v6));
  const fromHome = wanMatch || (!funnel && isPrivate(ip));
  if (ip !== peer || funnel) console.log(`connect ${funnel ? "via Funnel" : "via proxy"} from ${ip || "?"} → ${fromHome ? "home" : "away"}`);
  return { ip, home: !!fromHome };
}
let ctlRemote = false;   // set by whoever last ran the game (TV / host / co-op controls)
const homeOk = () => !ctlRemote;
const AWAY_MSG = "Lights and home speakers only work from home — use Play through: Spotify when you're away";

// Wrong host PINs: 5 strikes per address, then a 15-minute lockout
const pinFails = new Map();
function pinLocked(ip) { const f = pinFails.get(ip); return f && f.until > Date.now() ? Math.ceil((f.until - Date.now()) / 60000) : 0; }
function pinFail(ip) {
  const f = pinFails.get(ip) || { n: 0, until: 0 };
  f.n++; if (f.n >= 5) { f.until = Date.now() + 15 * 60 * 1000; f.n = 0; console.log("PIN lockout for", ip); }
  pinFails.set(ip, f);
}

async function haApi(p, body) {
  if (!HA_URL || !HA_TOKEN) throw new Error("Add HA_URL and HA_TOKEN to docker-compose.yml");
  if (!homeOk() && !p.startsWith("/api/template")) throw new Error(AWAY_MSG);
  const res = await fetch(HA_URL + p, { method: "POST", headers: { Authorization: "Bearer " + HA_TOKEN, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error("Home Assistant " + res.status + " " + (await res.text()).slice(0, 120));
  return (res.headers.get("content-type") || "").includes("json") ? res.json() : res.text();
}
async function haState(entity) {
  const res = await fetch(`${HA_URL}/api/states/${entity}`, { headers: { Authorization: "Bearer " + HA_TOKEN } });
  return res.ok ? res.json() : null;
}
const viaHA = () => game.settings.music.player === "ha";
// Picked speakers; the first one is the "main" speaker that the others join
const haEnts = () => { const m = game.settings.music; return (m.haEntities && m.haEntities.length) ? m.haEntities : (m.haEntity ? [m.haEntity] : []); };
let lastJoin = "";
async function haGroup() {
  const ents = haEnts();
  if (ents.length < 2) { lastJoin = ""; return; }
  const key = ents.join(",");
  if (key === lastJoin) return;
  await haApi("/api/services/media_player/join", { entity_id: ents[0], group_members: ents.slice(1) });
  lastJoin = key;
}
async function haPlayer(service, extra = {}) {
  const ent = haEnts()[0];
  if (!ent) throw new Error("Pick a speaker in Settings → Music");
  return haApi(`/api/services/media_player/${service}`, Object.assign({ entity_id: ent }, extra));
}
// Volume (0–100) on the picked speakers (all of them, so a group stays even) or the Spotify device
const vol = { level: null };
async function readVolume() {
  try {
    if (viaHA()) { const st = await haState(haEnts()[0]); const v = st && st.attributes && st.attributes.volume_level; vol.level = typeof v === "number" ? Math.round(v * 100) : null; }
    else vol.level = await spotify.getVolume();
  } catch (e) { /* leave as is */ }
  return vol.level;
}
let volTimer = null;
async function changeVolume(m) {
  if (vol.level == null) await readVolume();
  const cur = vol.level == null ? 30 : vol.level;
  const next = Math.max(0, Math.min(100, typeof m.level === "number" ? m.level : cur + (m.delta > 0 ? 5 : -5)));
  vol.level = next; broadcast();
  clearTimeout(volTimer);   // taps in a row → one call to the speakers
  return new Promise((res, rej) => volTimer = setTimeout(async () => {
    try {
      if (viaHA()) { if (!haEnts().length) throw new Error("Pick a speaker in Settings → Music"); await haApi("/api/services/media_player/volume_set", { entity_id: haEnts(), volume_level: vol.level / 100 }); }
      else await spotify.setVolume(device(), vol.level);
      res();
    } catch (e) { rej(e); }
  }, 250));
}
const musicOn = () => game.settings.music.source === "spotify" && spotify.configured() && spotify.connected();
const device = () => ({ id: game.settings.music.deviceId, name: game.settings.music.deviceName });
let playToken = 0;
async function playSong(song, retry = 0) {
  const my = ++playToken;
  try {
    const uri = await spotify.findUri(song);
    if (my !== playToken) return;
    if (game.round && game.round.song && songKey(game.round.song) === songKey(song)) game.round.song.uri = uri;
    const startSec = game.settings.music.startSec || 0;
    if (viaHA()) {
      const trackId = uri.split(":").pop();
      const url = `https://open.spotify.com/track/${trackId}`;
      if (!haEnts().length) throw new Error("Pick a speaker in Settings → Music");
      await haGroup().catch(e => toTV({ t: "toast", msg: "Couldn't group the speakers: " + e.message }));
      if (game.settings.music.haMA)   // Music Assistant streams it to the speaker itself (works with Sonos)
      {
        const maPlay = () => haApi("/api/services/music_assistant/play_media", { entity_id: haEnts()[0], media_id: url, media_type: "track", enqueue: "replace" });
        // A repeat mode left on (by the Sonos app or Music Assistant) makes the old song loop — turn it off first
        await haApi("/api/services/media_player/repeat_set", { entity_id: haEnts()[0], repeat: "off" }).catch(() => {});
        await haApi("/api/services/media_player/shuffle_set", { entity_id: haEnts()[0], shuffle: false }).catch(() => {});
        // Empty the queue so old songs can't come back after this one
        await haApi("/api/services/media_player/clear_playlist", { entity_id: haEnts()[0] }).catch(() => {});
        if (my !== playToken) return;
        try { await maPlay(); }
        catch (e) {
          if (!/simultaneous stream/i.test(e.message)) throw e;
          // Spotify allows one stream per account: stop our own speakers (an old stream may still be open) and try once more
          await haApi("/api/services/media_player/media_stop", { entity_id: haEnts() }).catch(() => {});
          await new Promise(r => setTimeout(r, 2000));
          if (my !== playToken) return;
          try { await maPlay(); }
          catch (e2) {
            if (/simultaneous stream/i.test(e2.message)) throw new Error("this Spotify account is already playing somewhere else (a phone, the Spotify app, another speaker). Stop it there, then tap ⟲ Restart.");
            throw e2;
          }
        }
      }
      else {
        // Sonos sometimes swaps the queue but keeps playing the old track — stop and clear first
        await haPlayer("repeat_set", { repeat: "off" }).catch(() => {});
        await haPlayer("media_stop").catch(() => {});
        await haPlayer("clear_playlist").catch(() => {});
        if (my !== playToken) return;
        await haPlayer("play_media", { media_content_id: url, media_content_type: "music", enqueue: "replace" });
        await new Promise(r => setTimeout(r, 800));
        if (my === playToken) await haPlayer("media_play").catch(() => {});
      }
      setTimeout(() => readVolume().then(() => broadcast()), 2500);
      // Double-check the speaker is really playing the new song; if it's stuck on the old one, send it again
      if (!retry) setTimeout(async () => {
        if (my !== playToken) return;
        try {
          const st = await haState(haEnts()[0]);
          const now = st && st.attributes && st.attributes.media_title;
          if (now && !fuzzy(now, song.title)) { console.log(`speaker still on "${now}" — resending "${song.title}"`); playSong(song, 1); }
        } catch (e) {}
      }, 4000);
      if (startSec) { await new Promise(r => setTimeout(r, 1500)); if (my === playToken) await haPlayer("media_seek", { seek_position: startSec }).catch(() => {}); }
    } else { await spotify.play(device(), uri, startSec * 1000); setTimeout(() => readVolume().then(() => broadcast()), 2500); }
  } catch (e) {
    console.warn("spotify:", e.message);
    toTV({ t: "toast", msg: "Spotify: " + e.message + (e.message.includes("Couldn't find") ? " — tap New song" : "") });
  }
}

/* ---------------- Game definitions ---------------- */
const COLORS = {
  yellow: { hex: "#FFD60A", rgb: [255, 200, 0] },
  green:  { hex: "#2DC653", rgb: [0, 255, 40] },
  pink:   { hex: "#FF5DA2", rgb: [255, 40, 140] },
  purple: { hex: "#8E44EC", rgb: [140, 0, 255] },
  blue:   { hex: "#1E88E5", rgb: [0, 80, 255] },
};
const COLOR_KEYS = Object.keys(COLORS);
// type: what players answer. tol: years allowed. steal: exact year lets you remove an opponent's cross
const CATEGORIES = {
  beginner: {
    yellow: { name: "4 years up or down", type: "year", tol: 4, steal: true },
    green:  { name: "Group or solo artist", type: "solo" },
    pink:   { name: "Before 2000?", type: "before2000" },
    purple: { name: "Decade", type: "decade" },
    blue:   { name: "2 years up or down", type: "year", tol: 2, steal: true },
  },
  expert: {
    yellow: { name: "Name of the group or singer", type: "artist" },
    green:  { name: "Song title", type: "title" },
    pink:   { name: "Exact year", type: "year", tol: 0 },
    purple: { name: "Decade", type: "decade" },
    blue:   { name: "3 years up or down", type: "year", tol: 3 },
  },
};
// 🎄 Christmas edition: titles are the easy part and artists the hard part, so the greens change
const XMAS_GREEN = { beginner: { name: "Name the song", type: "title" }, expert: { name: "Original or cover?", type: "cover" } };
const TRUTH_FIELD = { cover: "cover", year: "year", before2000: "year", decade: "year", solo: "solo", title: "title", artist: "artist" };

/* ---------------- Helpers ---------------- */
const id = () => crypto.randomBytes(6).toString("hex");
const rand = n => crypto.randomInt(n);
function shuffle(a) { for (let i = a.length - 1; i > 0; i--) { const j = rand(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; }

function lines(g) {
  const L = [];
  for (let r = 0; r < 5; r++) L.push([0, 1, 2, 3, 4].map(c => [r, c]));
  for (let c = 0; c < 5; c++) L.push([0, 1, 2, 3, 4].map(r => [r, c]));
  L.push([0, 1, 2, 3, 4].map(i => [i, i]));
  L.push([0, 1, 2, 3, 4].map(i => [i, 4 - i]));
  return L;
}
const LINES = lines();

function makeCard() {
  for (;;) {
    const cells = shuffle(COLOR_KEYS.flatMap(k => [k, k, k, k, k]));
    const g = [0, 1, 2, 3, 4].map(r => cells.slice(r * 5, r * 5 + 5));
    const ok = LINES.every(l => COLOR_KEYS.every(k => l.filter(([r, c]) => g[r][c] === k).length <= 3));
    if (ok) return g;
  }
}
const emptyMarks = () => [0, 1, 2, 3, 4].map(() => [false, false, false, false, false]);
function bingoLine(marks) { return LINES.find(l => l.every(([r, c]) => marks[r][c])) || null; }

function norm(s) {
  return String(s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "")
    .replace(/\(.*?\)|\[.*?\]/g, " ")
    .replace(/\s-\s.*$/, " ")
    .replace(/\b(feat|ft|featuring|with)\b.*$/, " ")
    .replace(/&/g, " and ")
    .replace(/^\s*the\s+/, "")
    .replace(/[^a-z0-9]/g, "");
}
function lev(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}
function fuzzy(ans, truth) {
  const a = norm(ans), t = norm(truth);
  if (!a || !t) return false;
  if (a === t) return true;
  if (Math.min(a.length, t.length) >= 4 && (a.includes(t) || t.includes(a))) return true;
  return 1 - lev(a, t) / Math.max(a.length, t.length) >= 0.75;
}
// Christmas titles: half of them contain "Christmas", so that word alone must not count as a match.
// Compare what's left after removing it, and accept the part in brackets and any listed nicknames.
const plain = s => String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/&/g, " and ").replace(/^\s*(the|a)\s+/, "").replace(/[^a-z0-9]/g, "");
const titleKey = t => plain(String(t).replace(/\(.*?\)/g, " ")).replace(/coming/g, "comin").replace(/^runrunrudolph$/, "runrudolphrun");
const xcore = s => plain(s).replace(/ch?ri?st?mas+|x-?mas/g, "");
function xmasTitleOk(ans, truth) {
  if (!plain(ans)) return false;
  const song = XMAS.find(s => plain(s.title) === plain(truth));
  const t = String(truth), inner = (t.match(/\((.*?)\)/) || [])[1];
  const wants = [t, t.replace(/\(.*?\)/g, " "), inner, ...(song ? song.alt : [])].filter(x => x && plain(x));
  const a = xcore(ans), p = plain(ans);
  if (wants.some(w => plain(w) === p) && p !== "christmas") return true;
  // Named a different Christmas song exactly ("Merry Christmas Everyone" for "Merry Xmas Everybody")? That's a miss.
  if (XMAS.some(s => plain(s.title) !== plain(truth) && titleKey(s.title) !== titleKey(truth) && (plain(s.title) === p || plain(s.title.replace(/\(.*?\)/g, " ")) === p))) return false;
  return wants.some(w => {
    const c = xcore(w);
    if (!a || !c) return false;
    if (a === c) return true;
    if (Math.min(a.length, c.length) >= 5 && ((a.includes(c) && c.length >= a.length * 0.6) || (c.includes(a) && a.length >= c.length * 0.6))) return true;
    return 1 - lev(a, c) / Math.max(a.length, c.length) >= 0.75;
  });
}
const titleOk = (ans, truth) => xmasOn() ? xmasTitleOk(ans, truth) : fuzzy(ans, truth);

function judge(cat, ans, truth) {
  if (ans == null || ans === "") return false;
  const y = Number(truth.year);
  switch (cat.type) {
    case "year": return Number.isFinite(y) && Math.abs(Number(ans) - y) <= cat.tol;
    case "before2000": return Number.isFinite(y) && ans === (y < 2000 ? "yes" : "no");
    case "decade": return Number.isFinite(y) && Number(ans) === Math.floor(y / 10) * 10;
    case "solo": return ans === truth.solo;
    case "title": return titleOk(ans, truth.title);
    case "cover": return ans === truth.cover;
    case "artist": return fuzzy(ans, truth.artist);
  }
  return false;
}

/* ---------------- State ---------------- */
function mergeSettings(saved = {}) {
  const d = {
    xmas: false, timer: 60, fair: false, allowBuy: true, greenArtist: true,
    lights: { enabled: true, blink: true, timesup: true, rooms: [], pick: {} },
    music: { source: "manual", builtin: true, genres: ["pop", "rock", "hiphop", "rnb", "dance", "alt", "poppunk", "ska"], decades: [1950, 1960, 1970, 1980, 1990, 2000, 2010, 2020], playlists: [], deviceId: "", deviceName: "", startSec: 0, player: "spotify", haEntity: "", haEntities: [], haName: "" },
  };
  const music = Object.assign({}, d.music, saved.music);
  // one-time upgrade for saved settings: switch on the new genre and decade
  if (!music.v2) { if (!music.genres.includes("poppunk")) music.genres.push("poppunk"); if (!music.decades.includes(1950) && music.decades.includes(1960)) music.decades.unshift(1950); music.v2 = true; }
  if (!music.v3) { if (!music.genres.includes("ska")) music.genres.push("ska"); music.v3 = true; }
  if (!saved.v3) { saved = Object.assign({}, saved, { allowBuy: true, v3: true }); }   // one-time: token trade back on by default
  return Object.assign({}, d, saved, { lights: Object.assign({}, d.lights, saved.lights), music });
}
function freshGame(mode = "beginner", keep = {}) {
  return {
    id: id(), mode, phase: "lobby", // lobby | ready | spinning | answering | locked | reveal | over
    type: keep.type || "bingo",     // bingo | timeline
    teamMode: !!keep.teamMode, teamCount: keep.teamCount || 2, teams: null,
    coop: keep.coop || null,   // co-op Timeline: { kind: "race" | "strikes", name, score, ... }
    target: keep.target || 10, turn: 0, tl: null,
    players: keep.players || {},
    round: null, roundNo: 0, winners: [],
    tally: Object.fromEntries(COLOR_KEYS.map(k => [k, 0])),
    bag: [],
    settings: mergeSettings(keep.settings),
  };
}
let game = freshGame();
try {
  if (fs.existsSync(SAVE_FILE)) {
    const saved = JSON.parse(fs.readFileSync(SAVE_FILE, "utf8"));
    game = Object.assign(freshGame(), saved, { settings: mergeSettings(saved.settings) });
    for (const p of Object.values(game.players)) p.connected = false;
    if (["spinning", "answering"].includes(game.phase)) game.phase = "locked";
    if (["placing", "challenge"].includes(game.phase)) game.phase = "judge";
  }
} catch (e) { console.warn("Could not load saved game:", e.message); }

let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    fs.writeFile(SAVE_FILE, JSON.stringify(game), e => e && console.warn("save failed", e.message));
  }, 300);
}

// Beginner green: "Name the artist" by default, or the classic group-or-solo choice (Settings → Game)
function cats(mode) {
  const c = Object.assign({}, CATEGORIES[mode]);
  if (mode === "beginner" && game.settings.greenArtist !== false) c.green = { name: "Name the artist", type: "artist" };
  if (xmasOn()) c.green = XMAS_GREEN[mode];
  return c;
}
function cat() { return game.round ? cats(game.mode)[game.round.color] : null; }

/* ---------------- Views (what each screen gets) ---------------- */
function playerPublic(p, reveal) {
  return {
    pid: p.pid, name: p.name, connected: p.connected, card: p.card, marks: p.marks,
    answered: p.answer != null && p.answer !== "", lockedIn: !!p.lockedIn,
    answer: reveal ? p.answer : undefined,
    correct: reveal ? !!p.correct : undefined,
    exact: reveal ? !!p.exact : undefined,
    pendingMark: !!(p.pendingMarks && p.pendingMarks.length), pendingColors: (p.pendingMarks || []).map(x => x.color),
    pendingSteal: !!p.pendingSteal,
    timeline: p.timeline, tokens: p.tokens, team: p.team || null, host: !!p.host,
  };
}
function baseView(reveal) {
  const c = cat();
  return {
    xmas: xmasOn(),
    phase: game.phase, mode: game.mode, roundNo: game.roundNo, winners: game.winners,
    tally: game.tally, settings: { timer: game.settings.timer, fair: game.settings.fair, allowBuy: !!game.settings.allowBuy, greenArtist: game.settings.greenArtist !== false },
    round: game.round ? {
      color: game.round.color, hex: COLORS[game.round.color].hex, category: c,
      endsAt: game.round.endsAt, spinStart: game.round.spinStart,
      truth: reveal ? game.round.truth : undefined,
      song: reveal && game.round.song ? { title: game.round.song.title, artist: game.round.song.artist, year: game.round.song.year, src: game.round.song.src, cover: game.round.song.cover || undefined, playlist: game.round.song.playlist } : undefined,
      hasSong: !!(game.round.song),
    } : null,
    colors: COLORS, categories: { beginner: cats("beginner"), expert: cats("expert") },
    type: game.type, target: game.target,
    tl: tlView(), teamMode: teamMode(), teamCount: game.teamCount || 2, teams: teamsView(),
    coop: game.coop, leaderboard,
    serverNow: Date.now(),
  };
}
function tvView() {
  const reveal = ["locked", "reveal", "over"].includes(game.phase);
  const v = baseView(true);
  v.players = Object.values(game.players).map(p => Object.assign(playerPublic(p, true), { answer: reveal ? p.answer : undefined }));
  v.lightsConfigured = !!(HA_URL && HA_TOKEN);
  v.lights = game.settings.lights;
  v.pinRequired = !!HOST_PIN;
  v.nextCoop = game.nextCoop !== undefined ? game.nextCoop : game.coop && game.coop.kind;
  v.nextTeamMode = game.nextTeamMode ?? !!game.teamMode; v.nextTeamCount = game.nextTeamCount || game.teamCount || 2;
  const pool = songPool();
  v.music = Object.assign({}, game.settings.music, {
    volume: vol.level, configured: spotify.configured(), connected: spotify.connected(), redirectUri: spotify.redirectUri, haConfigured: !!(HA_URL && HA_TOKEN),
    poolSize: pool.length, unplayed: pool.filter(s => !played.has(songKey(s))).length,
    genreNames: GENRES, decadeList: DECADES, builtinCount: BUILTIN.length,
    imported: Object.entries(playlists).map(([pid, p]) => ({ id: pid, name: p.name, count: p.tracks.length })),
    ripped,
  });
  return v;
}
function phoneView(pid) {
  const reveal = ["reveal", "over"].includes(game.phase);
  const v = baseView(reveal);
  const me = game.players[pid];
  v.me = me ? Object.assign(playerPublic(me, true), { answer: me.answer }) : null;
  if (me && (me.host || game.coop)) v.hostInfo = { musicOn: musicOn(), volume: vol.level, joinUrl: JOIN_URL || null,
    answers: game.round && ["locked", "reveal"].includes(game.phase) ? Object.values(game.players).map(p => ({ pid: p.pid, name: p.name, answer: p.answer, correct: !!p.correct })) : null,
    truth: game.round && ["reveal", "over"].includes(game.phase) ? game.round.truth : null };
  v.players = Object.values(game.players).map(p => playerPublic(p, reveal));
  return v;
}

/* ---------------- Networking ---------------- */
const app = express();
app.use(express.static(path.join(__dirname, "public"), { extensions: ["html"] }));
app.get("/tv", (req, res) => res.sendFile(path.join(__dirname, "public", "tv.html")));
app.get("/qr", async (req, res) => {
  const url = JOIN_URL || String(req.query.u || "");
  if (!/^https?:\/\//.test(url)) return res.status(400).end();
  res.type("svg").send(await QRCode.toString(url, { type: "svg", margin: 1, color: { dark: "#000", light: "#fff" } }));
});
app.get("/spotify/callback", async (req, res) => {
  try {
    await spotify.exchange(req.originalUrl);
    broadcast();
    res.send('<body style="font:20px system-ui;background:#0b0b12;color:#fff;text-align:center;padding:60px">✅ Spotify connected. You can close this tab.</body>');
  } catch (e) { res.status(400).send("Spotify connection failed: " + String(e.message).replace(/</g, "&lt;")); }
});
app.get("/joinurl", (req, res) => res.json({ url: JOIN_URL || null }));

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: "/ws" });

function send(ws, msg) { if (ws.readyState === 1) ws.send(JSON.stringify(msg)); }
function broadcast() {
  for (const ws of wss.clients) {
    if (ws.role === "tv") send(ws, { t: "state", s: tvView() });
    else if (ws.role === "player") send(ws, { t: "state", s: phoneView(ws.pid) });
  }
  save();
}
function toTV(msg) { for (const ws of wss.clients) if (ws.role === "tv") send(ws, msg); }

/* ---------------- Game actions ---------------- */
let timer = null;
// After a rip: swap in a new song and start the round/turn over, if it's still in play.
// Once answers are revealed (or the card is judged) the round just carries on — Next moves on as usual.
function ripReplace(roundNo) {
  if (!musicOn() || game.roundNo !== roundNo) return;
  if (game.type === "timeline") {
    const t = game.tl;
    if (!t || !["placing", "challenge"].includes(game.phase)) return;
    const song = pickSong(); if (!song) return toTV({ t: "toast", msg: "No songs match your pool settings" });
    for (const c of t.challenges) { const u = unitById(c.pid); if (u) u.tokens = Math.min(TL_MAX_TOKENS, u.tokens + 1); }   // give challenge tokens back
    Object.assign(t, { song, slot: null, pick: null, placedBy: null, locked: false, guess: { title: "", artist: "", year: "" }, challenges: [], passes: [] });
    playSong(song); toTV({ t: "toast", msg: "🎵 New song — same turn" });
    tlStartPlacing();
  } else {
    if (!game.round || !["spinning", "answering"].includes(game.phase)) return;
    const song = pickSong(cat().type === "cover"); if (!song) return toTV({ t: "toast", msg: "No songs match your pool settings" });
    game.round.song = song; playSong(song);
    if (game.phase === "answering") {   // fresh answers and a full timer for the new song
      for (const p of Object.values(game.players)) Object.assign(p, { answer: null, lockedIn: false });
      clearRoundTimer();
      game.round.endsAt = Date.now() + game.settings.timer * 1000;
      timer = setTimeout(() => lock(true), game.settings.timer * 1000);
    }
    toTV({ t: "toast", msg: "🎵 New song — answers reset" });
    broadcast();
  }
}
function clearRoundTimer() { clearTimeout(timer); timer = null; }

function pickColor() {
  if (!game.settings.fair) return COLOR_KEYS[rand(5)];
  if (!game.bag.length) game.bag = shuffle([...COLOR_KEYS]);
  return game.bag.pop();
}

function spin() {
  if (!["ready", "reveal", "lobby"].includes(game.phase) || !Object.keys(game.players).length) return;
  clearRoundTimer();
  for (const p of Object.values(game.players)) {
    Object.assign(p, { answer: null, lockedIn: false, correct: false, exact: false, roundMark: null });
    p.pendingMarks = (p.pendingMarks || []).filter(x => hasOpen(p, x.color));   // owed squares carry over
  }
  const color = pickColor();
  game.roundNo++;
  game.round = { color, spinStart: Date.now(), endsAt: null, truth: {} };
  if (musicOn()) {
    const song = pickSong(cats(game.mode)[color].type === "cover");
    if (song) { game.round.song = song; playSong(song); }
    else toTV({ t: "toast", msg: "No songs match your pool settings" });
  }
  game.phase = "spinning";
  broadcast();
  timer = setTimeout(() => {
    game.tally[color]++;
    game.phase = "answering";
    game.round.endsAt = Date.now() + game.settings.timer * 1000;
    lights.land(COLORS[color].rgb);
    broadcast();
    timer = setTimeout(() => lock(true), game.settings.timer * 1000);
  }, 2300);
}

function lock(timesUp) {
  if (game.phase !== "answering") return;
  clearRoundTimer();
  game.phase = "locked";
  if (timesUp) { toTV({ t: "timesup" }); lights.timesUp(COLORS[game.round.color].rgb); }
  const song = game.round.song;
  if (song) {
    const c = cat(), field = TRUTH_FIELD[c.type];
    const val = field === "year" ? song.year : song[field];
    if (val) return setTimeout(() => reveal({ [field]: val }, true), timesUp ? 1500 : 300);
  }
  broadcast();
}

function hasOpen(p, color) { return p.card.some((row, r) => row.some((k, c) => k === color && !p.marks[r][c])); }

function reveal(truth, auto) {
  if (!["locked", "reveal"].includes(game.phase)) return;
  const song = game.round.song;
  if (song && !auto) {   // host corrected the answer: remember it for next time
    if (truth.year && Number(truth.year) !== song.year) { song.year = Number(truth.year); yearFix[songKey(song)] = song.year; writeJSON("yearfix.json", yearFix); }
    if (truth.solo) song.solo = truth.solo;
    if (truth.cover) song.cover = truth.cover;
    if (truth.title) song.title = truth.title;
    if (truth.artist) song.artist = truth.artist;
  }
  const c = cat();
  const field = TRUTH_FIELD[c.type];
  const val = field === "year" ? String(truth.year || "").trim() : String(truth[field] || "").trim();
  if (!val) return;
  game.round.truth = { [field]: field === "year" ? Number(val) : val };
  for (const p of Object.values(game.players)) {
    p.correct = judge(c, p.answer, game.round.truth);
    p.exact = !!(c.steal && c.type === "year" && p.correct && Number(p.answer) === Number(game.round.truth.year));
    applyResult(p);
  }
  game.phase = "reveal";
  broadcast();
}

function applyResult(p) {
  const color = game.round.color;
  if (p.correct) {
    p.pendingMarks = p.pendingMarks || [];
    if (!p.roundMark && !p.pendingMarks.some(x => x.round === game.roundNo) && hasOpen(p, color)) p.pendingMarks.push({ color, round: game.roundNo });
    if (p.exact && p.stealRound !== game.roundNo && Object.keys(game.players).length > 1) { p.pendingSteal = true; p.stealRound = game.roundNo; }
  } else {
    p.pendingMarks = (p.pendingMarks || []).filter(x => x.round !== game.roundNo);
    if (p.stealRound === game.roundNo && p.pendingSteal) { p.pendingSteal = false; p.stealRound = null; }
    if (p.roundMark) { p.marks[p.roundMark.r][p.roundMark.c] = false; p.roundMark = null; }
  }
}

function override(pid, correct) {
  const p = game.players[pid];
  if (!p || game.phase !== "reveal") return;
  p.correct = !!correct;
  if (!p.correct) p.exact = false;
  applyResult(p);
  broadcast();
}

function mark(pid, r, c) {
  const p = game.players[pid];
  const owed = p && (p.pendingMarks || []);
  if (!p || !owed.length || game.phase === "lobby") return;
  const idx = owed.findIndex(x => x.color === p.card[r]?.[c]);
  if (idx < 0 || p.marks[r][c]) return;
  const [used] = owed.splice(idx, 1);
  p.marks[r][c] = true;
  if (used.round === game.roundNo) p.roundMark = { r, c };
  checkBingo(p);
  broadcast();
}

function steal(pid, target, r, c) {
  const p = game.players[pid], o = game.players[target];
  if (!p || !o || !p.pendingSteal || pid === target || !o.marks[r]?.[c] || game.phase === "lobby") return;
  o.marks[r][c] = false;
  if (o.roundMark && o.roundMark.r === r && o.roundMark.c === c) o.roundMark = null;
  p.pendingSteal = false;
  toTV({ t: "steal", by: p.name, from: o.name, byPid: p.pid, fromPid: o.pid, r, c, fromCard: o.card, fromMarks: o.marks.map(row => row.slice()), byCard: p.card, byMarks: p.marks });
  broadcast();
}

function checkBingo(p) {
  const line = bingoLine(p.marks);
  if (line && !game.winners.some(w => w.pid === p.pid)) {
    game.winners.push({ pid: p.pid, name: p.name, line });
    game.phase = "over";
    toTV({ t: "bingo", name: p.name });
    lights.celebrate(COLOR_KEYS.map(k => COLORS[k].rgb));
  }
}

function nextRound(force) {
  if (game.phase !== "reveal") return;
  const waiting = Object.values(game.players).filter(p => p.connected && ((p.pendingMarks || []).length || p.pendingSteal));
  if (waiting.length && !force) return toTV({ t: "toast", msg: "Waiting for " + waiting.map(p => p.name).join(", ") });
  // anything not used by now is lost — no saving squares for later
  for (const p of Object.values(game.players)) { p.pendingMarks = []; p.pendingSteal = false; }
  // owed squares and steals stay until the player uses them
  game.phase = "ready";
  game.round = null;
  if (xmasOn()) lights.festive();
  broadcast();
}

function newGame(mode, type, opts = {}) {
  clearRoundTimer(); clearTlTimer();
  type = type || game.type;
  const coopKind = type === "timeline" ? ("coop" in opts ? opts.coop : (game.coop && game.coop.kind)) : null;
  const coopName = String(opts.coopName || (game.coop && game.coop.name) || game.coopName || "The Crew").slice(0, 30);
  const teamOn = coopKind ? true : "teams" in opts ? !!opts.teams : !!game.teamMode;
  const teamCount = coopKind ? 1 : Math.max(2, Math.min(4, Number(opts.teamCount || game.teamCount || 2)));
  const players = {};
  for (const p of Object.values(game.players)) players[p.pid] = { pid: p.pid, name: p.name, connected: p.connected, host: p.host, team: p.team, card: makeCard(), marks: emptyMarks() };
  const keepCount = game.teamCount;
  game = freshGame(mode || game.mode, { players, settings: game.settings, type, target: game.target, teamMode: teamOn, teamCount: coopKind ? (keepCount || 2) : teamCount,
    coop: coopKind ? { kind: coopKind, name: coopName, score: 0, streak: 0, bestStreak: 0, strikes: 0, rounds: 0, skips: 0, bonus: 0, rank: null, done: false } : null });
  game.coopName = coopName;
  if (type === "timeline") {
    if (coopKind) { makeTeams(1); game.teams.team0.name = coopName; for (const p of Object.values(game.players)) p.team = "team0"; }
    else if (teamOn) { const old = Object.values(players).map(p => p.team); makeTeams(teamCount); Object.values(game.players).forEach((p, i) => { if (old[i] && game.teams[old[i]]) p.team = old[i]; }); balanceTeams(false); }
    else for (const p of Object.values(game.players)) tlSetup(p);
  }
  broadcast();
}

function joinPlayer(name, pid) {
  name = String(name || "").trim().slice(0, 20);
  if (pid && game.players[pid]) return game.players[pid];
  if (!name) return null;
  // Same name as someone who dropped off? Give them their old card back instead of a duplicate.
  const same = Object.values(game.players).filter(p => p.name.toLowerCase() === name.toLowerCase());
  const back = same.find(p => !p.connected);
  if (back) return back;
  if (same.length) { let n = 2; while (Object.values(game.players).some(p => p.name.toLowerCase() === `${name} ${n}`.toLowerCase())) n++; name = `${name} ${n}`; }
  const p = { pid: id(), name, connected: true, card: makeCard(), marks: emptyMarks() };
  game.players[p.pid] = p;
  if (game.type === "timeline") { if (teamMode()) balanceTeams(false); else tlSetup(p); }
  return p;
}

/* ---------------- Timeline game (classic Hitster) ---------------- */
// A "unit" owns a timeline + tokens: each player, or each team when teams are on.
const TL_START_TOKENS = 2, TL_MAX_TOKENS = 5, TL_CHALLENGE_SECS = 20;
const TEAM_NAMES = ["Pink", "Blue", "Green", "Yellow"];
const TEAM_COLORS = ["#FF3B8D", "#2F8CFF", "#2ECC71", "#FFD60A"];
let tlTimer = null;
function clearTlTimer() { clearTimeout(tlTimer); tlTimer = null; }

const teamMode = () => game.type === "timeline" && !!game.teamMode;
const units = () => teamMode() ? Object.values(game.teams || {}) : Object.values(game.players);
const unitById = id => teamMode() ? (game.teams || {})[id] : game.players[id];
const unitOf = p => teamMode() ? (game.teams || {})[p.team] : p;
const members = u => Object.values(game.players).filter(p => p.team === u.pid);
const isOn = u => teamMode() ? members(u).some(p => p.connected) : !!u.connected;
const who = p => teamMode() && unitOf(p) ? `${p.name} (${unitOf(p).name})` : p.name;

function drawCard() {
  const s = pickSong() || (() => { const list = xmasOn() ? XMAS : BUILTIN, b = list[rand(list.length)]; return Object.assign({}, b, { year: songYear(b) }); })();
  return s;
}
const cardOf = s => ({ year: s.year, title: s.title, artist: s.artist });
function tlInsert(u, card) {
  u.timeline.push(card);
  u.timeline.sort((a, b) => a.year - b.year);
}
function tlSetup(u) {
  u.timeline = []; u.tokens = TL_START_TOKENS;
  tlInsert(u, cardOf(drawCard()));
}
function makeTeams(count) {
  game.teams = {};
  for (let i = 0; i < count; i++) { const t = { pid: "team" + i, name: "Team " + TEAM_NAMES[i], team: true }; tlSetup(t); game.teams[t.pid] = t; }
  balanceTeams(false);
}
// put players without a (valid) team on the smallest team; shuffle = deal everyone out fresh
function balanceTeams(shuffleAll) {
  const ids = Object.keys(game.teams || {}); if (!ids.length) return;
  const ps = Object.values(game.players);
  if (shuffleAll) { shuffle(ps); ps.forEach(p => { p.team = null; }); }
  for (const p of ps) if (!ids.includes(p.team)) {
    const size = id => Object.values(game.players).filter(x => x.team === id).length;
    p.team = ids.slice().sort((a, b) => size(a) - size(b))[0];
  }
}
function slotOk(timeline, slot, y) {
  if (slot == null || slot < 0 || slot > timeline.length) return false;
  const before = timeline[slot - 1], after = timeline[slot];
  return (!before || before.year <= y) && (!after || y <= after.year);
}
const turnOrder = () => units().filter(u => !teamMode() || members(u).length).map(u => u.pid);
const activeId = () => { const o = turnOrder(); return o.length ? o[game.turn % o.length] : null; };
const activePid = activeId;

function tlView() {
  if (game.type !== "timeline") return null;
  const t = game.tl, reveal = ["reveal", "over"].includes(game.phase);
  return {
    turnPid: activeId(), phase: game.phase,
    hasSong: !!(t && t.song), endsAt: t && t.endsAt,
    slot: t && t.locked ? t.slot : null, locked: !!(t && t.locked),
    pick: t ? t.slot : null, placedBy: t ? t.placedBy || null : null,   // live pick, so teammates see it move
    passes: t ? (t.passes || []) : [], waitingOn: t && game.phase === "challenge" ? challengeLeft().map(u => u.name) : [],
    challenges: t ? t.challenges.map(c => ({ pid: c.pid, name: unitById(c.pid) ? unitById(c.pid).name : "?", slot: c.slot })) : [],
    song: reveal && t && t.card ? t.card : null,
    guess: t && (reveal || game.phase === "placing") ? t.guess : null,
    result: reveal && t ? t.result : null,
  };
}
const teamColor = u => u && u.team ? (u.color || TEAM_COLORS[Number(String(u.pid).replace("team", ""))]) : null;
const hexRgb = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));
function teamsView() {
  if (!teamMode()) return null;
  return units().map(u => ({ pid: u.pid, name: u.name, color: teamColor(u) || "#888", timeline: u.timeline, tokens: u.tokens, connected: isOn(u),
    members: members(u).map(p => ({ pid: p.pid, name: p.name, connected: p.connected })) }));
}

function tlPlay() {
  if (game.type !== "timeline" || !["ready", "lobby"].includes(game.phase) || !activeId()) return;
  clearTlTimer();
  game.roundNo++;
  game.tl = { song: null, slot: null, locked: false, guess: { title: "", artist: "" }, challenges: [], passes: [], endsAt: null, card: null, result: null };
  if (musicOn()) {
    const song = pickSong();
    if (song) { game.tl.song = song; playSong(song); } else toTV({ t: "toast", msg: "No songs match your pool settings" });
  }
  tlStartPlacing();
}
function tlStartPlacing() {
  game.phase = "placing";
  game.tl.endsAt = Date.now() + game.settings.timer * 1000;
  clearTlTimer();
  tlTimer = setTimeout(() => tlLock(true), game.settings.timer * 1000);
  broadcast();
}
// Who could still challenge: not the active one, online, has a token, hasn't challenged or passed
function challengeLeft() {
  const t = game.tl; if (!t) return [];
  return units().filter(x => x.pid !== activeId() && isOn(x) && x.tokens > 0 && !t.challenges.some(c => c.pid === x.pid) && !(t.passes || []).includes(x.pid));
}
function tlLock(timesUp) {
  if (game.phase !== "placing") return;
  clearTlTimer();
  game.tl.locked = true;
  if (timesUp) toTV({ t: "timesup" });
  // anyone with a token can challenge — even with their phone away, the host can enter it for them
  const canChallenge = units().some(u => u.pid !== activeId() && u.tokens > 0);
  if (game.tl.slot != null && canChallenge) {
    game.phase = "challenge";
    game.tl.endsAt = Date.now() + TL_CHALLENGE_SECS * 1000;
    tlTimer = setTimeout(tlEndChallenge, TL_CHALLENGE_SECS * 1000);
    broadcast();
  } else tlEndChallenge();
}
function tlEndChallenge() {
  if (!["challenge", "placing"].includes(game.phase)) return;
  clearTlTimer();
  game.phase = "judge";
  const s = game.tl.song;
  if (s) return tlReveal({ year: s.year, title: s.title, artist: s.artist }, true);
  broadcast();   // host types the year / title / artist
}
function tlReveal(truth, auto) {
  if (!["judge", "reveal"].includes(game.phase)) return;
  const t = game.tl, y = Number(truth.year);
  if (!Number.isFinite(y) || y < 1000) return;
  const owner = unitById(activeId());
  // re-judging: undo the previous result first
  if (t.result) {
    const prevOwner = unitById(t.result.winnerPid);
    if (prevOwner && t.card) { const i = prevOwner.timeline.indexOf(t.cardRef); if (i >= 0) prevOwner.timeline.splice(i, 1); }
    if (t.result.token && owner) owner.tokens = Math.max(0, owner.tokens - 1);
    game.winners = game.winners.filter(w => w.pid !== t.result.winnerPid || w.round !== game.roundNo);
  }
  if (t.song && !auto && y !== t.song.year) { yearFix[songKey(t.song)] = y; writeJSON("yearfix.json", yearFix); }
  t.card = { year: y, title: truth.title || (t.song && t.song.title) || "", artist: truth.artist || (t.song && t.song.artist) || "" };
  let winnerPid = null;
  if (owner && slotOk(owner.timeline, t.slot, y)) winnerPid = owner.pid;
  else {
    const c = t.challenges.find(c => owner && slotOk(owner.timeline, c.slot, y));
    if (c) winnerPid = c.pid;
  }
  if (game.coop) {
    if (t.coopSnap) game.coop = Object.assign({}, t.coopSnap); else t.coopSnap = Object.assign({}, game.coop);
    t.coopPts = coopScore(winnerPid === activeId(), t.guess, t.card);
  }
  let token = false;
  if (!game.coop && owner && t.card.title && t.card.artist && titleOk(t.guess.title, t.card.title) && fuzzy(t.guess.artist, t.card.artist) && owner.tokens < TL_MAX_TOKENS) { owner.tokens++; token = true; }
  t.cardRef = null;
  if (winnerPid) { const w = unitById(winnerPid); t.cardRef = Object.assign({}, t.card); tlInsert(w, t.cardRef); }
  t.result = { winnerPid, winnerName: winnerPid ? unitById(winnerPid).name : null, activeCorrect: winnerPid === activeId(), token,
               correctSlot: owner ? owner.timeline.filter(c => c !== t.cardRef && c.year < y).length : null, coop: t.coopPts || null };
  game.phase = "reveal";
  if (teamMode()) {   // teams: flash green (right) / red (wrong), then back to the team that's up
    const up = teamColor(unitById(activeId()));
    lights.flashThen(t.result.activeCorrect ? COLORS.green.rgb : [255, 0, 0], up ? hexRgb(up) : COLORS.purple.rgb);
  } else if (winnerPid) lights.land(COLORS.green.rgb); else lights.timesUp(COLORS.pink.rgb);
  tlCheckWin();
  broadcast();
}
function tlCheckWin() {
  if (game.coop) return coopCheckEnd();
  const done = units().filter(u => u.timeline && u.timeline.length >= game.target);
  if (done.length) {
    for (const u of done) if (!game.winners.some(w => w.pid === u.pid)) game.winners.push({ pid: u.pid, name: u.name, round: game.roundNo });
    game.phase = "over"; clearTlTimer();
    const cols = done.map(u => teamColor(u)).filter(Boolean);
    toTV({ t: "bingo", name: done.map(u => u.name).join(" & "), colors: cols });
    lights.celebrate(cols.length ? cols.map(hexRgb) : COLOR_KEYS.map(k => COLORS[k].rgb));
  }
}
/* ---------- Co-op Timeline: the whole room vs the scoreboard ---------- */
const COOP = { place: 100, title: 25, artist: 25, year: 50, skip: 25, speedMax: 500, speedStep: 50, strikes: 3 };
function coopScore(correct, guess, card) {
  const c = game.coop; c.rounds++;
  const g = guess || {};
  const pts = {
    place: correct ? COOP.place : 0,
    title: card.title && titleOk(g.title || "", card.title) ? COOP.title : 0,
    artist: card.artist && fuzzy(g.artist || "", card.artist) ? COOP.artist : 0,
    year: g.year && Number(g.year) === Number(card.year) ? COOP.year : 0,
  };
  if (correct) { c.streak++; c.bestStreak = Math.max(c.bestStreak, c.streak); } else { c.streak = 0; if (c.kind === "strikes") c.strikes++; }
  pts.mult = c.streak >= 5 ? 2 : c.streak >= 3 ? 1.5 : 1;
  pts.total = Math.round((pts.place + pts.title + pts.artist + pts.year) * pts.mult);
  c.score += pts.total;
  return pts;
}
function coopCheckEnd() {
  const c = game.coop, team = units()[0];
  const cards = team ? team.timeline.length : 0;
  const over = c.kind === "race" ? cards >= game.target : c.strikes >= COOP.strikes;
  if (!over || c.done) return;
  c.done = true; c.cards = cards;
  if (c.kind === "race") c.bonus = Math.max(0, COOP.speedMax - COOP.speedStep * Math.max(0, c.rounds - (game.target - 1)));
  c.score += c.bonus;
  const list = leaderboard[c.kind] = leaderboard[c.kind] || [];
  const entry = { name: c.name, score: c.score, rounds: c.rounds, cards, bestStreak: c.bestStreak, target: c.kind === "race" ? game.target : null, players: Object.values(game.players).map(p => p.name), date: new Date().toISOString() };
  list.push(entry); list.sort((a, b) => b.score - a.score); leaderboard[c.kind] = list.slice(0, 25);
  c.rank = leaderboard[c.kind].indexOf(entry) + 1 || null;
  writeJSON("leaderboard.json", leaderboard);
  game.phase = "over"; clearTlTimer();
  game.winners = c.kind === "race" ? [{ pid: team.pid, name: team.name, round: game.roundNo }] : [];
  toTV({ t: "coopOver", rank: c.rank, score: c.score, kind: c.kind });
  if (c.rank === 1 || c.kind === "race") lights.celebrate(c.rank === 1 ? COLOR_KEYS.map(k => COLORS[k].rgb) : [hexRgb(TEAM_COLORS[0])]);
  else lights.timesUp([255, 0, 0]);
}

// Teams: lights show the color of the team that's up
function teamLights() { if (teamMode()) { const c = teamColor(unitById(activeId())); if (c) lights.solid(hexRgb(c)); } }
function tlNext() {
  if (game.phase !== "reveal") return;
  const n = Math.max(1, turnOrder().length);
  game.turn = (game.turn + 1) % n;
  // (no auto-skipping people whose phones are away — the host can play for them; remove someone who left in Settings → Players)
  game.tl = null; game.phase = "ready";
  if (xmasOn() && !teamMode()) lights.festive(); else teamLights();
  broadcast();
}
function tlPlayerMsg(p, m) {
  const u = unitOf(p); if (!u) return;
  const isActive = u.pid === activeId(), t = game.tl;
  if (m.t === "tlPlace" && isActive && game.phase === "placing") { const n = u.timeline.length; t.slot = Math.max(0, Math.min(n, Number(m.slot))); t.placedBy = p.name; broadcast(); }
  else if (m.t === "tlGuess" && isActive && game.phase === "placing") { t.guess = { title: String(m.title || "").slice(0, 80), artist: String(m.artist || "").slice(0, 80), year: String(m.year || "").replace(/\D/g, "").slice(0, 4) }; broadcastGuess(p); }
  else if (m.t === "tlLock" && isActive && game.phase === "placing" && t.slot != null) tlLock(false);
  else if (m.t === "tlChallenge" && !isActive && game.phase === "challenge" && u.tokens > 0) {
    const slot = Number(m.slot), owner = unitById(activeId());
    if (!owner || slot < 0 || slot > owner.timeline.length || slot === t.slot || t.challenges.some(c => c.pid === u.pid || c.slot === slot)) return;
    u.tokens--; t.challenges.push({ pid: u.pid, slot });
    toTV({ t: "toast", msg: `HITSTER! ${who(p)} challenges` });
    if (!challengeLeft().length) tlEndChallenge(); else broadcast();
  }
  else if (m.t === "tlPass" && !isActive && game.phase === "challenge") {   // "No challenge" — reveal as soon as everyone has passed or challenged
    t.passes = t.passes || []; if (!t.passes.includes(u.pid)) t.passes.push(u.pid);
    if (!challengeLeft().length) tlEndChallenge(); else broadcast();
  }
  else if (m.t === "tlSkip" && isActive && game.phase === "placing" && (game.coop || u.tokens > 0)) {
    if (game.coop) { game.coop.score = Math.max(0, game.coop.score - COOP.skip); game.coop.skips++; game.coop.streak = 0; }
    else u.tokens--;
    if (musicOn()) { const song = pickSong(); if (song) { t.song = song; playSong(song); } }
    t.slot = null; t.guess = { title: "", artist: "" };
    toTV({ t: "toast", msg: game.coop ? `${p.name} skipped the song (−${COOP.skip})` : `${who(p)} skipped the song (1 token)` });
    tlStartPlacing();
  }
  else if (m.t === "tlBuy" && !game.coop && game.settings.allowBuy && isActive && ["ready", "placing"].includes(game.phase) && u.tokens >= 3) {
    u.tokens -= 3; const c = cardOf(drawCard()); tlInsert(u, c);
    toTV({ t: "toast", msg: `${who(p)} traded 3 tokens for a card: ${c.title} (${c.year})` });
    tlCheckWin(); broadcast();
  }
}
// teammates see each other's title/artist guesses as they type
function broadcastGuess(from) {
  toTV({ t: "liveGuess", guess: game.tl.guess, by: from.name });   // the TV shows what's being typed
  if (!teamMode()) return;
  for (const ws of wss.clients) if (ws.role === "player" && ws.pid !== from.pid && game.players[ws.pid] && game.players[ws.pid].team === from.team)
    send(ws, { t: "teamGuess", guess: game.tl.guess, by: from.name });
}

/* ---------------- Hue lights via Home Assistant ---------------- */
const lights = (() => {
  const ROOMS = ["Kitchen", "Family Room", "Pool", "Dining Room"];
  const DEFAULT_ONLY = { "dining room": /chandelier/i };
  const EXCLUDE = /pendant|under.?cabinet|under.?cabinte|\bfan\b|patio[ _]?[12]\b|pentair/i;
  const COLOR_MODES = ["hs", "xy", "rgb", "rgbw", "rgbww"];
  let run = 0, snapshot = false, roomData = [];
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const on = () => HA_URL && HA_TOKEN && game.settings.lights.enabled && game.settings.lights.rooms.length;

  async function ha(p, body) {
    if (!homeOk()) throw new Error(AWAY_MSG);
    const res = await fetch(HA_URL + p, { method: "POST", headers: { Authorization: "Bearer " + HA_TOKEN, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    if (!res.ok) throw new Error("HA " + res.status);
    return (res.headers.get("content-type") || "").includes("json") ? res.json() : res.text();
  }
  async function loadRooms() {
    const want = JSON.stringify(ROOMS.map(r => r.toLowerCase()));
    const t = `{% set ns = namespace(out=[]) %}{% for a in areas() %}{% if (area_name(a) | lower) in ${want} %}{% set ls = namespace(l=[]) %}{% for e in area_entities(a) | select('match','light\\\\.') %}{% set fn = (state_attr(e,'friendly_name') or e) | lower %}{% if not state_attr(e,'is_hue_group') and state_attr(e,'entity_id') is none and state_attr(e,'hue_type') is none and 'entertainment' not in fn and 'entertainment' not in e %}{% set ls.l = ls.l + [{'id': e, 'name': state_attr(e,'friendly_name') or e, 'modes': state_attr(e,'supported_color_modes')}] %}{% endif %}{% endfor %}{% if ls.l %}{% set ns.out = ns.out + [{'id': a, 'name': area_name(a), 'lights': ls.l}] %}{% endif %}{% endif %}{% endfor %}{{ ns.out | tojson }}`;
    const idx = n => ROOMS.findIndex(r => r.toLowerCase() === n.toLowerCase());
    roomData = JSON.parse(await ha("/api/template", { template: t }))
      .map(r => Object.assign(r, { lights: r.lights.filter(l => !EXCLUDE.test(l.name) && !EXCLUDE.test(l.id) && (!Array.isArray(l.modes) || l.modes.some(m => COLOR_MODES.includes(m)))) }))
      .filter(r => r.lights.length).sort((a, b) => idx(a.name) - idx(b.name));
    return { rooms: roomData, missing: ROOMS.filter(n => !roomData.some(r => r.name.toLowerCase() === n.toLowerCase())) };
  }
  function pickedIn(room) {
    const valid = room.lights.map(l => l.id), pick = game.settings.lights.pick || {};
    if (pick[room.id]) return pick[room.id].filter(x => valid.includes(x));
    const only = DEFAULT_ONLY[room.name.toLowerCase()];
    if (only) { const m = room.lights.filter(l => only.test(l.name) || only.test(l.id)).map(l => l.id); if (m.length) return m; }
    return valid;
  }
  async function selected() {
    if (!roomData.length) await loadRooms();
    const ents = [...new Set(roomData.filter(r => game.settings.lights.rooms.includes(r.id)).flatMap(pickedIn))];
    if (!ents.length) return [];
    return JSON.parse(await ha("/api/template", { template: `{{ ${JSON.stringify(ents)} | reject('is_state','unavailable') | list | tojson }}` }));
  }
  const set = (e, rgb, bri) => ha("/api/services/light/turn_on", Object.assign({ entity_id: e, brightness_pct: bri, transition: 0 }, rgb ? { rgb_color: rgb } : {}));
  async function blink(e, rgb, n, onMs, offMs, my) {
    for (let i = 0; i < n; i++) {
      if (my !== run) return; await set(e, rgb, 100); await sleep(onMs);
      if (my !== run) return; await set(e, null, 5); await sleep(offMs);
    }
  }
  let last = [];
  async function effect(rgb, flashRgb, n, onMs, offMs) {
    if (!on()) return;
    const my = ++run;
    try {
      const e = await selected(); last = e;
      if (!e.length) return;
      if (!snapshot) { await ha("/api/services/scene/create", { scene_id: "music_bingo_before", snapshot_entities: e }); snapshot = true; }
      if (flashRgb) await blink(e, flashRgb, n, onMs, offMs, my);
      if (my === run) await set(e, rgb, 100);
    } catch (err) { console.warn("lights:", err.message); }
  }
  return {
    loadRooms, pickedIn,
    land: rgb => effect(rgb, game.settings.lights.blink ? rgb : null, 3, 400, 300),
    // 🎄 between rounds: every other light red and green
    async festive() {
      if (!on()) return;
      const my = ++run;
      try {
        const e = await selected(); last = e; if (!e.length || my !== run) return;
        if (!snapshot) { await ha("/api/services/scene/create", { scene_id: "music_bingo_before", snapshot_entities: e }); snapshot = true; }
        const red = e.filter((_, i) => i % 2 === 0), green = e.filter((_, i) => i % 2);
        if (my === run) await set(red, [255, 0, 0], 100);
        if (green.length && my === run) await set(green, [0, 255, 40], 100);
      } catch (err) { console.warn("lights:", err.message); }
    },
    solid: rgb => effect(rgb, null, 0, 0, 0),                       // just set the color
    flashThen: (flashRgb, endRgb) => effect(endRgb, flashRgb, 4, 350, 250),   // flash one color, settle on another
    timesUp: rgb => game.settings.lights.timesup && effect(rgb, [255, 0, 0], 4, 350, 250),
    // Winner: flash their team color (or every game color for a solo winner), then stay on it
    async celebrate(rgbs) {
      if (!on()) return;
      const my = ++run;
      try {
        const e = await selected(); last = e; if (!e.length) return;
        if (!snapshot) { await ha("/api/services/scene/create", { scene_id: "music_bingo_before", snapshot_entities: e }); snapshot = true; }
        for (let i = 0; i < 10; i++) {
          if (my !== run) return; await set(e, rgbs[i % rgbs.length], 100); await sleep(450);
          if (rgbs.length === 1) { if (my !== run) return; await set(e, null, 5); await sleep(300); }
        }
        if (my === run) await set(e, rgbs[0], 100);
      } catch (err) { console.warn("lights:", err.message); }
    },
    async test() { const e = await selected(); const my = ++run; for (const k of COLOR_KEYS) { if (my !== run) break; await set(e, COLORS[k].rgb, 100); await sleep(600); } return e.length; },
    async restore() { run++; if (!snapshot) return false; await ha("/api/services/scene/turn_on", { entity_id: "scene.music_bingo_before" }); snapshot = false; return true; },
    resetSnapshot() { snapshot = false; },
  };
})();


// Everything the TV can do. A player marked as host can do the in-game subset (HOST_PHONE).
const HOST_PHONE = new Set(["spin", "lock", "reveal", "override", "next", "start", "tlPlay", "tlLockNow", "tlEndChallenge", "tlReveal", "tlNext", "tlToken",
  "coopCredit", "teamEdit", "volume", "volumeRead", "musicPause", "musicResume", "musicReplay", "musicSkip", "ripIt", "newgame", "setTeam", "shuffleTeams"]);
// Co-op players (not host) only get the basics; fixes, volume, pause and rip stay with the TV / host
const COOP_PHONE = new Set(["start", "tlPlay", "tlLockNow", "tlNext"]);
async function hostAction(ws, m) {
    switch (m.t) {
      case "spin": if (game.type === "bingo") spin(); break;
      case "lock": lock(false); break;
      case "reveal": reveal(m.truth || {}); break;
      case "override": override(m.pid, m.correct); break;
      case "next": nextRound(!!m.force); break;
      case "newgame": newGame(m.mode, m.gameType, { coop: "coop" in m ? m.coop : (game.nextCoop !== undefined ? game.nextCoop : game.coop && game.coop.kind), teams: "teams" in m ? m.teams : (game.nextTeamMode ?? game.teamMode), teamCount: m.teamCount || game.nextTeamCount || game.teamCount }); break;
      case "start": if (game.phase === "lobby") {
        game.phase = "ready"; if (xmasOn() && !teamMode()) lights.festive(); else if (game.type === "timeline") teamLights();
        if (game.coop && musicOn() && units()[0] && units()[0].timeline[0]) {   // co-op: hear the card you start with
          const c = units()[0].timeline[0]; game.coop.starting = true;
          playSong(c).catch(e => toTV({ t: "toast", msg: "Music: " + e.message }));
          toTV({ t: "toast", msg: `🎵 Your starting song: ${c.title} — ${c.artist} (${c.year})` });
        }
        broadcast();
      } break;
      case "coopCredit": {   // give (or take back) title/artist/year points after the reveal — "close enough"
        const t = game.tl, c = game.coop, p = t && t.result && t.result.coop;
        if (!c || !p || game.phase !== "reveal" || !["title", "artist", "year"].includes(m.field)) break;
        const old = p.total; p[m.field] = p[m.field] ? 0 : COOP[m.field];
        p.total = Math.round((p.place + p.title + p.artist + p.year) * p.mult);
        c.score = Math.max(0, c.score + p.total - old); p.credited = true; broadcast(); break; }
      case "gameType": if (game.phase === "lobby" && ["bingo", "timeline"].includes(m.gameType) && m.gameType !== game.type) newGame(game.mode, m.gameType, { coop: game.nextCoop || null, teams: game.nextTeamMode ?? game.teamMode, teamCount: game.nextTeamCount || game.teamCount }); break;
      case "coopNow": if (game.phase === "lobby" && game.type === "timeline") { game.nextCoop = ["race", "strikes"].includes(m.kind) ? m.kind : null; newGame(game.mode, "timeline", { coop: ["race", "strikes"].includes(m.kind) ? m.kind : null, coopName: m.name }); } break;
      case "coopName": if (game.coop && !game.coop.done) { game.coop.name = game.coopName = String(m.name || "The Crew").slice(0, 30); if (game.teams && game.teams.team0) game.teams.team0.name = game.coop.name; broadcast(); } break;
      case "clearLeaderboard": leaderboard = { race: [], strikes: [] }; writeJSON("leaderboard.json", leaderboard); broadcast(); break;
      case "teamsNow": if (game.phase === "lobby" && game.type === "timeline") { game.nextTeamMode = !!m.teams; if (m.teamCount) game.nextTeamCount = m.teamCount; game.nextCoop = null; newGame(game.mode, "timeline", { coop: null, teams: !!m.teams, teamCount: m.teamCount || game.nextTeamCount || game.teamCount }); } break;
      case "target": game.target = Math.max(3, Math.min(20, Number(m.target) || 10)); broadcast(); break;
      case "tlPlay": tlPlay(); break;
      case "tlLockNow": tlLock(false); break;
      case "tlEndChallenge": tlEndChallenge(); break;
      // Host plays for people away from their phones (hot tub rules)
      case "hostPlace": { const t = game.tl, u = unitById(activeId());
        if (t && u && game.phase === "placing") { t.slot = Math.max(0, Math.min(u.timeline.length, Number(m.slot))); t.placedBy = "Host"; broadcast(); } break; }
      case "hostChallenge": { const t = game.tl, owner = unitById(activeId()), u = unitById(m.pid), slot = Number(m.slot);
        if (!t || !owner || !u || game.phase !== "challenge" || u.pid === owner.pid || u.tokens < 1) break;
        if (slot < 0 || slot > owner.timeline.length || slot === t.slot || t.challenges.some(c => c.pid === u.pid || c.slot === slot)) break;
        u.tokens--; t.challenges.push({ pid: u.pid, slot });
        toTV({ t: "toast", msg: `HITSTER! ${u.name} challenges` });
        if (!challengeLeft().length) tlEndChallenge(); else broadcast(); break; }
      case "hostUnchallenge": { const t = game.tl, i = t ? t.challenges.findIndex(c => c.pid === m.pid) : -1;
        if (i >= 0 && game.phase === "challenge") { const u = unitById(m.pid); if (u) u.tokens = Math.min(TL_MAX_TOKENS, u.tokens + 1); t.challenges.splice(i, 1); broadcast(); } break; }
      case "tlReveal": tlReveal(m.truth || {}); break;
      case "tlNext": tlNext(); break;
      case "tlToken": {   // host overrides the naming token for this round
        const t = game.tl, owner = unitById(activeId());
        if (t && t.result && owner && ["reveal", "over"].includes(game.phase)) {
          if (m.grant && !t.result.token && owner.tokens < TL_MAX_TOKENS) { owner.tokens++; t.result.token = true; }
          else if (!m.grant && t.result.token) { owner.tokens = Math.max(0, owner.tokens - 1); t.result.token = false; }
          broadcast();
        }
        break;
      }
      case "tokenAdjust": { const u = unitById(m.pid); if (u && typeof u.tokens === "number") { u.tokens = Math.max(0, Math.min(TL_MAX_TOKENS, u.tokens + (m.delta > 0 ? 1 : -1))); broadcast(); } break; }
      case "tlTurn": if (game.phase === "ready" && turnOrder().includes(m.pid)) { game.turn = turnOrder().indexOf(m.pid); teamLights(); broadcast(); } break;
      case "makeHost": { const p = game.players[m.pid]; if (p) { p.host = !!m.on; broadcast(); } break; }
      case "setTeam": { const p = game.players[m.pid]; if (p && game.teams && game.teams[m.team]) { p.team = m.team; broadcast(); } break; }
      case "teamEdit": { const u = game.teams && game.teams[m.pid];   // rename / recolor a team
        if (!u) break;
        if (typeof m.name === "string" && m.name.trim()) { u.name = m.name.trim().slice(0, 24); if (game.coop) game.coop.name = game.coopName = u.name; }
        if (/^#[0-9a-f]{6}$/i.test(m.color || "")) { u.color = m.color; if (u.pid === activeId()) teamLights(); }
        broadcast(); break; }
      case "shuffleTeams": if (teamMode()) { balanceTeams(true); broadcast(); } break;
      case "teamSettings":   // takes effect at the next Timeline game
        if ("teamMode" in m) game.nextTeamMode = !!m.teamMode;
        if ("coop" in m) game.nextCoop = m.coop || null;
        if (m.teamCount) game.nextTeamCount = Math.max(2, Math.min(4, Number(m.teamCount)));
        broadcast(); break;
      case "edition": {   // 🎄 Christmas on/off — only before a game starts, because the songs and starting cards change
        if (!!m.xmas === xmasOn()) break;
        if (game.phase !== "lobby") { send(ws, { t: "toast", msg: "Start a new game first, then switch 🎄 Christmas on or off" }); break; }
        game.settings.xmas = !!m.xmas; recentTitles = [];
        if (game.type === "timeline") for (const u of units()) tlSetup(u);   // fresh starting cards from the right list
        broadcast(); break;
      }
      case "mode": if (["lobby", "ready"].includes(game.phase) && CATEGORIES[m.mode]) { game.mode = m.mode; broadcast(); } break;
      case "kick": delete game.players[m.pid]; broadcast(); break;
      case "settings":
        if (m.timer) game.settings.timer = Math.max(10, Math.min(300, Number(m.timer) || 60));
        if (typeof m.fair === "boolean") { game.settings.fair = m.fair; game.bag = []; }
        if (typeof m.allowBuy === "boolean") game.settings.allowBuy = m.allowBuy;
        if (typeof m.greenArtist === "boolean" && !(game.round && game.round.color === "green" && ["spinning", "answering", "locked"].includes(game.phase))) game.settings.greenArtist = m.greenArtist;
        if (m.lights) { Object.assign(game.settings.lights, m.lights); lights.resetSnapshot(); }
        broadcast(); break;
      case "lightsRooms":
        try { const r = await lights.loadRooms(); send(ws, { t: "lightsRooms", rooms: r.rooms.map(x => Object.assign({}, x, { picked: lights.pickedIn(x) })), missing: r.missing }); }
        catch (e) { send(ws, { t: "lightsRooms", error: e.message }); }
        break;
      case "lightsTest":
        try { send(ws, { t: "toast", msg: `Tested ${await lights.test()} lights` }); } catch (e) { send(ws, { t: "toast", msg: "Light test failed: " + e.message }); }
        break;
      case "musicSettings": {
        const mm = game.settings.music;
        for (const k of ["source", "builtin", "genres", "decades", "playlists", "deviceId", "deviceName", "startSec", "player", "haEntity", "haEntities", "haName", "haMA"]) if (k in m) mm[k] = m[k];
        if ("haEntities" in m) lastJoin = "";
        broadcast(); break;
      }
      case "spotifyAuthUrl":
        if (!spotify.configured()) send(ws, { t: "toast", msg: "Add SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET to the container first" });
        else send(ws, { t: "spotifyAuthUrl", url: spotify.authUrl(), redirectUri: spotify.redirectUri });
        break;
      case "spotifyCode":
        try { await spotify.exchange(m.text); send(ws, { t: "toast", msg: "Spotify connected" }); broadcast(); }
        catch (e) { send(ws, { t: "toast", msg: "Spotify: " + e.message }); }
        break;
      case "spotifyDisconnect": spotify.disconnect(); broadcast(); break;
      case "spotifyDevices":
        try { send(ws, { t: "spotifyDevices", devices: await spotify.devices() }); }
        catch (e) { send(ws, { t: "spotifyDevices", error: e.message }); }
        break;
      case "spotifyPlaylists":
        try { send(ws, { t: "spotifyPlaylists", playlists: await spotify.myPlaylists() }); }
        catch (e) { send(ws, { t: "spotifyPlaylists", error: e.message }); }
        break;
      case "importPlaylist":
        try {
          const tracks = await spotify.playlistTracks(m.id);
          playlists[m.id] = { name: String(m.name || "Playlist").slice(0, 80), tracks };
          writeJSON("playlists.json", playlists);
          const mm = game.settings.music; if (!mm.playlists.includes(m.id)) mm.playlists.push(m.id);
          send(ws, { t: "toast", msg: `Imported ${tracks.length} songs from ${playlists[m.id].name}` });
          broadcast();
        } catch (e) { send(ws, { t: "toast", msg: "Import failed: " + e.message }); }
        break;
      case "removePlaylist":
        delete playlists[m.id]; writeJSON("playlists.json", playlists);
        game.settings.music.playlists = game.settings.music.playlists.filter(x => x !== m.id);
        broadcast(); break;
      case "ripIt": {   // host rips up the current song: never play it again
        const song = game.type === "timeline" ? (game.tl && game.tl.song) : (game.round && game.round.song);
        if (!song) { send(ws, { t: "toast", msg: "No song to rip up" }); break; }
        const key = songKey(song);
        if (!ripped.some(r => r.key === key)) { ripped.push({ key, title: song.title, artist: song.artist, year: song.year }); writeJSON("ripped.json", ripped); }
        toTV({ t: "ripped", title: song.title, artist: song.artist, year: song.year });   // the big tear-it-up moment
        if (musicOn()) (viaHA() ? haPlayer("media_pause") : spotify.pause(device())).catch(() => {});   // stop the offending song
        const rn = game.roundNo; setTimeout(() => ripReplace(rn), 3600);   // after the animation: a fresh song for the same round
        broadcast(); break;
      }
      case "unrip": ripped = ripped.filter(r => r.key !== m.key); writeJSON("ripped.json", ripped); broadcast(); break;
      case "resetPlayed": played = new Set(); writeJSON("played.json", []); send(ws, { t: "toast", msg: "Played list cleared" }); broadcast(); break;
      case "volume": if (musicOn()) changeVolume(m).catch(e => send(ws, { t: "toast", msg: "Volume: " + e.message })); break;
      case "volumeRead": if (musicOn()) readVolume().then(() => broadcast()); break;
      case "musicPause": if (musicOn()) (viaHA() ? haPlayer("media_pause") : spotify.pause(device())).catch(e => send(ws, { t: "toast", msg: e.message })); break;
      case "musicResume": if (musicOn()) (viaHA() ? haPlayer("media_play") : spotify.resume(device())).catch(e => send(ws, { t: "toast", msg: e.message })); break;
      case "haPlayers":
        try {
          // Only real Sonos speakers (falls back to everything except Plex if there's no Sonos integration)
          // Music Assistant players (recommended) + real Sonos speakers; offline ones hidden
          const t = `{% set ns = namespace(out=[]) %}{% set ma = integration_entities('music_assistant') | select('match','media_player\\.') | list %}{% for e in ma %}{% if states(e) not in ['unavailable','unknown'] %}{% set ns.out = ns.out + [{'id': e, 'name': state_attr(e,'friendly_name') or e, 'ma': true}] %}{% endif %}{% endfor %}{% for e in integration_entities('sonos') | select('match','media_player\\.') %}{% if states(e) not in ['unavailable','unknown'] %}{% set ns.out = ns.out + [{'id': e, 'name': state_attr(e,'friendly_name') or e, 'ma': false}] %}{% endif %}{% endfor %}{{ ns.out | tojson }}`;
          send(ws, { t: "haPlayers", players: JSON.parse(await haApi("/api/template", { template: t })) });
        } catch (e) { send(ws, { t: "haPlayers", error: e.message }); }
        break;
      case "musicReplay":
        if (musicOn() && game.type === "timeline" && game.tl && game.tl.song) playSong(game.tl.song);
        else if (musicOn() && game.round && game.round.song) playSong(game.round.song);
        break;
      case "musicSkip":
        if (musicOn() && game.type === "timeline" && game.tl && ["placing", "challenge"].includes(game.phase)) {
          const song = pickSong(); if (song) { game.tl.song = song; playSong(song); broadcast(); }
        } else if (musicOn() && game.round && ["spinning", "answering", "locked"].includes(game.phase)) {
          const song = pickSong(cat().type === "cover");
          if (song) { game.round.song = song; playSong(song); broadcast(); }
        }
        break;
      case "lightsRestore":
        try { send(ws, { t: "toast", msg: (await lights.restore()) ? "Lights put back" : "Nothing to restore yet" }); } catch (e) { send(ws, { t: "toast", msg: "Restore failed: " + e.message }); }
        break;
    }
}

/* ---------------- Message handling ---------------- */
wss.on("connection", (ws, req) => {
  Object.assign(ws, clientInfo(req));
  ws.on("message", async raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }

    if (m.t === "hello") {
      if (m.role === "tv") {
        if (HOST_PIN) {
          const wait = pinLocked(ws.ip);
          if (wait) return send(ws, { t: "pin", locked: wait });
          if (m.pin !== HOST_PIN) { if (m.pin) pinFail(ws.ip); return send(ws, { t: "pin", wrong: !!m.pin, locked: pinLocked(ws.ip) }); }
          pinFails.delete(ws.ip);
        }
        ws.role = "tv"; send(ws, { t: "where", home: ws.home }); send(ws, { t: "state", s: tvView() });
      } else {
        ws.role = "player";
        const p = joinPlayer(m.name, m.pid);
        if (!p) return send(ws, { t: "needname" });
        ws.pid = p.pid; p.connected = true;
        send(ws, { t: "joined", pid: p.pid });
        broadcast();
      }
      return;
    }

    if (ws.role === "player") {
      const p = game.players[ws.pid]; if (!p) return;
      if ((p.host && HOST_PHONE.has(m.t)) || (game.coop && COOP_PHONE.has(m.t))) { ctlRemote = !ws.home; return hostAction(ws, m); }   // co-op: everyone can move the game along
      if (String(m.t).startsWith("tl")) { if (game.type === "timeline") tlPlayerMsg(p, m); return; }
      if (m.t === "lockIn" && game.phase === "answering") {   // player locks their answer; everyone locked → lock the round
        p.lockedIn = !!m.on && p.answer != null && p.answer !== "";
        const active = Object.values(game.players).filter(x => x.connected);
        if (active.length && active.every(x => x.lockedIn)) lock(false); else broadcast();
      }
      else if (m.t === "answer" && game.phase === "answering") {
        if (p.lockedIn) return;
        p.answer = m.value == null ? null : String(m.value).slice(0, 80);
        broadcast();
        const active = Object.values(game.players).filter(x => x.connected);
        if (active.length && active.every(x => x.answer != null && x.answer !== "")) toTV({ t: "allin" });
      }
      else if (m.t === "mark") mark(ws.pid, m.r, m.c);
      else if (m.t === "steal") steal(ws.pid, m.target, m.r, m.c);
      else if (m.t === "newCard") {   // reshuffle your bingo card until the first spin
        if (game.type === "bingo" && (game.phase === "lobby" || (game.phase === "ready" && !game.roundNo))) { p.card = makeCard(); p.marks = emptyMarks(); broadcast(); }
      }
      else if (m.t === "pickTeam") {   // players choose their own team in the lobby; after that only the TV/host can move them
        if (teamMode() && game.teams[m.team] && game.phase === "lobby") { p.team = m.team; broadcast(); }
      }
      else if (m.t === "skipSteal") { p.pendingSteal = false; broadcast(); }
      else if (m.t === "leave") { delete game.players[ws.pid]; ws.pid = null; broadcast(); }
      return;
    }

    if (ws.role !== "tv") return;
    ctlRemote = !ws.home;
    await hostAction(ws, m);
  });
  ws.on("close", () => {
    if (ws.role === "player" && game.players[ws.pid]) {
      const still = [...wss.clients].some(c => c !== ws && c.pid === ws.pid && c.readyState === 1);
      if (!still) { game.players[ws.pid].connected = false; broadcast(); }
    }
  });
});

// keep connections alive through proxies / sleeping phones
setInterval(() => { for (const ws of wss.clients) if (ws.readyState === 1) ws.ping(); }, 25000);

server.listen(PORT, () => console.log(`Music Bingo on :${PORT}  (TV: /tv, phones: /)`));