// Онлайн-дуелі: двоє гравців одночасно відповідають на однакові питання з паку.
// Правильна відповідь — 500 балів і ще до 500 за швидкість. Хід гри веде сервер:
// він розсилає стан через SSE (/api/events) і сам закриває кожне питання за таймером,
// тож час відповіді рахується за годинником сервера, а не клієнта.

const crypto = require('crypto');
const { db, tx } = require('./db');
const economy = require('./economy');
const packs = require('./packs');

const QUESTIONS = 10;
const SCALE = Number(process.env.DUEL_TIME_SCALE) || 1; // тести прискорюють гру
const QUESTION_MS = 10000 * SCALE;
const GRACE_MS = 400; // запас на мережу: відповідь, що прийшла трохи після дедлайну, ще приймаємо
const REVEAL_MS = 2500 * SCALE;
const COUNTDOWN_MS = 3000 * SCALE;
const INVITE_TTL = 15 * 60000;
const MAX_WAITING = 5;
const STAKES = [10, 25, 50, 100];
const KINDS = ['rated', 'stake'];
const ELO_K = 32;
const XP = { win: 20, draw: 10, loss: 5 };

const shuffle = (arr) => {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};

/* ---------- SSE: один потік подій на вкладку ---------- */

const streams = new Map(); // uid → Set<res>

function send(uid, data) {
  const set = streams.get(uid);
  if (!set) return;
  const chunk = `data: ${JSON.stringify(data)}\n\n`;
  for (const res of set) res.write(chunk);
}

/* ---------- дані ---------- */

const getDuel = (id) => db.prepare('SELECT * FROM duels WHERE id = ?').get(id);
const findUser = (name) => db.prepare('SELECT id, username FROM users WHERE username = ?').get(name);
const player = (id) => {
  const u = db.prepare('SELECT id, username, duel_rating AS rating FROM users WHERE id = ?').get(id);
  return u ? { id: u.id, username: u.username, rating: u.rating } : null;
};
const expired = (d) => d.status === 'waiting' && Date.now() - d.created_at > INVITE_TTL;
const busy = (uid) => [...games.values()].some((g) => g.players.includes(uid));

function makeQuestions(pack) {
  const translations = [...new Set(pack.words.map((w) => w.translation).filter(Boolean))];
  const seen = new Set();
  const picked = [];
  for (const w of shuffle(pack.words)) {
    const key = String(w.translation || '').toLowerCase();
    if (!w.term || !key || seen.has(key)) continue;
    seen.add(key);
    picked.push(w);
    if (picked.length === QUESTIONS) break;
  }
  return picked.map((w) => {
    const wrong = shuffle(translations.filter((t) => t.toLowerCase() !== w.translation.toLowerCase())).slice(0, 3);
    const options = shuffle([w.translation, ...wrong]);
    return { term: w.term, transcription: w.transcription || '', options, answer: options.indexOf(w.translation) };
  });
}

// Що бачить гравець uid: сама дуель і, якщо вона йде, поточне питання (без правильної відповіді до розкриття)
function stateFor(d, uid) {
  const pack = packs.get(d.pack_id);
  const out = {
    id: d.id,
    status: expired(d) ? 'cancelled' : d.status,
    kind: d.kind,
    stake: d.stake,
    pack: pack ? { id: pack.id, title: pack.title, level: pack.level } : { id: d.pack_id, title: d.pack_id, level: '' },
    creator: player(d.creator_id),
    opponent: d.opponent_id ? player(d.opponent_id) : null,
    invited: d.invited_id ? player(d.invited_id) : null,
    public: Boolean(d.public),
    mine: d.creator_id === uid,
    canJoin: d.status === 'waiting' && !expired(d) && d.creator_id !== uid && (!d.invited_id || d.invited_id === uid),
    scores: { [d.creator_id]: d.creator_score, ...(d.opponent_id ? { [d.opponent_id]: d.opponent_score } : {}) },
    winnerId: d.winner_id,
    ratingChange: d.rating_change,
    total: QUESTIONS,
    createdAt: d.created_at,
    expiresAt: d.created_at + INVITE_TTL,
    finishedAt: d.finished_at,
  };
  const g = games.get(d.id);
  if (g) {
    const q = g.questions[g.q];
    const other = g.players.find((p) => p !== uid);
    out.scores = { ...g.scores };
    out.total = g.questions.length;
    out.game = {
      phase: g.phase,
      q: g.q,
      left: Math.max(0, g.deadline - Date.now()),
      question: q ? { term: q.term, transcription: q.transcription, options: q.options } : null,
      mine: g.answers[uid] || null,
      opponentAnswered: Boolean(other && g.answers[other]),
      reveal: g.phase === 'reveal' ? { answer: q.answer, picks: g.answers } : null,
    };
  }
  if (d.status === 'finished') {
    out.answers = db.prepare('SELECT user_id AS userId, q, choice, correct, points FROM duel_answers WHERE duel_id = ? ORDER BY q').all(d.id);
    out.questions = JSON.parse(d.questions);
  }
  return out;
}

function push(d, ...uids) {
  for (const uid of uids) if (uid) send(uid, { type: 'duel', duel: stateFor(d, uid) });
}

/* ---------- хід гри ---------- */

const games = new Map(); // id → гра в пам'яті

function startGame(d) {
  const g = {
    id: d.id,
    players: [d.creator_id, d.opponent_id],
    questions: JSON.parse(d.questions),
    scores: { [d.creator_id]: 0, [d.opponent_id]: 0 },
    q: -1,
    phase: 'countdown',
    answers: {},
    deadline: Date.now() + COUNTDOWN_MS,
    timer: null,
  };
  games.set(d.id, g);
  pushGame(g);
  g.timer = setTimeout(() => ask(g, 0), COUNTDOWN_MS);
}

const pushGame = (g) => push(getDuel(g.id), ...g.players);

function ask(g, i) {
  g.q = i;
  g.phase = 'question';
  g.answers = {};
  g.askedAt = Date.now();
  g.deadline = g.askedAt + QUESTION_MS;
  pushGame(g);
  g.timer = setTimeout(() => reveal(g), QUESTION_MS + GRACE_MS);
}

function answer(g, uid, q, choice) {
  const now = Date.now();
  if (g.phase !== 'question' || q !== g.q) throw Object.assign(new Error('Це питання вже закрите'), { status: 409 });
  if (g.answers[uid]) throw Object.assign(new Error('Ти вже відповів'), { status: 409 });
  if (now > g.deadline + GRACE_MS) throw Object.assign(new Error('Час вийшов'), { status: 409 });
  const question = g.questions[q];
  const ms = Math.min(QUESTION_MS, now - g.askedAt);
  const correct = choice === question.answer;
  const points = correct ? 500 + Math.round(500 * (1 - ms / QUESTION_MS)) : 0;
  db.prepare('INSERT INTO duel_answers (duel_id, user_id, q, choice, correct, ms, points) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(g.id, uid, q, choice, correct ? 1 : 0, ms, points);
  g.answers[uid] = { choice, correct, points, answer: question.answer };
  g.scores[uid] += points;
  if (g.players.every((p) => g.answers[p])) {
    clearTimeout(g.timer);
    reveal(g);
  } else {
    pushGame(g);
  }
  return g.answers[uid];
}

function reveal(g) {
  g.phase = 'reveal';
  g.deadline = Date.now() + REVEAL_MS;
  const [a, b] = g.players;
  db.prepare('UPDATE duels SET creator_score = ?, opponent_score = ? WHERE id = ?').run(g.scores[a], g.scores[b], g.id);
  pushGame(g);
  g.timer = setTimeout(() => (g.q + 1 < g.questions.length ? ask(g, g.q + 1) : finish(g)), REVEAL_MS);
}

function finish(g) {
  games.delete(g.id);
  const d = getDuel(g.id);
  const [a, b] = g.players; // a — той, хто кинув виклик
  const sa = g.scores[a];
  const sb = g.scores[b];
  const winner = sa === sb ? null : sa > sb ? a : b;
  const ua = db.prepare('SELECT * FROM users WHERE id = ?').get(a);
  const ub = db.prepare('SELECT * FROM users WHERE id = ?').get(b);
  let change = 0;
  tx(() => {
    if (d.kind === 'rated') {
      const expectedA = 1 / (1 + 10 ** ((ub.duel_rating - ua.duel_rating) / 400));
      change = Math.round(ELO_K * ((winner === a ? 1 : winner === b ? 0 : 0.5) - expectedA));
      db.prepare('UPDATE users SET duel_rating = duel_rating + ? WHERE id = ?').run(change, a);
      db.prepare('UPDATE users SET duel_rating = duel_rating - ? WHERE id = ?').run(change, b);
      const xp = (uid) => (winner === null ? XP.draw : winner === uid ? XP.win : XP.loss);
      db.prepare('UPDATE users SET xp = xp + ? WHERE id = ?').run(xp(a), a);
      db.prepare('UPDATE users SET xp = xp + ? WHERE id = ?').run(xp(b), b);
    } else if (winner) {
      const loser = winner === a ? ub : ua;
      const w = winner === a ? ua : ub;
      economy.grant(winner, d.stake * 2, 'duel-win', { day: economy.userDay(w), note: `Перемога в дуелі з ${loser.username}` });
    } else {
      economy.grant(a, d.stake, 'duel-refund', { day: economy.userDay(ua), note: `Нічия в дуелі з ${ub.username}` });
      economy.grant(b, d.stake, 'duel-refund', { day: economy.userDay(ub), note: `Нічия в дуелі з ${ua.username}` });
    }
    db.prepare(`UPDATE duels SET status = 'finished', creator_score = ?, opponent_score = ?, winner_id = ?, rating_change = ?, finished_at = ? WHERE id = ?`)
      .run(sa, sb, winner, change, Date.now(), g.id);
  });
  push(getDuel(g.id), a, b);
}

// Повертає ставки й скасовує дуель (перезапуск сервера посеред гри)
function abort(d, note) {
  tx(() => {
    if (d.kind === 'stake') {
      for (const uid of [d.creator_id, d.opponent_id]) {
        const u = db.prepare('SELECT * FROM users WHERE id = ?').get(uid);
        if (u) economy.grant(uid, d.stake, 'duel-refund', { day: economy.userDay(u), note });
      }
    }
    db.prepare(`UPDATE duels SET status = 'cancelled', finished_at = ? WHERE id = ?`).run(Date.now(), d.id);
  });
}

function accept(d, uid) {
  const fail = (message, status = 400) => Object.assign(new Error(message), { status });
  if (d.status !== 'waiting' || expired(d)) throw fail('Цей виклик уже неактуальний', 409);
  if (d.creator_id === uid) throw fail('Це твій власний виклик');
  if (d.invited_id && d.invited_id !== uid) throw fail('Цей виклик адресований іншому гравцю', 403);
  if (busy(uid) || busy(d.creator_id)) throw fail('Хтось із вас зараз уже в дуелі', 409);
  tx(() => {
    if (d.kind === 'stake') {
      for (const [id, who] of [[uid, 'тебе'], [d.creator_id, 'суперника']]) {
        const u = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
        if (economy.balance(id) < d.stake) throw fail(`У ${who} не вистачає зерняток на ставку ${d.stake} 🌾`);
        const rival = player(id === uid ? d.creator_id : uid);
        economy.spend(id, d.stake, 'duel-stake', { day: economy.userDay(u), note: `Ставка в дуелі з ${rival.username}` });
      }
    }
    db.prepare(`UPDATE duels SET opponent_id = ?, status = 'playing', public = 0, started_at = ? WHERE id = ?`).run(uid, Date.now(), d.id);
  });
  const started = getDuel(d.id);
  startGame(started);
  return started;
}

/* ---------- маршрути ---------- */

module.exports = function mountDuels(app, { auth, bad, clean, toInt }) {
  // Дуелі, що йшли під час перезапуску, продовжити не можна: повертаємо ставки
  for (const d of db.prepare(`SELECT * FROM duels WHERE status = 'playing'`).all()) abort(d, 'Дуель перервано (перезапуск сервера)');
  setInterval(() => {
    db.prepare(`UPDATE duels SET status = 'cancelled' WHERE status = 'waiting' AND created_at < ?`).run(Date.now() - INVITE_TTL);
  }, 60000).unref();

  const handle = (fn) => (req, res) => {
    try {
      fn(req, res);
    } catch (e) {
      if (e instanceof economy.NotEnoughGrains) return bad(res, e.message);
      if (!e.status) console.error('[duels]', e);
      bad(res, e.status ? e.message : 'Щось пішло не так', e.status || 500);
    }
  };

  app.get('/api/events', auth, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    res.write('retry: 3000\n\n');
    const uid = req.user.id;
    if (!streams.has(uid)) streams.set(uid, new Set());
    streams.get(uid).add(res);
    const ping = setInterval(() => res.write(': ping\n\n'), 25000);
    req.on('close', () => {
      clearInterval(ping);
      const set = streams.get(uid);
      set.delete(res);
      if (!set.size) streams.delete(uid);
    });
  });

  app.get('/api/duels', auth, (req, res) => {
    const uid = req.user.id;
    const since = Date.now() - INVITE_TTL;
    const list = (sql, ...args) => db.prepare(sql).all(...args).map((d) => stateFor(d, uid));
    const record = db.prepare(`SELECT
        COALESCE(SUM(winner_id = ?), 0) AS wins,
        COALESCE(SUM(winner_id IS NOT NULL AND winner_id != ?), 0) AS losses,
        COALESCE(SUM(winner_id IS NULL), 0) AS draws
      FROM duels WHERE status = 'finished' AND ? IN (creator_id, opponent_id)`).get(uid, uid, uid);
    res.json({
      rating: req.user.duel_rating,
      record,
      balance: req.user.grains,
      stakes: STAKES,
      packs: packs.all().map((p) => ({ id: p.id, type: p.type, title: p.title, level: p.level, count: p.count, label: p.label || '' })),
      incoming: list(`SELECT * FROM duels WHERE status = 'waiting' AND invited_id = ? AND created_at > ? ORDER BY created_at DESC`, uid, since),
      outgoing: list(`SELECT * FROM duels WHERE status = 'waiting' AND creator_id = ? AND created_at > ? ORDER BY created_at DESC`, uid, since),
      active: list(`SELECT * FROM duels WHERE status = 'playing' AND ? IN (creator_id, opponent_id)`, uid),
      history: list(`SELECT * FROM duels WHERE status = 'finished' AND ? IN (creator_id, opponent_id) ORDER BY finished_at DESC LIMIT 10`, uid),
      leaders: db.prepare(`SELECT u.id, u.username, u.duel_rating AS rating, COUNT(d.id) AS games
        FROM users u JOIN duels d ON d.status = 'finished' AND d.kind = 'rated' AND u.id IN (d.creator_id, d.opponent_id)
        GROUP BY u.id ORDER BY u.duel_rating DESC LIMIT 10`).all(),
    });
  });

  app.post('/api/duels', auth, handle((req, res) => {
    const uid = req.user.id;
    const kind = KINDS.includes(req.body.kind) ? req.body.kind : 'rated';
    const stake = kind === 'stake' ? toInt(req.body.stake) : 0;
    if (kind === 'stake' && !STAKES.includes(stake)) return bad(res, 'Вибери ставку');
    if (kind === 'stake' && req.user.grains < stake) return bad(res, `Не вистачає зерняток на ставку ${stake} 🌾`);
    if (busy(uid)) return bad(res, 'Спершу дограй поточну дуель', 409);

    if (req.body.random) {
      // Чекає хтось із такими ж умовами — одразу граємо його паком
      const match = db.prepare(`SELECT * FROM duels WHERE status = 'waiting' AND public = 1 AND kind = ? AND stake = ? AND creator_id != ? AND created_at > ?
        ORDER BY created_at LIMIT 1`).get(kind, stake, uid, Date.now() - INVITE_TTL);
      if (match && !busy(match.creator_id)) return res.json({ duel: stateFor(accept(match, uid), uid) });
    }

    const pack = packs.get(clean(req.body.packId, 80));
    if (!pack) return bad(res, 'Вибери пак слів');
    let invited = null;
    const name = clean(req.body.opponent, 40);
    if (name && !req.body.random) {
      invited = findUser(name);
      if (!invited) return bad(res, `Гравця «${name}» не знайдено`, 404);
      if (invited.id === uid) return bad(res, 'Сам із собою не позмагаєшся 🙂');
    }
    const waiting = db.prepare(`SELECT COUNT(*) AS n FROM duels WHERE creator_id = ? AND status = 'waiting' AND created_at > ?`).get(uid, Date.now() - INVITE_TTL).n;
    if (waiting >= MAX_WAITING) return bad(res, `Можна мати не більше ${MAX_WAITING} відкритих викликів`, 429);
    // У черзі випадкового пошуку чекаємо лише один раз
    if (req.body.random) db.prepare(`UPDATE duels SET status = 'cancelled' WHERE creator_id = ? AND status = 'waiting' AND public = 1`).run(uid);

    const id = crypto.randomBytes(9).toString('base64url');
    db.prepare(`INSERT INTO duels (id, creator_id, invited_id, public, pack_id, kind, stake, status, questions, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'waiting', ?, ?)`)
      .run(id, uid, invited ? invited.id : null, req.body.random ? 1 : 0, pack.id, kind, stake, JSON.stringify(makeQuestions(pack)), Date.now());
    const d = getDuel(id);
    if (invited) send(invited.id, { type: 'invite', duel: stateFor(d, invited.id) });
    res.json({ duel: stateFor(d, uid) });
  }));

  app.get('/api/duels/:id', auth, handle((req, res) => {
    const d = getDuel(String(req.params.id));
    const uid = req.user.id;
    if (!d) return bad(res, 'Дуель не знайдено', 404);
    const member = [d.creator_id, d.opponent_id, d.invited_id].includes(uid);
    // За посиланням можна відкрити чужий виклик, поки він чекає суперника
    if (!member && !(d.status === 'waiting' && !d.invited_id)) return bad(res, 'Дуель не знайдено', 404);
    res.json({ duel: stateFor(d, uid) });
  }));

  app.post('/api/duels/:id/accept', auth, handle((req, res) => {
    const d = getDuel(String(req.params.id));
    if (!d) return bad(res, 'Дуель не знайдено', 404);
    res.json({ duel: stateFor(accept(d, req.user.id), req.user.id) });
  }));

  app.post('/api/duels/:id/decline', auth, handle((req, res) => {
    const d = getDuel(String(req.params.id));
    if (!d || d.invited_id !== req.user.id || d.status !== 'waiting') return bad(res, 'Виклик не знайдено', 404);
    db.prepare(`UPDATE duels SET status = 'declined' WHERE id = ?`).run(d.id);
    push(getDuel(d.id), d.creator_id);
    res.json({ ok: true });
  }));

  app.post('/api/duels/:id/cancel', auth, handle((req, res) => {
    const d = getDuel(String(req.params.id));
    if (!d || d.creator_id !== req.user.id || d.status !== 'waiting') return bad(res, 'Виклик не знайдено', 404);
    db.prepare(`UPDATE duels SET status = 'cancelled' WHERE id = ?`).run(d.id);
    push(getDuel(d.id), d.invited_id);
    res.json({ ok: true });
  }));

  app.post('/api/duels/:id/answer', auth, handle((req, res) => {
    const g = games.get(String(req.params.id));
    if (!g || !g.players.includes(req.user.id)) return bad(res, 'Дуель не йде', 404);
    const choice = toInt(req.body.choice);
    if (!(choice >= 0 && choice <= 3)) return bad(res, 'Невірна відповідь');
    res.json(answer(g, req.user.id, toInt(req.body.q), choice));
  }));
};
