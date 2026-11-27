// Minimal Spotify Web API client: auth, playback, search, owned playlists
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const SCOPES = [
  "user-read-playback-state", "user-modify-playback-state",
  "playlist-read-private", "playlist-read-collaborative",
].join(" ");

module.exports = function createSpotify({ dataDir, clientId, clientSecret, redirectUri }) {
  const API = (process.env.SPOTIFY_API_BASE || "https://api.spotify.com/v1").replace(/\/$/, "");
  const ACCOUNTS = (process.env.SPOTIFY_ACCOUNTS_BASE || "https://accounts.spotify.com").replace(/\/$/, "");
  const tokFile = path.join(dataDir, "spotify.json");
  const cacheFile = path.join(dataDir, "uri-cache.json");
  const load = f => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return null; } };
  const write = (f, v) => fs.writeFile(f, JSON.stringify(v), () => {});
  let tok = load(tokFile) || {};
  let cache = load(cacheFile) || {};
  let state = crypto.randomBytes(8).toString("hex");

  const configured = () => !!(clientId && clientSecret && redirectUri);
  const connected = () => !!tok.refresh_token;

  function authUrl() {
    state = crypto.randomBytes(8).toString("hex");
    const q = new URLSearchParams({ response_type: "code", client_id: clientId, scope: SCOPES, redirect_uri: redirectUri, state, show_dialog: "true" });
    return `${ACCOUNTS}/authorize?${q}`;
  }

  async function tokenRequest(params) {
    const res = await fetch(`${ACCOUNTS}/api/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: "Basic " + Buffer.from(`${clientId}:${clientSecret}`).toString("base64") },
      body: new URLSearchParams(params),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(j.error_description || j.error || "token " + res.status);
    return j;
  }

  // Accepts a bare code or the full redirected URL pasted by the user
  async function exchange(input) {
    let code = String(input || "").trim();
    const m = code.match(/[?&]code=([^&#\s]+)/);
    if (m) code = decodeURIComponent(m[1]);
    const err = String(input || "").match(/[?&]error=([^&#\s]+)/);
    if (err) throw new Error("Spotify said: " + decodeURIComponent(err[1]));
    if (!code) throw new Error("No code found in what you pasted");
    const j = await tokenRequest({ grant_type: "authorization_code", code, redirect_uri: redirectUri });
    tok = { access_token: j.access_token, refresh_token: j.refresh_token, expires_at: Date.now() + (j.expires_in - 60) * 1000 };
    write(tokFile, tok);
    return true;
  }

  async function accessToken() {
    if (!tok.refresh_token) throw new Error("Spotify not connected");
    if (tok.access_token && Date.now() < tok.expires_at) return tok.access_token;
    const j = await tokenRequest({ grant_type: "refresh_token", refresh_token: tok.refresh_token });
    tok.access_token = j.access_token;
    if (j.refresh_token) tok.refresh_token = j.refresh_token;
    tok.expires_at = Date.now() + (j.expires_in - 60) * 1000;
    write(tokFile, tok);
    return tok.access_token;
  }

  async function api(method, p, { query, body } = {}) {
    const url = new URL(API + p);
    if (query) for (const [k, v] of Object.entries(query)) if (v != null && v !== "") url.searchParams.set(k, v);
    const send = async () => fetch(url, {
      method, headers: Object.assign({ Authorization: "Bearer " + await accessToken() }, body ? { "Content-Type": "application/json" } : {}),
      body: body ? JSON.stringify(body) : undefined,
    });
    let res = await send();
    if (res.status === 401) { tok.expires_at = 0; res = await send(); }
    if (res.status === 429) { await new Promise(r => setTimeout(r, 1000 * (Number(res.headers.get("retry-after")) || 1))); res = await send(); }
    if (res.status === 204) return null;
    const txt = await res.text();
    let j = null; try { j = txt ? JSON.parse(txt) : null; } catch {}
    if (!res.ok) {
      const msg = (j && j.error && (j.error.message || j.error)) || res.statusText;
      const e = new Error(`${res.status} ${msg}`); e.status = res.status; e.reason = j && j.error && j.error.reason; throw e;
    }
    return j;
  }

  /* ---- Playback ---- */
  async function devices() {
    const j = await api("GET", "/me/player/devices");
    return (j && j.devices || []).map(d => ({ id: d.id, name: d.name, type: d.type, active: d.is_active, restricted: d.is_restricted }));
  }
  async function resolveDevice(deviceId, deviceName) {
    const list = await devices();
    if (deviceId && list.some(d => d.id === deviceId)) return deviceId;
    const byName = deviceName && list.find(d => d.name === deviceName);
    if (byName) return byName.id;
    const active = list.find(d => d.active);
    if (active) return active.id;
    throw new Error(deviceName ? `"${deviceName}" isn't available — open Spotify on it` : "No Spotify device found — open Spotify on a speaker, TV or phone");
  }
  // With no device picked, play wherever Spotify is already playing — even speakers
  // (like Sonos) that Spotify doesn't list for outside apps. Never moves the music.
  async function target(dev) {
    if (!dev.id && !dev.name) return null;
    try {
      const list = await devices();
      const hit = list.find(d => d.id === dev.id) || list.find(d => dev.name && d.name === dev.name);
      return hit ? hit.id : null;   // picked speaker asleep? play wherever Spotify already is
    } catch { return null; }
  }
  const noDevice = e => { if (e.status === 404) throw new Error("Nothing is playing on Spotify — start any song on the speaker you want, then spin again"); throw e; };
  async function play(dev, uri, positionMs = 0) {
    const id = await target(dev);
    await api("PUT", "/me/player/play", { query: { device_id: id }, body: { uris: [uri], position_ms: positionMs } }).catch(noDevice);
    return id;
  }
  async function pause(dev) { try { await api("PUT", "/me/player/pause", { query: { device_id: await target(dev) } }); } catch (e) { if (e.status !== 403) throw e; } }
  async function getVolume() { const j = await api("GET", "/me/player"); return j && j.device && typeof j.device.volume_percent === "number" ? j.device.volume_percent : null; }
  async function setVolume(dev, pct) { await api("PUT", "/me/player/volume", { query: { volume_percent: Math.round(pct), device_id: await target(dev) } }).catch(noDevice); }
  async function resume(dev) { await api("PUT", "/me/player/play", { query: { device_id: await target(dev) } }).catch(noDevice); }
  async function seek(dev, ms) { await api("PUT", "/me/player/seek", { query: { position_ms: ms, device_id: await target(dev) } }); }

  /* ---- Lookup ---- */
  const norm = s => String(s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/\(.*?\)|\[.*?\]/g, " ").replace(/\b(feat|ft|featuring)\b.*$/, " ").replace(/&/g, " and ").replace(/^\s*the\s+/, "").replace(/[^a-z0-9]/g, "");
  const mainArtist = a => String(a).split(/\s+(?:feat\.?|ft\.?|featuring|&|and|x|,)\s+/i)[0];

  async function findUri(song) {
    if (song.uri) return song.uri;
    const key = norm(song.artist) + "|" + norm(song.title);
    if (cache[key]) return cache[key];
    const artist = mainArtist(song.artist).replace(/"/g, "");
    const title = song.title.replace(/"/g, "");
    let items = [];
    for (const q of [`track:"${title}" artist:"${artist}"`, `${title} ${artist}`]) {
      const j = await api("GET", "/search", { query: { q, type: "track", limit: 10 } });
      items = (j && j.tracks && j.tracks.items) || [];
      if (items.length) break;
    }
    const want = norm(artist), wantT = norm(title);
    const score = t => {
      const a = (t.artists || []).map(x => norm(x.name));
      let s = 0;
      if (a.includes(want)) s += 4; else if (a.some(x => x.includes(want) || want.includes(x))) s += 2;
      const nt = norm(t.name);
      if (nt === wantT) s += 3; else if (nt.includes(wantT) || wantT.includes(nt)) s += 1;
      const alb = ((t.album && t.album.name) || "").toLowerCase();
      if (/live|karaoke|tribute|cover|remix|instrumental/.test(t.name.toLowerCase() + " " + alb)) s -= 3;
      return s;
    };
    const best = items.map(t => [score(t), t]).sort((x, y) => y[0] - x[0])[0];
    if (!best || best[0] < 3) throw new Error(`Couldn't find "${song.title}" by ${song.artist} on Spotify`);
    cache[key] = best[1].uri;
    write(cacheFile, cache);
    return best[1].uri;
  }

  /* ---- Playlists (only ones you own or collaborate on can be read) ---- */
  async function me() { return api("GET", "/me"); }
  async function myPlaylists() {
    const meId = (await me()).id, out = [];
    let url = "/me/playlists", offset = 0;
    for (let i = 0; i < 20; i++) {
      const j = await api("GET", url, { query: { limit: 50, offset } });
      for (const p of (j && j.items) || []) {
        if (!p) continue;
        const total = (p.items && p.items.total) ?? (p.tracks && p.tracks.total) ?? null;
        out.push({ id: p.id, name: p.name, total, readable: (p.owner && p.owner.id === meId) || !!p.collaborative });
      }
      if (!j || !j.next) break;
      offset += 50;
    }
    return out;
  }
  async function playlistTracks(id) {
    const out = [];
    let base = `/playlists/${id}/items`;
    for (let offset = 0, i = 0; i < 100; i++, offset += 50) {
      let j;
      try { j = await api("GET", base, { query: { limit: 50, offset } }); }
      catch (e) { if (e.status === 404 && base.endsWith("/items")) { base = `/playlists/${id}/tracks`; offset -= 50; continue; } throw e; }
      for (const it of (j && j.items) || []) {
        const t = it && (it.item || it.track);
        if (!t || t.type === "episode" || !t.uri || t.is_local) continue;
        const date = (t.album && t.album.release_date) || "";
        const year = Number(date.slice(0, 4)) || null;
        const artists = (t.artists || []).map(a => a.name);
        out.push({ title: t.name, artist: artists.join(" & "), year, uri: t.uri, solo: artists.length > 1 ? "g" : null });
      }
      if (!j || !j.next) break;
    }
    return out;
  }

  function disconnect() { tok = {}; write(tokFile, tok); }

  return { configured, connected, authUrl, exchange, devices, play, pause, resume, seek, getVolume, setVolume, findUri, myPlaylists, playlistTracks, disconnect, redirectUri };
};