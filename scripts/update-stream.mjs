// Grabs a gameplay frame from Eyad's Kick streams for the center monitor.
// - After a stream: frames from the middle of the recording (never the start
//   or end screens). Kick's video list no longer carries the recording's link,
//   but the recording's page on kick.com still does.
// - While live: a few frames from the live stream itself, at most once an hour,
//   so the screen is current during long streams. Replaced by a recording
//   frame once the stream is over.
// Of the frames taken it keeps the most detailed one (busy gameplay compresses
// big, title cards small) and skips it if even that one is a title card.
// Streams in non-game categories ("Just Chatting" and the like) are skipped.
// Runs in GitHub Actions (ffmpeg installed by the workflow). Node 20+, no deps.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, statSync, mkdirSync, rmSync } from 'node:fs';

const CHANNEL = 'eyadzaki';
const NOT_GAMES = /just chatting|irl|talk|music|art|asmr/i;
const OUT_IMG = 'assets/screens/kick-stream.jpg';
const OUT_META = 'data/stream.json';
const MIN_BYTES = 15000;            // a 640x360 gameplay frame is ~30-60 KB; title cards are ~10 KB
const REFRESH_MS = 60 * 60 * 1000;  // while live: a new frame at most this often
const POINTS = [0.3, 0.42, 0.54, 0.66, 0.78]; // where in a recording to look
// Kick's API lets this plain agent through from GitHub's servers; a browser-like one gets a 403.
const UA = 'Mozilla/5.0 (compatible; eyadzaki-setup-site)';
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const HEADERS = { Accept: 'application/json', 'User-Agent': UA };
const SCALE = 'scale=640:360:force_original_aspect_ratio=increase,crop=640:360';
const keep = why => { console.log(`${why}; keeping the current frame.`); process.exit(0); };

let prev = {};
try { prev = JSON.parse(readFileSync(OUT_META, 'utf8')); } catch {}

const res = await fetch(`https://kick.com/api/v2/channels/${CHANNEL}`, { headers: HEADERS });
if (!res.ok) keep(`Kick answered ${res.status}`);
const channel = await res.json();
const live = channel.livestream;

mkdirSync('tmp-frames', { recursive: true });
const frames = [];
const grab = (args, file) => {
  try {
    execFileSync('ffmpeg', ['-loglevel', 'error', '-y', ...args, '-q:v', '4', file], { timeout: 120000 });
    frames.push({ file, size: statSync(file).size });
  } catch (e) { console.log(`ffmpeg: ${e.message.split('\n')[0]}`); }
};
let meta = null;

if (live && channel.playback_url) {
  /* ---------- live: frames from the stream itself ---------- */
  const game = live.categories?.[0]?.name || '';
  if (NOT_GAMES.test(game)) keep(`Live in "${game}", not a game`);
  if (prev.id === live.id && Date.now() - new Date(prev.updated) < REFRESH_MS) keep('Have a recent frame from this stream');
  const src = await rendition(channel.playback_url);
  if (!src) keep('No rendition up to 480p');
  // one frame every 6 s, four frames: about 25 s of the live stream
  try {
    execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-i', src, '-vf', `fps=1/6,${SCALE}`, '-frames:v', '4', '-q:v', '4', 'tmp-frames/l%d.jpg'], { timeout: 120000 });
  } catch (e) { console.log(`ffmpeg: ${e.message.split('\n')[0]}`); }
  for (const i of [1, 2, 3, 4]) { try { frames.push({ file: `tmp-frames/l${i}.jpg`, size: statSync(`tmp-frames/l${i}.jpg`).size }); } catch {} }
  meta = { id: live.id, game, title: live.session_title || '', date: live.start_time, from: 'live' };
} else {
  /* ---------- not live: the latest gameplay recording ---------- */
  const vr = await fetch(`https://kick.com/api/v2/channels/${CHANNEL}/videos`, { headers: HEADERS });
  if (!vr.ok) keep(`Kick answered ${vr.status} for the videos`);
  const vods = await vr.json();
  const vod = vods.find(v => !v.is_live && v.duration > 20 * 60 * 1000 && !NOT_GAMES.test(v.categories?.[0]?.name || ''));
  if (!vod) keep('No recent gameplay stream');
  if (prev.id === vod.id && prev.from !== 'live') keep('Already have a frame from this stream');
  const master = vod.source || await recordingLink(vod);
  if (!master) keep('Could not find the recording\'s video');
  const src = await rendition(master) || master;
  for (const [i, p] of POINTS.entries()) grab(['-ss', ((vod.duration / 1000) * p).toFixed(0), '-i', src, '-frames:v', '1', '-vf', SCALE], `tmp-frames/f${i}.jpg`);
  meta = { id: vod.id, game: vod.categories?.[0]?.name || '', title: vod.session_title || '', date: vod.start_time, from: 'recording' };
}

frames.sort((a, b) => b.size - a.size);
const best = frames[0];
if (!best) { rmSync('tmp-frames', { recursive: true, force: true }); keep('Could not read the video'); }
if (best.size < MIN_BYTES) { rmSync('tmp-frames', { recursive: true, force: true }); keep(`Best frame is only ${best.size} bytes (a title card, not gameplay)`); }
writeFileSync(OUT_IMG, readFileSync(best.file));
rmSync('tmp-frames', { recursive: true, force: true });
meta.updated = new Date().toISOString();
writeFileSync(OUT_META, JSON.stringify(meta, null, 2) + '\n');
console.log(`New stream frame (${meta.from}):`, meta.game, '-', meta.title, `(${best.size} bytes)`);

// The 480p or 360p rendition of an HLS master playlist (plenty for 640x360).
async function rendition(master) {
  try {
    const lines = (await (await fetch(master, { headers: { 'User-Agent': UA } })).text()).split(/\r?\n/);
    let src = null, h0 = 0;
    lines.forEach((l, i) => {
      const h = +(/RESOLUTION=\d+x(\d+)/.exec(l)?.[1] || 0);
      if (h && h <= 480 && h > h0) { h0 = h; src = new URL(lines[i + 1].trim(), master).href; }
    });
    return src;
  } catch { return null; }
}

// The recording's master playlist, read from its page on kick.com.
async function recordingLink(vod) {
  const uuid = vod.video?.uuid;
  if (!uuid) return null;
  for (const agent of [UA, BROWSER_UA]) {
    try {
      const r = await fetch(`https://kick.com/${CHANNEL}/videos/${uuid}`, { headers: { 'User-Agent': agent, Accept: 'text/html' } });
      if (!r.ok) { console.log(`recording page: ${r.status}`); continue; }
      const m = /https:(?:\\?\/){2}stream\.kick\.com[^"\\\s]+?master\.m3u8/.exec(await r.text());
      if (m) return m[0].replace(/\\\//g, '/');
    } catch (e) { console.log(`recording page: ${e.message}`); }
  }
  return null;
}
