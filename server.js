// Imposter Queue: zero-dependency party game server.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MAX_SONGS = 5, MIN_PLAYERS = 3, MAX_PLAYERS = 12;
const rooms = new Map();
const searchCache = new Map();
const page = fs.readFileSync(path.join(__dirname, 'index.html'));

class GameError extends Error {}
const fail = (msg) => { throw new GameError(msg); };
const id = () => crypto.randomBytes(8).toString('hex');
const active = room => room.players.filter(p => !p.gone);

function newCode() {
  const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  let code;
  do code = Array.from({ length: 4 }, () => letters[crypto.randomInt(letters.length)]).join('');
  while (rooms.has(code));
  return code;
}

function addPlayer(room, name) {
  name = String(name || '').trim().slice(0, 16);
  if (!name) fail('Enter your name');
  if (room.players.some(p => p.name.toLowerCase() === name.toLowerCase())) fail('That name is taken');
  if (room.players.length >= MAX_PLAYERS) fail('Room is full');
  const p = { id: id(), token: id(), name, score: 0, correct: 0, fooled: 0, faced: 0 };
  room.players.push(p);
  return p;
}

function auth(body) {
  const room = rooms.get(String(body.code || '').toUpperCase());
  if (!room) fail('Room not found');
  const me = active(room).find(p => p.token === body.token);
  if (!me) fail('Room not found');
  room.touched = Date.now();
  return { room, me, host: active(room)[0] === me };
}

// Only send what this player is allowed to know. Song owners stay on the server until reveal.
function view(room, me) {
  const song = room.songs[room.current];
  const out = {
    code: room.code, phase: room.phase, you: me.id, host: active(room)[0] === me,
    players: room.players.map(p => ({
      id: p.id, name: p.name, score: p.score, gone: !!p.gone,
      ready: room.songs.some(s => s.owner === p.id),
      voted: !!song && p.id in song.votes
    })),
    mySongs: room.songs.filter(s => s.owner === me.id).map(s => ({ sid: s.sid, ...s.track })),
    maxSongs: MAX_SONGS, minPlayers: MIN_PLAYERS
  };
  if (room.phase === 'round' || room.phase === 'reveal') {
    Object.assign(out, { sid: song.sid, round: room.current + 1, rounds: room.songs.length, song: song.track, myVote: song.votes[me.id] || null,
      myDouble: !!song.doubles[me.id] });
  }
  if (room.phase === 'reveal') Object.assign(out, { imposter: song.owner, votes: song.votes, doubles: song.doubles });
  if (room.phase === 'done') out.awards = awards(active(room));
  return out;
}

// Ties share an award; nobody gets one for a score of zero.
function awards(players) {
  const top = (value) => {
    const best = Math.max(...players.map(value));
    return { best, ids: best > 0 ? players.filter(p => value(p) === best).map(p => p.id) : [] };
  };
  const liar = top(p => p.faced ? p.fooled / p.faced : 0);
  const detective = top(p => p.correct);
  return [
    { title: '🎭 Best Liar', ids: liar.ids, detail: `fooled ${Math.round(liar.best * 100)}% of votes` },
    { title: '🔎 Best Detective', ids: detective.ids, detail: `${detective.best} correct ${detective.best === 1 ? 'guess' : 'guesses'}` }
  ].filter(a => a.ids.length);
}

// Points are only added when a song is revealed in the finale.
function score(room) {
  const song = room.songs[room.current];
  const imposter = room.players.find(x => x.id === song.owner);
  for (const p of room.players) {
    if (p === imposter || !song.votes[p.id]) continue;
    imposter.faced += 1;
    const doubled = !!song.doubles[p.id];
    if (song.votes[p.id] === imposter.id) { p.score += doubled ? 2 : 1; p.correct += 1; }
    else {
      imposter.score += 1; imposter.fooled += 1;
      if (doubled) p.score -= 1; // scores can go below zero
    }
  }
}

function startReveals(room) {
  if (!room.songs.length) { room.phase = 'done'; return; }
  room.phase = 'reveal';
  room.current = 0;
  score(room);
}

// The photo is stored encrypted. The password is the key and is not saved anywhere in this code.
// File layout: 16-byte salt, 12-byte IV, 16-byte auth tag, encrypted JPEG.
let tries = 0;
setInterval(() => { tries = 0; }, 60e3).unref();
function openSecret(password) {
  if (++tries > 20) fail('Too many tries, wait a minute');
  const data = fs.readFileSync(path.join(__dirname, 'secret.bin'));
  const key = crypto.scryptSync(String(password || '').trim().toLowerCase(), data.subarray(0, 16), 32);
  const d = crypto.createDecipheriv('aes-256-gcm', key, data.subarray(16, 28));
  d.setAuthTag(data.subarray(28, 44));
  try { return { image: Buffer.concat([d.update(data.subarray(44)), d.final()]).toString('base64') }; }
  catch { fail('Wrong password'); }
}

const actions = {
  secret(body) { return openSecret(body.password); },
  leave(body) {
    const { room, me } = auth(body);
    if (room.phase === 'lobby') {
      room.players = room.players.filter(p => p !== me);
      room.songs = room.songs.filter(s => s.owner !== me.id);
    } else {
      // Keep their name for past results, but stop waiting on them.
      me.gone = true;
      const unrevealed = i => room.phase === 'round' || i > room.current;
      const dropped = (song, i) => song.owner === me.id && unrevealed(i);
      if (room.phase === 'round') {
        const song = room.songs[room.current];
        delete song.votes[me.id];
        for (const [voter, target] of Object.entries(song.votes)) if (target === me.id) delete song.votes[voter];
        const before = room.songs.slice(0, room.current).filter(dropped).length;
        room.songs = room.songs.filter((x, i) => !dropped(x, i));
        room.current -= before;
        if (room.current >= room.songs.length) startReveals(room);
      } else if (room.phase === 'reveal') {
        room.songs = room.songs.filter((x, i) => !dropped(x, i));
      }
    }
    if (!active(room).length) rooms.delete(room.code);
    return {};
  },
  create(body) {
    if (rooms.size >= 200) fail('Server is busy, try later');
    const room = { code: newCode(), players: [], songs: [], phase: 'lobby', current: 0, touched: Date.now() };
    const p = addPlayer(room, body.name);
    rooms.set(room.code, room);
    return { code: room.code, token: p.token };
  },
  join(body) {
    const room = rooms.get(String(body.code || '').toUpperCase().trim());
    if (!room) fail('Room not found');
    if (room.phase !== 'lobby') fail('Game already started');
    const p = addPlayer(room, body.name);
    return { code: room.code, token: p.token };
  },
  state(body) {
    const { room, me } = auth(body);
    return view(room, me);
  },
  add(body) {
    const { room, me } = auth(body);
    if (room.phase !== 'lobby') fail('Game already started');
    if (room.songs.filter(s => s.owner === me.id).length >= MAX_SONGS) fail(`Limit is ${MAX_SONGS} songs`);
    // Use the server's copy of the track so clients cannot inject their own URLs.
    const track = [...searchCache.values()].flatMap(c => c.results).find(t => t.id === body.trackId);
    if (!track) fail('Search again, then add');
    room.songs.push({ sid: id(), owner: me.id, track, votes: {}, doubles: {} });
    return view(room, me);
  },
  remove(body) {
    const { room, me } = auth(body);
    if (room.phase !== 'lobby') fail('Game already started');
    room.songs = room.songs.filter(s => !(s.sid === body.sid && s.owner === me.id));
    return view(room, me);
  },
  start(body) {
    const { room, me, host } = auth(body);
    if (!host || room.phase !== 'lobby') fail('Only the host can start');
    if (room.players.length < MIN_PLAYERS) fail(`Need at least ${MIN_PLAYERS} players`);
    if (!room.players.every(p => room.songs.some(s => s.owner === p.id))) fail('Everyone needs a song');
    for (let i = room.songs.length - 1; i > 0; i--) {
      const j = crypto.randomInt(i + 1);
      [room.songs[i], room.songs[j]] = [room.songs[j], room.songs[i]];
    }
    Object.assign(room, { phase: 'round', current: 0 });
    return view(room, me);
  },
  vote(body) {
    const { room, me } = auth(body);
    if (room.phase !== 'round' || body.sid !== room.songs[room.current].sid) fail('Voting is closed');
    if (body.target === me.id || !active(room).some(p => p.id === body.target)) fail('Pick another player');
    // The imposter votes too (as a bluff) so nobody can tell who is not voting.
    room.songs[room.current].votes[me.id] = body.target;
    return view(room, me);
  },
  // Anyone, including the imposter (as a bluff), can switch it on or off until the reveal.
  double(body) {
    const { room, me } = auth(body);
    if (room.phase !== 'round' || body.sid !== room.songs[room.current].sid) fail('Voting is closed');
    if (body.on) room.songs[room.current].doubles[me.id] = true;
    else delete room.songs[room.current].doubles[me.id];
    return view(room, me);
  },
  // Host moves on: through every song for voting, then through every reveal.
  next(body) {
    const { room, me, host } = auth(body);
    if (!host || (room.phase !== 'round' && room.phase !== 'reveal')) fail('Only the host can continue');
    // A double tap must not skip a song.
    if (body.sid !== room.songs[room.current].sid) return view(room, me);
    const last = room.current + 1 >= room.songs.length;
    if (room.phase === 'round') {
      if (last) startReveals(room);
      else room.current++;
    } else if (last) room.phase = 'done';
    else { room.current++; score(room); }
    return view(room, me);
  },
  again(body) {
    const { room, me, host } = auth(body);
    if (!host || room.phase !== 'done') fail('Only the host can restart');
    room.players = active(room);
    for (const p of room.players) Object.assign(p, { correct: 0, fooled: 0, faced: 0 });
    Object.assign(room, { phase: 'lobby', songs: [], current: 0 });
    return view(room, me);
  }
};

// Song search uses Apple's free iTunes Search API (30-second previews, no key).
async function search(term) {
  term = term.trim().toLowerCase().slice(0, 60);
  if (!term) return [];
  const hit = searchCache.get(term);
  if (hit) return hit.results;
  const url = 'https://itunes.apple.com/search?media=music&entity=song&limit=8&term=' + encodeURIComponent(term);
  const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) fail('Music search is busy, wait a minute');
  const data = await res.json();
  const results = data.results.filter(r => r.previewUrl).map(r => ({
    id: r.trackId, title: r.trackName, artist: r.artistName, art: r.artworkUrl100, preview: r.previewUrl
  }));
  if (searchCache.size >= 1000) searchCache.delete(searchCache.keys().next().value);
  searchCache.set(term, { results });
  return results;
}

setInterval(() => {
  for (const [code, room] of rooms) if (Date.now() - room.touched > 6 * 3600e3) rooms.delete(code);
}, 600e3).unref();

function send(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(page);
    }
    if (req.method === 'GET' && url.pathname === '/api/search') {
      return send(res, 200, { results: await search(url.searchParams.get('q') || '') });
    }
    const name = url.pathname.replace('/api/', '');
    if (req.method === 'POST' && url.pathname.startsWith('/api/') && Object.hasOwn(actions, name)) {
      let raw = '';
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 4000) fail('Request too large');
      }
      return send(res, 200, actions[name](JSON.parse(raw || '{}') || {}));
    }
    send(res, 404, { error: 'Not found' });
  } catch (e) {
    if (!(e instanceof GameError)) console.error(e);
    send(res, 400, { error: e instanceof GameError ? e.message : 'Something went wrong, try again' });
  }
}).listen(process.env.PORT || 3000, () => console.log('Imposter Queue running on port ' + (process.env.PORT || 3000)));
