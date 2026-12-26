// Grabs a gameplay frame from Eyad's Kick stream for the center monitor.
// Kick no longer lists a video file for past streams, so the frame is taken
// while he is live: a few frames from the live stream, a few seconds apart,
// keeping the most detailed one. The start/ending/cam-only scenes compress
// small and busy gameplay compresses big, so a small best frame is skipped.
// Streams in non-game categories ("Just Chatting" and the like) are skipped.
// A new frame is taken once per stream at first, then at most once an hour.
// Runs in GitHub Actions (ffmpeg installed by the workflow). Node 20+, no deps.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, statSync, mkdirSync, rmSync } from 'node:fs';

const CHANNEL = 'eyadzaki';
const NOT_GAMES = /just chatting|irl|talk|music|art|asmr/i;
const OUT_IMG = 'assets/screens/kick-stream.jpg';
const OUT_META = 'data/stream.json';
const MIN_BYTES = 15000;            // a 640x360 gameplay frame is ~30-60 KB; title cards are ~10 KB
const REFRESH_MS = 60 * 60 * 1000;  // same stream: a new frame at most this often
const HEADERS = { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0 (compatible; eyadzaki-setup-site)' };
const keep = why => { console.log(`${why}; keeping the current frame.`); process.exit(0); };

const res = await fetch(`https://kick.com/api/v2/channels/${CHANNEL}`, { headers: HEADERS });
if (!res.ok) keep(`Kick answered ${res.status}`);
const channel = await res.json();
const live = channel.livestream;
if (!live || !channel.playback_url) keep('Not live right now');
const game = live.categories?.[0]?.name || '';
if (NOT_GAMES.test(game)) keep(`Live in "${game}", not a game`);

let prev = {};
try { prev = JSON.parse(readFileSync(OUT_META, 'utf8')); } catch {}
if (prev.id === live.id && Date.now() - new Date(prev.updated) < REFRESH_MS) keep('Have a recent frame from this stream');

// the 480p or 360p rendition is plenty for a 640x360 frame
const master = await (await fetch(channel.playback_url)).text();
const lines = master.split(/\r?\n/);
let src = null, best = 0;
lines.forEach((l, i) => {
  const h = +(/RESOLUTION=\d+x(\d+)/.exec(l)?.[1] || 0);
  if (h && h <= 480 && h > best) { best = h; src = new URL(lines[i + 1].trim(), channel.playback_url).href; }
});
if (!src) keep('No rendition up to 480p');

mkdirSync('tmp-frames', { recursive: true });
try {
  // one frame every 6 s, four frames: about 25 s of the live stream
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-i', src, '-vf',
    'fps=1/6,scale=640:360:force_original_aspect_ratio=increase,crop=640:360', '-frames:v', '4', '-q:v', '4', 'tmp-frames/f%d.jpg'],
    { timeout: 120000 });
} catch (e) { console.log(`ffmpeg: ${e.message.split('\n')[0]}`); }
const frames = [1, 2, 3, 4].map(i => `tmp-frames/f${i}.jpg`).flatMap(file => {
  try { return [{ file, size: statSync(file).size }]; } catch { return []; }
});
frames.sort((a, b) => b.size - a.size);
if (!frames.length) { rmSync('tmp-frames', { recursive: true, force: true }); keep('Could not read the live stream'); }
if (frames[0].size < MIN_BYTES) { rmSync('tmp-frames', { recursive: true, force: true }); keep(`Best frame is only ${frames[0].size} bytes (a title card, not gameplay)`); }
writeFileSync(OUT_IMG, readFileSync(frames[0].file));
rmSync('tmp-frames', { recursive: true, force: true });

const meta = {
  id: live.id,
  game,
  title: live.session_title || '',
  date: live.start_time,
  updated: new Date().toISOString(),
};
writeFileSync(OUT_META, JSON.stringify(meta, null, 2) + '\n');
console.log('New stream frame:', meta.game, '-', meta.title, `(${frames[0].size} bytes)`);
