'use strict';

/* =========================================================
   Онлайн-дуелі. Стан гри надсилає сервер через SSE (/api/events),
   тут ми лише показуємо його. Використовує хелпери з app.js.
   ========================================================= */

const duelBus = new EventTarget();
let duelSource = null;

function startEvents() {
  if (duelSource || !state.user) return;
  duelSource = new EventSource('/api/events');
  duelSource.onopen = () => duelBus.dispatchEvent(new CustomEvent('resync'));
  duelSource.onmessage = (e) => {
    let msg;
    try { msg = JSON.parse(e.data); } catch { return; }
    const d = msg.duel;
    const here = location.hash.startsWith(`#/duel?id=${d.id}`);
    if (msg.type === 'invite') {
      toast(`⚔️ ${d.creator.username} викликає тебе на дуель · ${d.pack.title}${d.kind === 'stake' ? ` · ставка ${d.stake} 🌾` : ''}`, '',
        { label: 'Відкрити', onClick: () => go(`#/duel?id=${d.id}`) });
    } else if (msg.type === 'duel' && d.status === 'playing' && !here) {
      // Суперник прийняв виклик — ведемо на гру, але тренування не перериваємо без згоди
      if (location.hash.startsWith('#/play')) toast('⚔️ Суперник прийняв виклик!', '', { label: 'До дуелі', onClick: () => go(`#/duel?id=${d.id}`) });
      else go(`#/duel?id=${d.id}`);
    } else if (msg.type === 'duel' && d.status === 'declined' && d.mine && !here) {
      toast(`${d.invited.username} відхилив виклик`);
    }
    duelBus.dispatchEvent(new CustomEvent('msg', { detail: msg }));
  };
}

function stopEvents() {
  if (duelSource) duelSource.close();
  duelSource = null;
}

// Підписка, що сама знімається, коли користувач пішов зі сторінки
function onDuelBus(alive, type, fn) {
  const handler = (e) => {
    if (!alive()) return duelBus.removeEventListener(type, handler);
    fn(e.detail);
  };
  duelBus.addEventListener(type, handler);
}

const duelLink = (id) => `${location.origin}/#/duel?id=${id}`;
const kindLabel = (d) => (d.kind === 'stake' ? `🌾 ставка ${d.stake}` : '🏆 рейтингова');
const rivalOf = (d) => (d.creator.id === state.user.id ? d.opponent || d.invited : d.creator);

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('Посилання скопійовано 📋', 'good');
  } catch {
    prompt('Скопіюй посилання:', text);
  }
}

/* =========================================================
   Лобі
   ========================================================= */

async function viewDuels(main, params, alive) {
  let data = await api('/duels');
  if (!alive()) return;
  const saved = store.get('duel', {});
  const cfg = {
    packId: data.packs.some((p) => p.id === saved.packId) ? saved.packId : '',
    kind: saved.kind === 'stake' ? 'stake' : 'rated',
    stake: data.stakes.includes(saved.stake) ? saved.stake : data.stakes[0],
  };
  const root = h('div', { class: 'duels' });
  main.append(
    h('div', { class: 'page-head' },
      h('div', null, h('h1', null, '⚔️ Дуелі'), h('p', { class: 'muted' }, '10 слів, 10 секунд на кожне. Правильно — 500 балів і ще до 500 за швидкість.')),
      h('div', { class: 'duel-me' }, h('b', null, `🏆 ${data.rating}`),
        h('span', { class: 'muted small' }, [plural(data.record.wins, 'перемога', 'перемоги', 'перемог'),
          plural(data.record.losses, 'поразка', 'поразки', 'поразок'), plural(data.record.draws, 'нічия', 'нічиї', 'нічиїх')].join(' · ')))),
    root);

  const reload = debounce(async () => {
    if (!alive()) return;
    try { data = await api('/duels'); } catch { return; }
    if (alive()) draw();
  }, 250);
  onDuelBus(alive, 'msg', reload);
  onDuelBus(alive, 'resync', reload);

  function draw() {
    const save = () => store.set('duel', cfg);
    const chip = (active, label, onclick, disabled) => h('button', { class: `chip${active ? ' active' : ''}`, disabled, onclick }, label);
    const set = (patch) => () => { Object.assign(cfg, patch); save(); draw(); };

    const groups = Object.entries(PACK_TYPES).map(([type, [icon, label]]) => {
      const list = data.packs.filter((p) => p.type === type);
      return list.length ? h('optgroup', { label: `${icon} ${label}` },
        list.map((p) => h('option', { value: p.id }, `${p.title} · ${p.level}`))) : null;
    });
    const packSel = h('select', { class: 'input', onchange: () => { cfg.packId = packSel.value; save(); } },
      h('option', { value: '' }, '🎲 Випадковий пак'), groups);
    packSel.value = cfg.packId;
    const nameInput = h('input', { class: 'input', placeholder: 'Ім’я гравця в Pippo', maxlength: 40, autocomplete: 'off' });

    const create = async (body, btn) => {
      const packId = cfg.packId || pick(data.packs).id;
      if (btn) btn.disabled = true;
      try {
        const { duel } = await api('/duels', { method: 'POST', body: { packId, kind: cfg.kind, stake: cfg.stake, ...body } });
        if (body.opponent) toast(`Виклик надіслано ${duel.invited.username} ⚔️`, 'good');
        go(`#/duel?id=${duel.id}`);
      } catch (e) {
        toast(e.message, 'error');
        if (btn) btn.disabled = false;
      }
    };

    const respond = async (d, action) => {
      try {
        await api(`/duels/${d.id}/${action}`, { method: 'POST', body: {} });
        if (action === 'accept') go(`#/duel?id=${d.id}`); else reload();
      } catch (e) { toast(e.message, 'error'); reload(); }
    };

    const duelRow = (d, actions) => {
      const rival = rivalOf(d);
      return h('div', { class: 'duel-row' },
        h('div', { class: 'grow' },
          h('b', null, rival ? `${rival.username} · ${rival.rating}` : d.public ? '🎲 Пошук суперника' : '🔗 За посиланням'),
          h('span', { class: 'muted small' }, `${d.pack.title} · ${kindLabel(d)}`)),
        actions);
    };

    const historyRow = (d) => {
      const rival = rivalOf(d);
      const mine = d.scores[state.user.id];
      const theirs = d.scores[rival.id];
      const result = d.winnerId === null ? ['draw', 'Нічия'] : d.winnerId === state.user.id ? ['win', 'Перемога'] : ['loss', 'Поразка'];
      const sign = d.creator.id === state.user.id ? 1 : -1;
      const prize = d.kind === 'rated'
        ? `${d.ratingChange * sign >= 0 ? '+' : ''}${d.ratingChange * sign} 🏆`
        : result[0] === 'win' ? `+${d.stake} 🌾` : result[0] === 'loss' ? `−${d.stake} 🌾` : '±0 🌾';
      return h('a', { class: 'duel-row', href: `#/duel?id=${d.id}` },
        h('span', { class: `duel-result ${result[0]}` }, result[1]),
        h('div', { class: 'grow' }, h('b', null, `vs ${rival.username}`), h('span', { class: 'muted small' }, d.pack.title)),
        h('b', null, `${mine} : ${theirs}`),
        h('span', { class: 'muted small duel-prize' }, prize));
    };

    root.replaceChildren(...[
      data.active.length ? h('div', { class: 'card duel-alert' },
        h('b', null, '⚔️ Дуель триває'),
        data.active.map((d) => duelRow(d, h('a', { class: 'btn btn-primary btn-sm', href: `#/duel?id=${d.id}` }, 'Повернутися')))) : null,

      data.incoming.length ? h('div', { class: 'card' },
        h('h3', null, '📨 Тебе викликають'),
        data.incoming.map((d) => duelRow(d, [
          h('button', { class: 'btn btn-ghost btn-sm', onclick: () => respond(d, 'decline') }, 'Відхилити'),
          h('button', { class: 'btn btn-primary btn-sm', onclick: () => respond(d, 'accept') }, 'Прийняти')]))) : null,

      h('div', { class: 'card duel-new' },
        h('h3', null, 'Нова дуель'),
        h('section', null, h('span', { class: 'q-label' }, 'Слова'), packSel),
        h('section', null, h('span', { class: 'q-label' }, 'На що граємо'),
          h('div', { class: 'chips' },
            chip(cfg.kind === 'rated', '🏆 Рейтингова', set({ kind: 'rated' })),
            chip(cfg.kind === 'stake', '🌾 На ставку', set({ kind: 'stake' }))),
          cfg.kind === 'stake'
            ? [h('div', { class: 'chips' }, data.stakes.map((s) => chip(cfg.stake === s, `${s} 🌾`, set({ stake: s }), s > data.balance))),
              h('p', { class: 'muted small' }, `Обидва ставлять по ${cfg.stake} 🌾, переможець забирає все. Нічия — ставки повертаються. На рахунку: ${data.balance} 🌾`)]
            : h('p', { class: 'muted small' }, 'Перемога додає рейтинг і 20 XP, нічия — 10 XP, поразка — 5 XP.')),
        h('section', null, h('span', { class: 'q-label' }, 'Суперник'),
          h('form', { class: 'duel-invite', onsubmit: (e) => {
            e.preventDefault();
            if (!nameInput.value.trim()) return nameInput.focus();
            create({ opponent: nameInput.value.trim() }, e.submitter);
          } }, nameInput, h('button', { class: 'btn btn-primary', type: 'submit' }, '⚔️ Викликати')),
          h('div', { class: 'row-center' },
            h('button', { class: 'btn', onclick: (e) => create({}, e.currentTarget) }, '🔗 Створити посилання'),
            h('button', { class: 'btn btn-violet', onclick: (e) => create({ random: true }, e.currentTarget) }, '🎲 Випадковий суперник')),
          h('p', { class: 'muted small' }, 'Випадковий суперник має обрати ті самі умови. Граєте паком того, хто чекав першим.'))),

      data.outgoing.length ? h('div', { class: 'card' },
        h('h3', null, '⏳ Твої виклики'),
        data.outgoing.map((d) => duelRow(d, [
          h('button', { class: 'btn btn-ghost btn-sm', title: 'Скопіювати посилання', onclick: () => copyText(duelLink(d.id)) }, '📋'),
          h('button', { class: 'btn btn-ghost btn-sm', onclick: async () => {
            try { await api(`/duels/${d.id}/cancel`, { method: 'POST', body: {} }); } catch (e) { toast(e.message, 'error'); }
            reload();
          } }, 'Скасувати'),
          h('a', { class: 'btn btn-sm', href: `#/duel?id=${d.id}` }, 'Відкрити')]))) : null,

      data.history.length ? h('div', { class: 'card' }, h('h3', null, '📜 Останні дуелі'), data.history.map(historyRow)) : null,

      data.leaders.length ? h('div', { class: 'card' },
        h('h3', null, '🏅 Найкращі за рейтингом'),
        h('ol', { class: 'leaders' }, data.leaders.map((u) => h('li', { class: u.id === state.user.id ? 'me' : '' },
          h('b', null, u.username), h('span', { class: 'muted small' }, ` · ${plural(u.games, 'дуель', 'дуелі', 'дуелей')}`), h('b', { class: 'rating' }, u.rating))))) : null,
    ].filter(Boolean));
  }
  draw();
}

/* =========================================================
   Дуель: очікування, гра, підсумок
   ========================================================= */

async function viewDuel(main, params, alive) {
  const id = params.get('id');
  let duel = (await api(`/duels/${encodeURIComponent(id)}`)).duel;
  if (!alive()) return;
  main.classList.add('play');
  let deadline = 0; // performance.now(), коли закінчиться поточна фаза
  let shownKey = '';
  let tick = null;

  const stage = h('div', { class: 'duel-stage' });
  main.append(stage);

  const update = (next) => {
    if (!alive()) return;
    duel = next;
    if (duel.game) deadline = performance.now() + duel.game.left;
    draw();
  };
  onDuelBus(alive, 'msg', (msg) => { if (msg.type === 'duel' && msg.duel.id === duel.id) update(msg.duel); });
  onDuelBus(alive, 'resync', async () => {
    try { update((await api(`/duels/${encodeURIComponent(id)}`)).duel); } catch { /* наступна спроба при перепідключенні */ }
  });
  if (duel.game) deadline = performance.now() + duel.game.left;

  // Таймер оновлює лише смужку й цифри, а не всю сторінку
  tick = setInterval(() => {
    if (!alive()) return clearInterval(tick);
    const left = Math.max(0, deadline - performance.now());
    const bar = stage.querySelector('.duel-timer i');
    const count = stage.querySelector('[data-countdown]');
    if (bar && duel.game) bar.style.width = `${(left / (duel.game.phase === 'question' ? 10000 : 2500)) * 100}%`;
    if (count) count.textContent = Math.max(1, Math.ceil(left / 1000));
  }, 100);

  function draw() {
    const g = duel.game;
    // Не перемальовуємо те саме: інакше зникає фокус і анімації
    const key = JSON.stringify([duel.status, g && g.phase, g && g.q, g && g.mine, g && g.opponentAnswered, duel.scores]);
    if (key === shownKey) return;
    shownKey = key;
    if (duel.status === 'waiting') return drawWaiting();
    if (duel.status === 'playing' && g) return drawGame(g);
    if (duel.status === 'finished') return drawResult();
    drawClosed();
  }

  const back = () => h('a', { class: 'icon-btn', href: '#/duels', title: 'До дуелей', 'aria-label': 'До дуелей' }, '✕');
  const conditions = () => h('p', { class: 'muted' }, `${duel.pack.title}${duel.pack.level ? ` · ${duel.pack.level}` : ''} · ${kindLabel(duel)}`);

  function drawWaiting() {
    if (duel.canJoin) {
      const c = duel.creator;
      stage.replaceChildren(h('div', { class: 'results' },
        svg(pippoSvg('wow')),
        h('h1', null, `${c.username} викликає тебе на дуель`),
        h('p', { class: 'muted' }, `Рейтинг ${c.rating}`), conditions(),
        duel.kind === 'stake' ? h('p', { class: 'muted small' }, `Обидва ставите по ${duel.stake} 🌾. Переможець забирає ${duel.stake * 2} 🌾.`) : null,
        h('div', { class: 'row-center' },
          duel.invited ? h('button', { class: 'btn btn-ghost btn-lg', onclick: async () => {
            try { await api(`/duels/${duel.id}/decline`, { method: 'POST', body: {} }); go('#/duels'); } catch (e) { toast(e.message, 'error'); }
          } }, 'Відхилити') : null,
          h('button', { class: 'btn btn-primary btn-lg', onclick: async (e) => {
            e.currentTarget.disabled = true;
            try { update((await api(`/duels/${duel.id}/accept`, { method: 'POST', body: {} })).duel); } catch (err) { toast(err.message, 'error'); e.target.disabled = false; }
          } }, '⚔️ Прийняти'))));
      return;
    }
    const minutes = Math.max(1, Math.round((duel.expiresAt - Date.now()) / 60000));
    stage.replaceChildren(h('div', { class: 'play-head' }, back()), h('div', { class: 'results' },
      svg(pippoSvg('think')),
      h('h1', null, duel.invited ? `Чекаємо на ${duel.invited.username}…` : duel.public ? 'Шукаємо суперника…' : 'Чекаємо на суперника…'),
      conditions(),
      duel.public ? h('p', { class: 'muted small' }, 'Щойно хтось обере ті самі умови, гра почнеться. Можна піти з цієї сторінки — Pippo покличе.') : null,
      h('div', { class: 'duel-link' },
        h('input', { class: 'input', readonly: true, value: duelLink(duel.id), onfocus: (e) => e.target.select() }),
        h('button', { class: 'btn btn-primary', onclick: () => copyText(duelLink(duel.id)) }, '📋 Копіювати')),
      h('p', { class: 'muted small' }, `Надішли посилання другу. Виклик діє ще ~${plural(minutes, 'хвилину', 'хвилини', 'хвилин')}.`),
      h('button', { class: 'btn btn-ghost', onclick: async () => {
        try { await api(`/duels/${duel.id}/cancel`, { method: 'POST', body: {} }); } catch (e) { toast(e.message, 'error'); }
        go('#/duels');
      } }, 'Скасувати виклик')));
  }

  function drawClosed() {
    const text = duel.status === 'declined' ? `${duel.invited ? duel.invited.username : 'Суперник'} відхилив виклик` : 'Виклик більше не діє';
    stage.replaceChildren(h('div', { class: 'results' }, svg(pippoSvg('sad')), h('h1', null, text), conditions(),
      h('a', { class: 'btn btn-primary btn-lg', href: '#/duels' }, '⚔️ До дуелей')));
  }

  function scoreboard() {
    const me = state.user.id;
    const rival = rivalOf(duel);
    const g = duel.game;
    return h('div', { class: 'duel-board' },
      h('div', { class: 'duel-player me' }, h('span', null, 'Ти'), h('b', null, duel.scores[me] || 0)),
      h('div', { class: 'duel-q' }, g && g.q >= 0 ? `${g.q + 1} / ${duel.total}` : 'VS'),
      h('div', { class: `duel-player${g && g.opponentAnswered && g.phase === 'question' ? ' answered' : ''}` },
        h('span', null, rival.username, g && g.opponentAnswered && g.phase === 'question' ? ' ⚡' : ''), h('b', null, duel.scores[rival.id] || 0)));
  }

  function drawGame(g) {
    if (g.phase === 'countdown') {
      stage.replaceChildren(scoreboard(), h('div', { class: 'results' },
        h('p', { class: 'muted' }, 'Приготуйся!'), h('div', { class: 'big duel-countdown', 'data-countdown': '' }, '3'), conditions()));
      return;
    }
    const q = g.question;
    const reveal = g.reveal;
    const mine = g.mine;
    const rival = rivalOf(duel);
    const answerIndex = reveal ? reveal.answer : mine ? mine.answer : null;
    const buttons = q.options.map((opt, i) => {
      const picks = reveal ? Object.entries(reveal.picks).filter(([, p]) => p.choice === i) : [];
      return h('button', {
        class: `option${answerIndex === i ? ' right' : ''}${mine && mine.choice === i && !mine.correct ? ' wrong' : ''}`,
        disabled: Boolean(mine || reveal),
        onclick: () => choose(i),
      }, h('kbd', null, i + 1), h('span', { class: 'grow' }, opt),
      picks.map(([uid, p]) => h('span', { class: `pick-badge${Number(uid) === state.user.id ? ' me' : ''}` },
        Number(uid) === state.user.id ? 'ти' : rival.username, p.points ? ` +${p.points}` : '')));
    });
    const status = reveal
      ? h('p', { class: 'muted duel-status' }, reveal.picks[rival.id] ? '' : `${rival.username} не встиг відповісти`)
      : mine ? h('p', { class: 'muted duel-status' }, mine.correct ? `+${mine.points} балів! ` : 'Мимо… ', g.opponentAnswered ? '' : `Чекаємо на ${rival.username}…`)
        : h('p', { class: 'muted duel-status' }, g.opponentAnswered ? `⚡ ${rival.username} уже відповів!` : '');
    stage.replaceChildren(scoreboard(),
      h('div', { class: 'duel-timer' }, h('i', { class: reveal ? 'reveal' : '' })),
      h('div', { class: 'q' },
        h('div', { class: 'q-prompt' }, h('span', { class: 'q-label' }, 'Переклади слово'),
          h('div', { class: 'word' }, q.term, speakBtn(q.term, 'en')),
          q.transcription ? h('span', { class: 'muted' }, q.transcription) : null),
        h('div', { class: 'options' }, buttons), status));

    async function choose(i) {
      if (duel.game.mine || duel.game.phase !== 'question') return;
      buttons.forEach((b) => { b.disabled = true; });
      try {
        const res = await api(`/duels/${duel.id}/answer`, { method: 'POST', body: { q: g.q, choice: i } });
        if (duel.game && duel.game.q === g.q && !duel.game.mine) {
          duel.game.mine = res;
          duel.scores = { ...duel.scores, [state.user.id]: (duel.scores[state.user.id] || 0) + res.points };
          draw();
        }
      } catch (e) {
        toast(e.message, 'error');
      }
    }

    if (state.keyHandler) document.removeEventListener('keydown', state.keyHandler);
    state.keyHandler = (e) => { if (/^[1-4]$/.test(e.key) && !mine && !reveal) choose(Number(e.key) - 1); };
    document.addEventListener('keydown', state.keyHandler);
  }

  function drawResult() {
    clearInterval(tick);
    if (state.keyHandler) { document.removeEventListener('keydown', state.keyHandler); state.keyHandler = null; }
    const me = state.user.id;
    const rival = rivalOf(duel);
    const won = duel.winnerId === me;
    const draw = duel.winnerId === null;
    const sign = duel.creator.id === me ? 1 : -1;
    const rating = duel.ratingChange * sign;
    const prize = duel.kind === 'rated'
      ? `${rating >= 0 ? '+' : ''}${rating} рейтингу · +${draw ? 10 : won ? 20 : 5} XP`
      : draw ? 'Ставки повернуто' : won ? `+${duel.stake} 🌾 (виграш ${duel.stake * 2} 🌾)` : `−${duel.stake} 🌾`;
    if (won) confetti();
    api('/me').then(({ user }) => { if (user) setUser(user); }).catch(() => {});

    const byQ = (uid, q) => duel.answers.find((a) => a.userId === uid && a.q === q);
    const cell = (a, question) => (a
      ? h('td', { class: a.correct ? 'ok' : 'bad' }, a.correct ? `✓ +${a.points}` : `✗ ${question.options[a.choice]}`)
      : h('td', { class: 'muted' }, '—'));

    stage.replaceChildren(h('div', { class: 'results' },
      svg(pippoSvg(won ? 'wow' : draw ? 'happy' : 'sad')),
      h('h1', null, won ? 'Перемога! 🏆' : draw ? 'Нічия 🤝' : `Переміг ${rival.username}`),
      h('div', { class: 'big' }, `${duel.scores[me]} : ${duel.scores[rival.id]}`),
      h('p', null, h('b', null, prize)),
      conditions(),
      h('div', { class: 'card', style: { width: '100%', overflowX: 'auto' } },
        h('table', { class: 'table duel-table' },
          h('thead', null, h('tr', null, h('th', null, 'Слово'), h('th', null, 'Переклад'), h('th', null, 'Ти'), h('th', null, rival.username))),
          h('tbody', null, duel.questions.map((question, q) => h('tr', null,
            h('td', null, h('b', null, question.term)), h('td', null, question.options[question.answer]),
            cell(byQ(me, q), question), cell(byQ(rival.id, q), question)))))),
      h('div', { class: 'row-center' },
        h('button', { class: 'btn btn-primary btn-lg', onclick: async (e) => {
          e.currentTarget.disabled = true;
          try {
            const { duel: next } = await api('/duels', { method: 'POST', body: { packId: duel.pack.id, kind: duel.kind, stake: duel.stake, opponent: rival.username } });
            toast(`Реванш! Виклик надіслано ${rival.username} ⚔️`, 'good');
            go(`#/duel?id=${next.id}`);
          } catch (err) { toast(err.message, 'error'); e.target.disabled = false; }
        } }, '🔁 Реванш'),
        h('a', { class: 'btn btn-lg', href: '#/duels' }, '⚔️ До дуелей'))));
  }

  draw();
}
