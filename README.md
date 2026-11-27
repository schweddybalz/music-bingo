# Music Bingo

Hitster-style music bingo: phones join by QR code, a TV/iPad runs the game,
Spotify plays a random hit each round and the game scores itself.

- Host screen: http://NAS-IP:8086/tv   (iPad, or a TV browser — open it on both if you like)
- Players:     scan the QR code on the host screen

## 1. Spotify app (one time, ~5 minutes; needs Spotify Premium)
1. Go to https://developer.spotify.com/dashboard and log in → Create app
2. Name: Music Bingo. Redirect URI: http://127.0.0.1:8086/spotify/callback
   Tick "Web API". Save.
3. Settings → copy the Client ID and Client secret into docker-compose.yml

## 2. Run on the Synology (Container Manager)
1. Copy this folder to the NAS, e.g. /volume1/docker/music-bingo
2. Edit docker-compose.yml (PUBLIC_URL, Spotify, HA)
3. Container Manager → Project → Create → pick the folder → Build & start
   (after changing docker-compose.yml later: Project → Action → Build)

## 3. Connect Spotify (one time)
1. Open http://NAS-IP:8086/tv → Settings → Music → "Spotify plays a random song"
2. Connect Spotify → approve. The next page won't load (it points at 127.0.0.1) —
   copy that page's full address from the address bar and paste it into the box → Connect.
3. Open Spotify on the speaker/TV you'll use, tap "Find speakers", pick it.

## Song pool
- Built-in list of ~520 well-known hits (1960s–2020s, no country) with original
  release years — turn genres and decades on/off in Settings.
- Add your own Spotify playlists (only ones you created — Spotify blocks apps from
  reading Spotify-made playlists; copy the songs into your own playlist instead).
  Playlist years come from the album, so remasters can be wrong. If you fix one with
  "Change answer", the corrected year is remembered.
- Songs aren't repeated until the whole pool has been played ("Reset played songs").

Data (game, Spotify login, imported playlists, played list) is kept in ./data.
