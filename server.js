'use strict';
// クイズリーグ: 1ファイル完結・依存パッケージなしのリアルタイムクイズアプリ
// サーバー(下)と画面(HTML/CSS/クライアントJS)をすべてこのファイルに含みます。
//
// ステージの種類
//   choice  : 4択クイズ
//   text    : 入力式クイズ
//   bomber  : ファイブボンバー(個人戦。答えが複数あるお題に、全員が同時に答える。時間切れで爆発)
//   trocco  : トロッコアドベンチャー(個人戦。自分のトロッコに乗って、分かれ道で正しい側を選ぶ)
//   kanji   : ファイブツアーズ(5人チーム戦。順番に答え、間違えた人は交代して退場)
//   balloon : パーセントバルーン(みんなで気球に乗って％を予想。中央値のずれだけ風船が割れる)
const http = require('http');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const MAX_ROOMS = 300;
const MAX_PLAYERS = 150;
const ROOM_TTL = 6 * 3600 * 1000;
const GRACE_MS = 1500; // 通信遅延の許容

const rooms = new Map();

const token = () => crypto.randomBytes(16).toString('hex');
const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const clean = (s, n) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n);
const pick = (a) => a[Math.floor(Math.random() * a.length)];

// ひらがな/カタカナ、全角/半角、大文字/小文字、空白の違いを無視して比較する
function norm(s) {
  return String(s ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));
}
const splitAlts = (s) => String(s ?? '').split(/[\/／]/).map((x) => clean(x, 60)).filter(Boolean).slice(0, 12);

// ---- 問題セットの検証・整形(正解はサーバー側にだけ持つ) ----
function sanitizeQuiz(raw) {
  if (!raw || !Array.isArray(raw.questions) || !raw.questions.length) throw err('問題が1つもありません');
  const items = raw.questions.slice(0, 50).map((q, i) => {
    const n = `Q${i + 1}: `;
    const mult = [1, 2, 3].includes(+q.mult) ? +q.mult : 1;

    if (q.type === 'bomber') {
      const text = clean(q.text, 120);
      if (!text) throw err(n + 'お題が空です');
      const answers = [];
      String(q.answers ?? '').split('\n').slice(0, 40).forEach((line) => {
        const alts = splitAlts(line);
        if (alts.length) answers.push({ show: alts[0], acc: alts.map(norm) });
      });
      if (answers.length < 3) throw err(n + '答えを3つ以上入力してください（1行に1つ）');
      const need = Math.min(answers.length, Math.max(3, Math.min(10, +q.need || 5)));
      const limitSec = [20, 30, 45, 60, 90].includes(+q.limit) ? +q.limit : 30;
      return { type: 'bomber', text, limitSec, mult, need, answers };
    }

    if (q.type === 'trocco') {
      const steps = (Array.isArray(q.steps) ? q.steps : []).slice(0, 5).map((s, k) => {
        const text = clean(s.text, 120);
        const l = clean(s.left, 40);
        const r = clean(s.right, 40);
        if (!text || !l || !r) throw err(`${n}${k + 1}問目の問題文と2つの選択肢を入力してください`);
        return { text, choices: [l, r], correct: +s.correct === 1 ? 1 : 0 };
      });
      if (!steps.length) throw err(n + '二択問題を1つ以上入力してください');
      const limitSec = [5, 8, 10, 15, 20].includes(+q.limit) ? +q.limit : 10;
      return { type: 'trocco', text: clean(q.text, 40) || 'トロッコアドベンチャー', limitSec, mult, steps };
    }

    if (q.type === 'kanji') {
      const steps = (Array.isArray(q.steps) ? q.steps : []).slice(0, 5).map((s, k) => {
        const text = clean(s.text, 120);
        const list = splitAlts(String(s.answers ?? '').replace(/\n/g, '/'));
        if (!text || !list.length) throw err(`${n}${k + 1}問目の問題文と正解を入力してください`);
        return { text, acc: list.map(norm), show: list[0] };
      });
      if (!steps.length) throw err(n + '問題を1つ以上入力してください');
      const limitSec = [10, 15, 20, 30].includes(+q.limit) ? +q.limit : 15;
      return { type: 'kanji', text: clean(q.text, 40) || 'ファイブツアーズ', limitSec, mult, steps };
    }

    if (q.type === 'balloon') {
      const steps = (Array.isArray(q.steps) ? q.steps : []).slice(0, 5).map((s, k) => {
        const text = clean(s.text, 120);
        const value = Math.round(Number(s.value));
        if (!text || s.value === '' || s.value === null || !Number.isFinite(value) || value < 0 || value > 100) {
          throw err(`${n}${k + 1}問目の問題文と正解（0〜100）を入力してください`);
        }
        return { text, value };
      });
      if (!steps.length) throw err(n + '問題を1つ以上入力してください');
      const limitSec = [15, 20, 30, 45].includes(+q.limit) ? +q.limit : 20;
      return { type: 'balloon', text: clean(q.text, 40) || 'パーセントバルーン', limitSec, mult, steps };
    }

    const text = clean(q.text, 200);
    if (!text) throw err(n + '問題文が空です');
    const limitSec = [10, 15, 20, 30, 60].includes(+q.limit) ? +q.limit : 20;
    if (q.type === 'text') {
      const list = splitAlts(String(q.answers ?? '').replace(/\n/g, '/'));
      if (!list.length) throw err(n + '正解が空です');
      return { type: 'text', text, limitSec, mult, acc: list.map(norm), show: list[0] };
    }
    const src = Array.isArray(q.choices) ? q.choices.slice(0, 4) : [];
    const idx = [];
    src.forEach((c, k) => { if (clean(c, 60)) idx.push(k); });
    if (idx.length < 2) throw err(n + '選択肢は2つ以上必要です');
    const correct = idx.indexOf(+q.correct);
    if (correct < 0) throw err(n + '正解の選択肢が空です');
    const choices = idx.map((k) => clean(src[k], 60));
    return { type: 'choice', text, limitSec, mult, choices, correct, show: choices[correct] };
  });
  return { title: clean(raw.title, 40) || 'クイズ', items };
}

// ---- 見本(「サンプルを追加」と、ひとりで試すデモプレイで使う) ----
const Q_FUJI = { type: 'choice', text: '日本でいちばん高い山はどれ？', choices: ['富士山', '北岳', '穂高岳', '御嶽山'], correct: 0, limit: 15 };
const Q_SANMA = { type: 'choice', text: '「秋刀魚」の読み方は？', choices: ['さんま', 'いわし', 'さば', 'あじ'], correct: 0, limit: 15 };
const Q_KAGAWA = { type: 'choice', text: '面積がいちばん小さい都道府県は？', choices: ['香川県', '大阪府', '東京都', '沖縄県'], correct: 0, limit: 20 };
const Q_365 = { type: 'text', text: 'うるう年ではない年は、1年が何日？（数字で）', answers: '365/365日', limit: 20, mult: 2 };
const B_RAINBOW = {
  type: 'bomber', text: '虹の色を答えよ（7色のうち5つ）', need: 5, limit: 30,
  answers: '赤/あか/赤色/レッド\n橙/だいだい/オレンジ/橙色\n黄/きいろ/黄色/イエロー\n緑/みどり/緑色/グリーン\n青/あお/青色/ブルー\n藍/あい/藍色/インディゴ\n紫/むらさき/紫色/パープル',
};
const B_ETO = {
  type: 'bomber', text: '十二支の動物を答えよ（12のうち6つ）', need: 6, limit: 30,
  answers: 'ねずみ/ネズミ/鼠/子\nうし/ウシ/牛/丑\nとら/トラ/虎/寅\nうさぎ/ウサギ/兎/卯\nたつ/タツ/竜/龍/辰/りゅう\nへび/ヘビ/蛇/巳\nうま/ウマ/馬/午\nひつじ/ヒツジ/羊/未\nさる/サル/猿/申\nとり/トリ/鶏/にわとり/酉\nいぬ/イヌ/犬/戌\nいのしし/イノシシ/猪/亥',
};
const K_TOURS = {
  type: 'kanji', text: 'ファイブツアーズ', limit: 15,
  steps: [
    { text: '「憂鬱」の読みは？', answers: 'ゆううつ' },
    { text: '「躊躇」の読みは？', answers: 'ちゅうちょ' },
    { text: '「漸く」の読みは？', answers: 'ようやく' },
    { text: '「蔑ろ」の読みは？', answers: 'ないがしろ' },
    { text: '漢字で書け：「かんぺき」', answers: '完璧' },
  ],
};
const P_BALLOON = {
  type: 'balloon', text: 'パーセントバルーン', limit: 20,
  steps: [
    { text: '日本人のうち、血液型がA型の人の割合は？', value: 38 },
    { text: '日本の国土のうち、森林が占める割合は？', value: 67 },
    { text: '地球の表面のうち、海が占める割合は？', value: 71 },
    { text: '空気に含まれる酸素の割合は？', value: 21 },
    { text: '日本の人口のうち、東京都に住んでいる人の割合は？', value: 11 },
  ],
};
const T_TROCCO = {
  type: 'trocco', text: 'トロッコアドベンチャー', limit: 10,
  steps: [
    { text: '日本でいちばん長い川は？', left: '信濃川', right: '利根川', correct: 0 },
    { text: '1円玉の重さは？', left: '2g', right: '1g', correct: 1 },
    { text: '高いのはどっち？', left: '東京タワー', right: '東京スカイツリー', correct: 1 },
    { text: 'サッカーで、試合中にピッチにいる1チームの人数は？', left: '11人', right: '12人', correct: 0 },
    { text: '日本の国鳥は？', left: 'キジ', right: 'ツル', correct: 0 },
  ],
};
const SAMPLE = { title: 'サンプル：フルコース', questions: [Q_FUJI, Q_SANMA, B_RAINBOW, K_TOURS, Q_KAGAWA, P_BALLOON, Q_365, T_TROCCO] };
const DEMOS = {
  quiz: { title: 'デモ：クイズ', questions: [Q_FUJI, Q_SANMA, Q_KAGAWA, Q_365] },
  bomber: { title: 'デモ：ファイブボンバー', questions: [B_RAINBOW, B_ETO] },
  trocco: { title: 'デモ：トロッコアドベンチャー', questions: [T_TROCCO] },
  kanji: { title: 'デモ：ファイブツアーズ', questions: [K_TOURS] },
  balloon: { title: 'デモ：パーセントバルーン', questions: [P_BALLOON] },
  full: SAMPLE,
};

// ---- 部屋 ----
const BOT_NAMES = ['CPUハナ', 'CPUソラ', 'CPUケン', 'CPUミオ', 'CPUリク', 'CPUユイ'];

function newCode() {
  for (let t = 0; t < 50; t++) {
    const c = String(Math.floor(1000 + Math.random() * 9000));
    if (!rooms.has(c)) return c;
  }
  throw err('ルームを作成できませんでした。しばらくしてからもう一度お試しください', 503);
}
function makeRoom(quiz) {
  if (rooms.size >= MAX_ROOMS) throw err('ただいま混み合っています。しばらくしてからお試しください', 503);
  const room = {
    code: newCode(), hostToken: token(), quiz, phase: 'lobby', qIndex: -1, step: 0, startedAt: 0,
    players: new Map(), cur: new Map(), clients: new Set(), reveal: null, bomber: null, run: null,
    timer: null, botTimers: [], autoTimer: null, auto: false, autoStarted: false, lastActive: Date.now(),
  };
  rooms.set(room.code, room);
  return room;
}
function addPlayer(room, name, extra) {
  const pl = {
    id: 'p' + crypto.randomBytes(5).toString('hex'), token: token(), name, total: 0, streak: 0,
    last: null, conns: 0, joinedAt: Date.now(), ...extra,
  };
  room.players.set(pl.id, pl);
  return pl;
}
function addBot(room) {
  const used = new Set([...room.players.values()].map((p) => p.name));
  const name = BOT_NAMES.find((n) => !used.has(n));
  if (!name) return null;
  return addPlayer(room, name, { bot: true, conns: 1, skill: 0.45 + Math.random() * 0.35 });
}
const connectedPlayers = (room) => [...room.players.values()].filter((p) => p.conns > 0);
const curItem = (room) => room.quiz.items[room.qIndex];

// ---- 状態をクライアント向けの形にする(正解は公開フェーズまで含めない) ----
function viewQuestion(room, it, client) {
  const base = { type: it.type, text: it.text, limitSec: it.limitSec, mult: it.mult };
  if (it.type === 'choice') base.choices = it.choices;
  if (it.type === 'bomber') {
    base.need = it.need;
    base.progress = [...room.players.values()]
      .map((p) => { const st = room.bomber.per.get(p.id); return { name: p.name, n: st ? st.found.length : 0, done: !!(st && st.done) }; })
      .sort((a, b) => b.n - a.n);
  }
  if (it.type === 'trocco') {
    const s = it.steps[room.step];
    base.title = it.text;
    base.text = s.text;
    base.choices = s.choices;
    base.step = room.step;
    base.steps = it.steps.length;
    base.aliveN = trAlive(room).length;
    base.riders = room.run.riders;
    // 多数派は表示しない(個人戦なので、ほかの人の選択はヒントになる)。ホストにだけ見せる
    if (client.role === 'host') {
      let l = 0;
      let r = 0;
      for (const a of room.cur.values()) { if (a.v === 0) l++; else r++; }
      base.votes = { l, r };
    }
  }
  if (it.type === 'kanji') {
    const run = room.run;
    base.title = it.text;
    base.text = it.steps[room.step].text;
    base.step = room.step;
    base.steps = it.steps.length;
    base.solved = run.solved;
    base.team = run.team.map((pid) => ({ pid, name: room.players.get(pid).name, out: run.out.has(pid) }));
    base.misses = run.stepMisses.slice();
    const turn = room.players.get(run.turnPid);
    base.turn = turn ? { pid: turn.id, name: turn.name } : null;
  }
  if (it.type === 'balloon') {
    const s = it.steps[room.step];
    base.title = it.text;
    base.text = s.text;
    base.step = room.step;
    base.steps = it.steps.length;
    base.balloons = room.run.balloons;
  }
  return base;
}

function view(room, client) {
  const players = [...room.players.values()];
  const it = room.qIndex >= 0 ? curItem(room) : null;
  const v = {
    role: client.role,
    auto: room.auto,
    code: room.code,
    title: room.quiz.title,
    phase: room.phase,
    qIndex: room.qIndex,
    step: room.step,
    total: room.quiz.items.length,
    players: players.map((p) => ({ id: p.id, name: p.name, bot: !!p.bot })),
    connected: connectedPlayers(room).length,
    answered: room.cur.size,
    board: players
      .map((p) => ({ id: p.id, name: p.name, total: p.total, streak: p.streak, last: p.last }))
      .sort((a, b) => b.total - a.total),
    question: null,
    remainingMs: 0,
    reveal: null,
    me: null,
  };
  if (it && (room.phase === 'question' || room.phase === 'reveal')) v.question = viewQuestion(room, it, client);
  if (room.phase === 'question') v.remainingMs = Math.max(0, it.limitSec * 1000 - (Date.now() - room.startedAt));
  if (room.phase === 'reveal' || room.phase === 'final') v.reveal = room.reveal;
  if (client.role === 'player') {
    const p = room.players.get(client.pid);
    if (p) {
      const a = room.cur.get(p.id);
      v.me = { id: p.id, name: p.name, answered: !!a, v: a ? a.v : null, tr: p.tr ? { alive: p.tr.alive, hist: p.tr.hist } : null, bomb: null };
      if (it && it.type === 'bomber' && room.bomber) {
        const st = room.bomber.per.get(p.id) || { found: [], wrongs: [], done: false };
        v.me.bomb = { found: st.found.map((k) => ({ idx: k, show: it.answers[k].show })), wrongs: st.wrongs.slice(-6), done: st.done };
      }
    }
  }
  return v;
}

function broadcast(room, filter) {
  for (const c of room.clients) {
    if (filter && !filter(c)) continue;
    try {
      c.res.write(`event: state\ndata: ${JSON.stringify(view(room, c))}\n\n`);
    } catch (e) { /* 切断済み */ }
  }
}

// ---- ゲーム進行 ----
function clearTimers(room) {
  clearTimeout(room.timer);
  clearTimeout(room.autoTimer);
  room.botTimers.forEach(clearTimeout);
  room.botTimers = [];
}

function beginTimer(room, it) {
  room.phase = 'question';
  room.startedAt = Date.now();
  room.reveal = null;
  room.timer = setTimeout(() => reveal(room), it.limitSec * 1000 + GRACE_MS + 100);
  scheduleBots(room);
  broadcast(room);
}

function startItem(room, i) {
  clearTimers(room);
  room.qIndex = i;
  room.step = 0;
  room.cur = new Map();
  const it = curItem(room);
  if (it.type === 'bomber') room.bomber = { per: new Map() };
  if (it.type === 'trocco') {
    room.run = { results: [], riders: room.players.size };
    for (const p of room.players.values()) p.tr = { alive: true, hist: [] };
  }
  if (it.type === 'kanji') {
    // 出番の少ない人から5人を選ぶ(同じ人ばかりにならないように)
    const online = [...room.players.values()].filter((p) => p.conns > 0);
    const pool = (online.length ? online : [...room.players.values()])
      .map((p) => [p, (p.kTurns || 0) + Math.random()]).sort((x, y) => x[1] - y[1]).map((x) => x[0]).slice(0, 5);
    pool.forEach((p) => { p.kTurns = (p.kTurns || 0) + 1; });
    const team = shuffle(pool.map((p) => p.id));
    room.run = { team, out: new Set(), turnPid: team[0], solved: 0, stepMisses: [] };
  }
  if (it.type === 'balloon') room.run = { alive: true, results: [], balloons: 100 };
  beginTimer(room, it);
}

function startStep(room) {
  clearTimers(room);
  room.step += 1;
  room.cur = new Map();
  const it = curItem(room);
  if (it.type === 'kanji') { room.run.stepMisses = []; room.run.turnPid = nextAlive(room, room.run.turnPid); }
  beginTimer(room, it);
}

function advance(room) {
  if (room.phase !== 'reveal') return;
  const it = curItem(room);
  if (it.type === 'kanji') {
    if (room.reveal.retry) return startRetry(room);
    if (room.reveal.ok && room.step + 1 < it.steps.length) return startStep(room);
  }
  if (it.type === 'trocco' && room.reveal.more) return startStep(room);
  if (it.type === 'balloon' && room.run.alive && room.step + 1 < it.steps.length) return startStep(room);
  if (room.qIndex + 1 < room.quiz.items.length) return startItem(room, room.qIndex + 1);
  clearTimers(room);
  room.phase = 'final';
  broadcast(room);
}

function afterReveal(room, autoDelayMs) {
  room.phase = 'reveal';
  broadcast(room);
  if (room.auto) room.autoTimer = setTimeout(() => advance(room), autoDelayMs);
}

function isCorrect(it, v) {
  if (it.type === 'choice') return Number.isInteger(v) && v === it.correct;
  return it.acc.includes(norm(v));
}

function reveal(room) {
  if (room.phase !== 'question') return;
  clearTimeout(room.timer);
  room.botTimers.forEach(clearTimeout);
  room.botTimers = [];
  const it = curItem(room);
  if (it.type === 'bomber') return revealBomber(room, it);
  if (it.type === 'trocco') return revealTrocco(room, it);
  if (it.type === 'kanji') return revealKanji(room, it);
  if (it.type === 'balloon') return revealBalloon(room, it);
  return revealQuiz(room, it);
}

function revealQuiz(room, it) {
  const i = room.qIndex;
  const ans = room.cur;
  const limit = it.limitSec * 1000;
  const dist = it.type === 'choice' ? it.choices.map(() => 0) : null;
  let nCorrect = 0;
  for (const p of room.players.values()) {
    const a = ans.get(p.id);
    let ok = false;
    let pts = 0;
    if (a) {
      if (dist && Number.isInteger(a.v) && dist[a.v] !== undefined) dist[a.v]++;
      ok = isCorrect(it, a.v);
    }
    if (ok) {
      p.streak += 1;
      nCorrect++;
      const base = Math.round(500 + 500 * (1 - Math.min(a.ms, limit) / limit));
      const bonus = Math.min(p.streak - 1, 3) * 50;
      pts = Math.round((base + bonus) * it.mult);
    } else {
      p.streak = 0;
    }
    p.total += pts;
    p.last = { q: i, ok, pts, answered: !!a };
  }
  room.reveal = { kind: 'quiz', q: i, show: it.show, correct: it.type === 'choice' ? it.correct : null, dist, nCorrect, nAns: ans.size };
  afterReveal(room, 5500);
}

// ---- ファイブボンバー(個人戦) ----
// 全員が同時に、自分の爆弾(同じ制限時間)に向かって答えを出す。答えは人ごとに数える。
function bomberState(room, pid) {
  let st = room.bomber.per.get(pid);
  if (!st) { st = { found: [], wrongs: [], done: false }; room.bomber.per.set(pid, st); }
  return st;
}

function bomberTry(room, pl, text) {
  const it = curItem(room);
  const st = bomberState(room, pl.id);
  if (st.done) return 'done';
  const n = norm(text);
  const free = it.answers.findIndex((a, k) => a.acc.includes(n) && !st.found.includes(k));
  if (free < 0) {
    if (it.answers.some((a, k) => a.acc.includes(n) && st.found.includes(k))) return 'dup';
    st.wrongs.push(clean(text, 30));
    if (st.wrongs.length > 12) st.wrongs.shift();
    broadcast(room, (c) => c.role === 'player' && c.pid === pl.id);
    return 'ng';
  }
  st.found.push(free);
  if (st.found.length >= it.need) st.done = true;
  broadcast(room, (c) => c.role === 'host' || c.pid === pl.id);
  if (st.done) maybeEarlyReveal(room);
  return 'ok';
}

function revealBomber(room, it) {
  const counts = it.answers.map(() => 0);
  let clearedN = 0;
  for (const p of room.players.values()) {
    const st = room.bomber.per.get(p.id);
    const found = st ? st.found.length : 0;
    const ok = found >= it.need;
    if (ok) clearedN++;
    if (st) st.found.forEach((k) => { counts[k]++; });
    const pts = (found * 100 + (ok ? 200 : 0)) * it.mult;
    p.total += pts;
    p.last = { q: room.qIndex, ok, pts, answered: found > 0 };
  }
  room.reveal = {
    kind: 'bomber', q: room.qIndex, need: it.need, clearedN, players: room.players.size,
    answers: it.answers.map((a, k) => ({ show: a.show, n: counts[k] })),
  };
  afterReveal(room, 9000);
}

// ---- トロッコアドベンチャー(個人戦) ----
// 全員が自分のトロッコに乗り、分かれ道で左右を選ぶ。間違えた人はその場で脱線し、残りは観戦。
const trAlive = (room) => [...room.players.values()].filter((p) => p.tr && p.tr.alive);

function revealTrocco(room, it) {
  const s = it.steps[room.step];
  const last = room.step === it.steps.length - 1;
  const riders = trAlive(room);
  const ids = new Set(riders.map((p) => p.id));
  let l = 0;
  let r = 0;
  let survived = 0;
  for (const p of riders) {
    const a = room.cur.get(p.id);
    const good = !!a && a.v === s.correct;
    if (a) { if (a.v === 0) l++; else r++; }
    p.tr.hist.push(good);
    if (good) survived++; else p.tr.alive = false;
    const pts = (good ? 100 * it.mult : 0) + (good && last ? 300 * it.mult : 0);
    p.total += pts;
    p.last = { q: room.qIndex, ok: good, pts, answered: !!a };
  }
  for (const p of room.players.values()) if (!ids.has(p.id)) p.last = { q: room.qIndex, ok: false, pts: 0, answered: false };
  room.run.results.push({ riders: riders.length, survived });
  room.reveal = {
    kind: 'trocco', q: room.qIndex, step: room.step, steps: it.steps.length, correct: s.correct, show: s.choices[s.correct],
    l, r, riders: riders.length, survived, derailed: riders.length - survived,
    cleared: last && survived > 0, more: survived > 0 && !last,
    results: room.run.results.map((x) => ({ n: x.survived })),
  };
  afterReveal(room, 6000);
}

// ---- ファイブツアーズ(漢字・5人チーム) ----
// 5人のチームが順番に1問ずつ答える。間違えた人は交代(その人は退場)で、次の人が同じ問題に挑戦する。
function nextAlive(room, afterPid) {
  const run = room.run;
  const n = run.team.length;
  const start = run.team.indexOf(afterPid);
  for (let k = 1; k <= n; k++) {
    const pid = run.team[(start + k + n) % n];
    if (!run.out.has(pid)) return pid;
  }
  return null;
}

function revealKanji(room, it) {
  const s = it.steps[room.step];
  const last = room.step === it.steps.length - 1;
  const run = room.run;
  const turn = room.players.get(run.turnPid);
  const a = room.cur.get(run.turnPid);
  const ok = !!a && s.acc.includes(norm(a.v));
  if (ok) run.solved += 1;
  else {
    run.out.add(run.turnPid);
    run.stepMisses.push({ name: turn ? turn.name : '-', text: a ? a.v : null });
  }
  const remaining = run.team.filter((pid) => !run.out.has(pid));
  const cleared = ok && last;
  const retry = !ok && remaining.length > 0;
  for (const p of room.players.values()) {
    const mine = !!turn && p.id === turn.id;
    const pts = (mine && ok ? 100 * it.mult : 0) + (cleared && remaining.includes(p.id) ? 200 * it.mult : 0);
    p.total += pts;
    p.last = { q: room.qIndex, ok: mine && ok, pts, answered: mine && !!a };
  }
  room.reveal = {
    kind: 'kanji', q: room.qIndex, step: room.step, steps: it.steps.length, ok, cleared, retry,
    more: ok ? !last : retry, show: ok || !retry ? s.show : null, given: a ? a.v : null,
    turnName: turn ? turn.name : '-', nextName: retry ? room.players.get(nextAlive(room, run.turnPid)).name : null,
    solved: run.solved, left: remaining.length,
    team: run.team.map((pid) => ({ pid, name: room.players.get(pid).name, out: run.out.has(pid) })),
  };
  afterReveal(room, retry ? 3800 : 5500);
}

function startRetry(room) {
  clearTimers(room);
  room.run.turnPid = nextAlive(room, room.run.turnPid);
  room.cur = new Map();
  beginTimer(room, curItem(room));
}

// ---- パーセントバルーン ----
// みんなの予想の中央値と正解のずれ(％)の数だけ、風船が割れる。ぴったりなら風船が10個増える。
function revealBalloon(room, it) {
  const s = it.steps[room.step];
  const last = room.step === it.steps.length - 1;
  const run = room.run;
  const before = run.balloons;
  const guesses = [];
  for (const [pid, a] of room.cur) {
    const p = room.players.get(pid);
    if (p) guesses.push({ id: pid, name: p.name, v: a.v, err: Math.abs(a.v - s.value) });
  }
  const sorted = guesses.map((g) => g.v).sort((x, y) => x - y);
  let median = null;
  if (sorted.length) {
    const m = sorted.length >> 1;
    median = sorted.length % 2 ? sorted[m] : Math.round((sorted[m - 1] + sorted[m]) / 2);
  }
  const err = median === null ? 30 : Math.abs(median - s.value);
  const exact = median !== null && err === 0;
  const popped = Math.min(before, err);
  const after = before - popped + (exact ? 10 : 0);
  run.balloons = after;
  if (after <= 0) run.alive = false;
  const cleared = last && after > 0;
  for (const p of room.players.values()) {
    const g = guesses.find((x) => x.id === p.id);
    let pts = 0;
    if (g) pts = Math.round((Math.max(0, 500 - 25 * g.err) + (g.err === 0 ? 300 : 0)) * it.mult);
    if (cleared) pts += Math.min(300, after * 3) * it.mult;
    p.total += pts;
    p.last = { q: room.qIndex, ok: !!g && g.err <= 5, pts, answered: !!g };
  }
  run.results.push({ popped, after });
  guesses.sort((x, y) => x.err - y.err);
  room.reveal = {
    kind: 'balloon', q: room.qIndex, step: room.step, steps: it.steps.length, truth: s.value, show: s.value + '%',
    median, err, exact, popped, before, after, cleared, derailed: after <= 0,
    more: run.alive && room.step + 1 < it.steps.length,
    guesses: guesses.slice(0, 8).map((g) => ({ name: g.name, v: g.v, err: g.err })),
  };
  afterReveal(room, 6500);
}

// ---- CPU(デモプレイや、ひとりでの動作確認用) ----
function scheduleBots(room) {
  const it = curItem(room);
  if (it.type === 'bomber') return room.players.forEach((bot) => { if (bot.bot) botBomber(room, bot, room.bomber); });
  if (it.type === 'kanji') return botKanji(room);
  const limit = it.limitSec * 1000;
  for (const bot of room.players.values()) {
    if (!bot.bot) continue;
    if (it.type === 'trocco' && !(bot.tr && bot.tr.alive)) continue;
    const delay = Math.min(limit * 0.85, 1500 + Math.random() * Math.min(limit * 0.6, 7000));
    room.botTimers.push(setTimeout(() => {
      if (room.phase !== 'question' || room.cur.has(bot.id)) return;
      const good = Math.random() < bot.skill;
      let v;
      if (it.type === 'choice') v = good ? it.correct : pick(it.choices.map((c, k) => k).filter((k) => k !== it.correct));
      else if (it.type === 'trocco') { const c = it.steps[room.step].correct; v = good ? c : 1 - c; }
      else if (it.type === 'balloon') {
        const spread = 40 * (1.25 - bot.skill);
        v = Math.max(0, Math.min(100, Math.round(it.steps[room.step].value + (Math.random() + Math.random() - 1) * spread)));
      } else v = good ? it.show : '？？？';
      room.cur.set(bot.id, { v, ms: delay });
      broadcast(room);
      maybeEarlyReveal(room);
    }, delay));
  }
}

function botBomber(room, bot, b) {
  const it = curItem(room);
  room.botTimers.push(setTimeout(() => {
    if (room.phase !== 'question' || room.bomber !== b) return;
    const st = bomberState(room, bot.id);
    if (st.done) return;
    const unused = it.answers.filter((a, k) => !st.found.includes(k));
    if (!unused.length) return;
    bomberTry(room, bot, Math.random() < bot.skill + 0.1 ? pick(unused).show : '？？？');
    botBomber(room, bot, b);
  }, 2000 + Math.random() * 3500));
}

function botKanji(room) {
  if (room.phase !== 'question') return;
  const it = curItem(room);
  if (it.type !== 'kanji') return;
  const run = room.run;
  const bot = room.players.get(run.turnPid);
  if (!bot || !bot.bot) return;
  const s = it.steps[room.step];
  room.botTimers.push(setTimeout(() => {
    if (room.phase !== 'question' || room.cur.has(bot.id) || run.turnPid !== bot.id) return;
    room.cur.set(bot.id, { v: Math.random() < bot.skill + 0.15 ? s.show : '？？？', ms: 0 });
    broadcast(room);
    maybeEarlyReveal(room);
  }, 2000 + Math.random() * Math.min(it.limitSec * 500, 5000)));
}

function maybeEarlyReveal(room) {
  if (room.phase !== 'question') return;
  const it = curItem(room);
  if (it.type === 'kanji') { if (room.cur.has(room.run.turnPid)) reveal(room); return; }
  let who = connectedPlayers(room);
  if (it.type === 'bomber') {
    if (who.length && who.every((p) => (room.bomber.per.get(p.id) || {}).done)) reveal(room);
    return;
  }
  if (it.type === 'trocco') who = who.filter((p) => p.tr && p.tr.alive);
  if (who.length && who.every((p) => room.cur.has(p.id))) reveal(room);
}

function closeRoom(room) {
  clearTimers(room);
  for (const c of room.clients) {
    try { c.res.write('event: closed\ndata: {}\n\n'); c.res.end(); } catch (e) { /* noop */ }
  }
  rooms.delete(room.code);
}

// ---- ランダム問題生成 ----
const shuffle = (a) => {
  const r = a.slice();
  for (let i = r.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [r[i], r[j]] = [r[j], r[i]];
  }
  return r;
};
const rint = (lo, hi) => lo + Math.floor(Math.random() * (hi - lo + 1));

// [問題, 正解, 誤答, 誤答, 誤答]
const BANK_CHOICE = [
  ['太陽系でいちばん大きい惑星は？', '木星', '土星', '天王星', '海王星'],
  ['日本でいちばん面積が大きい都道府県は？', '北海道', '岩手県', '長野県', '福島県'],
  ['日本でいちばん人口が多い都道府県は？', '東京都', '神奈川県', '大阪府', '愛知県'],
  ['水が1気圧で沸騰するのは何℃？', '100℃', '90℃', '110℃', '120℃'],
  ['植物が光合成で吸収する気体は？', '二酸化炭素', '酸素', '窒素', '水素'],
  ['オリンピックのシンボルマークの輪はいくつ？', '5つ', '4つ', '6つ', '7つ'],
  ['「吾輩は猫である」の作者は？', '夏目漱石', '森鷗外', '芥川龍之介', '太宰治'],
  ['1年でいちばん昼が長い日は？', '夏至', '冬至', '春分', '秋分'],
  ['将棋で、1人が持つ駒のうちいちばん数が多いのは？', '歩', '香車', '桂馬', '金将'],
  ['1ダースはいくつ？', '12個', '10個', '20個', '24個'],
  ['ピアノの鍵盤は全部でいくつ？', '88', '76', '92', '100'],
  ['日本の国会は何院制？', '二院制', '一院制', '三院制', '四院制'],
  ['地球でいちばん大きい海は？', '太平洋', '大西洋', 'インド洋', '北極海'],
  ['サッカーのワールドカップは何年ごとに開かれる？', '4年', '2年', '3年', '5年'],
  ['世界でいちばん高い山は？', 'エベレスト', 'K2', '富士山', 'キリマンジャロ'],
  ['光の三原色に含まれない色は？', '黄', '赤', '緑', '青'],
  ['日本でいちばん長い川は？', '信濃川', '利根川', '石狩川', '北上川'],
  ['日本でいちばん広い湖は？', '琵琶湖', '霞ヶ浦', '浜名湖', '猪苗代湖'],
  ['太陽系でいちばん小さい惑星は？', '水星', '火星', '金星', '海王星'],
  ['「秋刀魚」の読み方は？', 'さんま', 'いわし', 'さば', 'あじ'],
];
// [問題, 正解(別解は/区切り)]
const BANK_TEXT = [
  ['1週間は何日？（数字で）', '7/7日/七日'],
  ['日本でいちばん高い山は？', '富士山/ふじさん/富士'],
  ['水の化学式は？（英字と数字で）', 'H2O'],
  ['日本の通貨の単位は？', '円/えん'],
  ['日本でいちばん小さい都道府県は？', '香川県/香川/かがわ'],
  ['虹は何色？（数字で）', '7/7色/七色'],
  ['地球は太陽系の第何惑星？（数字で）', '3/第3惑星/三'],
  ['四季のうち、いちばん寒い季節は？', '冬/ふゆ'],
  ['サッカーの1チームの試合中の人数は？（数字で）', '11/11人/十一人'],
  ['1年は何か月？（数字で）', '12/12か月/12ヶ月/十二'],
];
function rndCalc() {
  const t = rint(0, 3);
  let a;
  let b;
  let ans;
  let sym;
  if (t === 0) { a = rint(11, 89); b = rint(11, 89); ans = a + b; sym = '+'; }
  else if (t === 1) { a = rint(30, 99); b = rint(11, a - 1); ans = a - b; sym = '−'; }
  else if (t === 2) { a = rint(2, 12); b = rint(3, 12); ans = a * b; sym = '×'; }
  else { b = rint(2, 12); ans = rint(2, 12); a = b * ans; sym = '÷'; }
  return { type: 'text', text: `${a} ${sym} ${b} = ？（数字で）`, answers: String(ans), limit: 15, mult: 1 };
}
// [お題, 必要数, 答えの一覧]
const BANK_BOMBER = [
  ['虹の色を答えよ', 5, B_RAINBOW.answers],
  ['十二支の動物を答えよ', 6, B_ETO.answers],
  ['「県」がつかない都道府県を答えよ', 3, '東京都/東京\n大阪府/大阪\n京都府/京都\n北海道'],
  ['四国の県を答えよ', 3, '徳島県/徳島/とくしま\n香川県/香川/かがわ\n愛媛県/愛媛/えひめ\n高知県/高知/こうち'],
  ['太陽系の惑星を答えよ', 5, '水星/すいせい\n金星/きんせい\n地球/ちきゅう\n火星/かせい\n木星/もくせい\n土星/どせい\n天王星/てんのうせい\n海王星/かいおうせい'],
  ['七大陸の名前を答えよ', 5, 'アジア\nアフリカ\nヨーロッパ/欧州\n北アメリカ/北米\n南アメリカ/南米\nオセアニア/オーストラリア\n南極'],
  ['春の七草を答えよ', 4, 'せり/芹\nなずな/薺/ぺんぺん草\nごぎょう/御形/母子草\nはこべら/はこべ/繁縷\nほとけのざ/仏の座\nすずな/菘/かぶ/蕪\nすずしろ/蘿蔔/だいこん/大根'],
  ['野菜の名前を答えよ', 7, 'トマト\nきゅうり/キュウリ\nなす/ナス/茄子\nピーマン\nにんじん/人参\nたまねぎ/玉ねぎ/玉葱\nじゃがいも/ジャガイモ\nキャベツ\nレタス\nほうれん草/ほうれんそう\nだいこん/大根\nかぼちゃ/南瓜\nごぼう/牛蒡\nブロッコリー\nねぎ/ネギ/長ねぎ\nはくさい/白菜\nさつまいも/サツマイモ\nれんこん/蓮根\nとうもろこし/トウモロコシ\nおくら/オクラ\nセロリ\nアスパラガス/アスパラ\nゴーヤ/にがうり'],
];
// [種類, 表記, 読み/別解]  read=読み問題、write=書き取り問題(表記が正解、読みが出題)
const BANK_KANJI = [
  ['read', '憂鬱', 'ゆううつ'], ['read', '躊躇', 'ちゅうちょ'], ['read', '漸く', 'ようやく'], ['read', '蔑ろ', 'ないがしろ'],
  ['read', '反故', 'ほご/ほぐ'], ['read', '曖昧', 'あいまい'], ['read', '顰蹙', 'ひんしゅく'], ['read', '老舗', 'しにせ'],
  ['read', '凡例', 'はんれい'], ['read', '脆い', 'もろい'], ['read', '雰囲気', 'ふんいき'], ['read', '相殺', 'そうさい'],
  ['read', '十八番', 'おはこ/じゅうはちばん'], ['read', '怯む', 'ひるむ'], ['read', '流石', 'さすが'], ['read', '土産', 'みやげ'],
  ['read', '贅沢', 'ぜいたく'], ['read', '破綻', 'はたん'], ['read', '漏洩', 'ろうえい/ろうせつ'], ['read', '発酵', 'はっこう'],
  ['write', 'かんぺき', '完璧'], ['write', 'ぎせい', '犠牲'], ['write', 'れいぞうこ', '冷蔵庫'], ['write', 'かいてき', '快適'],
  ['write', 'ばくはつ', '爆発'], ['write', 'きょうりゅう', '恐竜'], ['write', 'ぼうけん', '冒険'], ['write', 'ゆうれい', '幽霊'],
  ['write', 'せんたく', '洗濯'], ['write', 'あいさつ', '挨拶'], ['write', 'ごうかく', '合格'], ['write', 'ひみつ', '秘密'],
];
// [問題, 正解(％)]
const BANK_BALLOON = [
  ['日本人のうち、血液型がA型の人の割合は？', 38],
  ['日本人のうち、血液型がO型の人の割合は？', 31],
  ['日本人のうち、血液型がB型の人の割合は？', 22],
  ['日本の国土のうち、森林が占める割合は？', 67],
  ['地球の表面のうち、海が占める割合は？', 71],
  ['空気に含まれる酸素の割合は？', 21],
  ['空気に含まれる窒素の割合は？', 78],
  ['日本の人口のうち、東京都に住んでいる人の割合は？', 11],
  ['成人男性の体に占める水分の割合は？', 60],
  ['日本の人口のうち、65歳以上の人の割合は？', 29],
  ['日本の国土面積のうち、北海道が占める割合は？', 22],
];
// [問題, 左, 右, 正解(0=左 1=右)]
const BANK_TROCCO = [
  ['日本でいちばん長い川は？', '信濃川', '利根川', 0],
  ['1円玉の重さは？', '1g', '2g', 0],
  ['高いのはどっち？', '東京タワー', '東京スカイツリー', 1],
  ['サッカーで、試合中にピッチにいる1チームの人数は？', '11人', '12人', 0],
  ['日本の国鳥は？', 'キジ', 'ツル', 0],
  ['日本でいちばん広い湖は？', '琵琶湖', '霞ヶ浦', 0],
  ['地球に近いのはどっち？', '月', '火星', 0],
  ['速いのはどっち？', '光', '音', 0],
  ['野球で、守備につく1チームの人数は？', '9人', '10人', 0],
  ['日本で2番目に高い山は？', '北岳', '槍ヶ岳', 0],
  ['うるう年の2月は何日まである？', '28日', '29日', 1],
  ['太陽系でいちばん小さい惑星は？', '水星', '火星', 0],
  ['チェスで、1人が持つ駒の数は？', '16個', '12個', 0],
  ['ピアノの鍵盤で、数が多いのは？', '白鍵', '黒鍵', 0],
  ['現存する鳥でいちばん大きいのは？', 'ダチョウ', 'ペンギン', 0],
  ['穴があいているのは？', '50円玉', '100円玉', 0],
  ['日の出が早いのは？', '東京', '大阪', 0],
  ['面積が広いのは？', '北海道', '九州', 0],
];

function randomItems(type, n) {
  n = Math.max(1, Math.min(10, Math.floor(+n) || 1));
  switch (type) {
    case 'choice':
      return shuffle(BANK_CHOICE).slice(0, n).map(([text, ok, ...ng]) => {
        const choices = shuffle([ok, ...ng]);
        return { type: 'choice', text, choices, correct: choices.indexOf(ok), limit: 20, mult: 1 };
      });
    case 'text': {
      const fromBank = shuffle(BANK_TEXT).slice(0, Math.ceil(n / 2)).map(([text, answers]) => ({ type: 'text', text, answers, limit: 20, mult: 1 }));
      const calcs = Array.from({ length: n - fromBank.length }, rndCalc);
      return shuffle([...fromBank, ...calcs]);
    }
    case 'bomber':
      return shuffle(BANK_BOMBER).slice(0, n).map(([text, need, answers]) => ({ type: 'bomber', text, need, answers, limit: 30, mult: 1 }));
    case 'trocco':
      return [{
        type: 'trocco', text: 'トロッコアドベンチャー', limit: 10, mult: 1,
        steps: shuffle(BANK_TROCCO).slice(0, 5).map(([text, left, right, correct]) => (Math.random() < 0.5
          ? { text, left, right, correct }
          : { text, left: right, right: left, correct: 1 - correct })),
      }];
    case 'kanji':
      return [{
        type: 'kanji', text: 'ファイブツアーズ', limit: 15, mult: 1,
        steps: shuffle(BANK_KANJI).slice(0, 5).map(([kind, a, b]) => (kind === 'read'
          ? { text: `「${a}」の読みは？`, answers: b }
          : { text: `漢字で書け：「${a}」`, answers: b })),
      }];
    case 'balloon':
      return [{
        type: 'balloon', text: 'パーセントバルーン', limit: 20, mult: 1,
        steps: shuffle(BANK_BALLOON).slice(0, 5).map(([text, value]) => ({ text, value })),
      }];
    default:
      throw err('不明な種類です');
  }
}

// ---- AIで問題を作る(任意機能) ----
// 環境変数 ANTHROPIC_API_KEY を設定したときだけ有効になります。モデルは ANTHROPIC_MODEL で変更できます。
const AI_FORMATS = {
  choice: '{"type":"choice","text":"問題文","choices":["A","B","C","D"],"correct":0,"limit":20}  (correctは正解の添字0〜3)',
  text: '{"type":"text","text":"問題文","answers":"正解/別解/別解","limit":20}',
  bomber: '{"type":"bomber","text":"お題（答えが8個以上あるもの）","need":5,"limit":30,"answers":"答え1/別解\\n答え2/別解\\n..."}  (answersは1行に1つの答え。別解は/区切り。10個以上)',
  trocco: '{"type":"trocco","text":"トロッコアドベンチャー","limit":10,"steps":[{"text":"二択の問題文","left":"左","right":"右","correct":0}]}  (stepsは5問。correctは0=左,1=右。正解の位置はばらけさせる)',
  kanji: '{"type":"kanji","text":"ファイブツアーズ","limit":15,"steps":[{"text":"「憂鬱」の読みは？","answers":"ゆううつ"}]}  (stepsは5問。読みと書き取りを混ぜる)',
  balloon: '{"type":"balloon","text":"パーセントバルーン","limit":20,"steps":[{"text":"○○の割合は？","value":38}]}  (stepsは5問。valueは0〜100の整数。公的統計など確かな数値のみ)',
};
async function aiGenerate(type, topic, n) {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) throw err('AIでの問題作成は設定されていません', 503);
  if (!AI_FORMATS[type]) throw err('不明な種類です');
  const count = ['choice', 'text', 'bomber'].includes(type) ? Math.max(1, Math.min(8, Math.floor(+n) || 3)) : 1;
  const prompt = `クイズ番組風のゲーム用の問題をJSONで作ってください。\n`
    + `ジャンル・テーマ: ${clean(topic, 60) || '指定なし（幅広く）'}\n`
    + `種類: ${type}\n件数: ${count}\n`
    + `出力は次の形式のオブジェクトを要素とするJSON配列のみ。説明文やコードブロックは付けないこと。\n${AI_FORMATS[type]}\n`
    + '事実として正確で、答えが一意に決まる問題だけを作ること。';
  let r;
  try {
    r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5', max_tokens: 3000, messages: [{ role: 'user', content: prompt }] }),
    });
  } catch (e) { throw err('AIに接続できませんでした', 502); }
  if (!r.ok) throw err('AIの呼び出しに失敗しました', 502);
  const j = await r.json();
  const text = (j.content || []).map((c) => c.text || '').join('');
  const m = text.match(/\[[\s\S]*\]/);
  let items;
  try { items = JSON.parse(m ? m[0] : text); } catch (e) { throw err('AIの返答を読み取れませんでした。もう一度お試しください', 502); }
  if (!Array.isArray(items) || !items.length) throw err('AIの返答を読み取れませんでした。もう一度お試しください', 502);
  items = items.slice(0, count).map((x) => ({ ...x, type }));
  try { sanitizeQuiz({ questions: items }); } catch (e) { throw err('AIが作った問題に不備がありました。もう一度お試しください', 502); }
  return items;
}

// =====================================================================
// 画面(ブラウザに配信される部分)
// =====================================================================
const INDEX_HTML = `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#0a1647">
<title>クイズリーグ</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Dela+Gothic+One&family=Zen+Kaku+Gothic+New:wght@500;700;900&display=swap">
<link rel="stylesheet" href="/style.css">
</head>
<body>
<main class="wrap" id="app"></main>
<div id="toast" role="status" aria-live="polite"></div>
<script src="/app.js"></script>
</body>
</html>
`;

const STYLE_CSS = `/* レイアウト: スタジオ風の1カラム。スマホ(参加者)を基準に、ホスト画面は大きな文字で投影向け */
:root {
  --stage: #0a1647;
  --panel: #0f1f5c;
  --panel2: #162a78;
  --line: #3a57c9;
  --ink: #f3f6ff;
  --mute: #a9b8ee;
  --gold: #ffc21a;
  --gold-ink: #2a1d00;
  --ok: #2fd27a;
  --ng: #ff5a6e;
  --c0: #e5384f;
  --c1: #2f7bf0;
  --c2: #f2b01e;
  --c3: #1fb36a;
  --disp: "Dela Gothic One", "Zen Kaku Gothic New", "Hiragino Kaku Gothic ProN", "Yu Gothic", sans-serif;
  --body: "Zen Kaku Gothic New", "Hiragino Kaku Gothic ProN", "Yu Gothic", system-ui, sans-serif;
  color-scheme: dark;
}
* { box-sizing: border-box; }
html { background: var(--stage); }
body {
  margin: 0;
  min-height: 100vh;
  background:
    radial-gradient(130% 55% at 50% -8%, #2f56e0 0%, rgba(47, 86, 224, 0) 62%),
    repeating-linear-gradient(104deg, rgba(255, 255, 255, .04) 0 2px, transparent 2px 46px),
    var(--stage);
  color: var(--ink);
  font: 500 16px/1.6 var(--body);
  padding-block: max(18px, env(safe-area-inset-top, 0px)) max(56px, env(safe-area-inset-bottom, 0px));
  padding-left: max(16px, env(safe-area-inset-left, 0px));
  padding-right: max(16px, env(safe-area-inset-right, 0px));
}
.wrap { max-width: 880px; margin: 0 auto; display: flex; flex-direction: column; gap: 16px; }
h1, h2, h3, p { margin: 0; }
h2 { font-size: 1.15rem; font-weight: 900; }
h3 { font-size: 1rem; font-weight: 900; color: var(--mute); }
.mute { color: var(--mute); }
.center { text-align: center; }
.hint { color: var(--mute); font-size: .85rem; }
[hidden] { display: none !important; }

.brand { text-align: center; padding: 18px 0 6px; }
.logo { font-family: var(--disp); font-size: clamp(2.2rem, 11vw, 3.6rem); line-height: 1.1; letter-spacing: .02em; }
.logo span { color: var(--gold); }
.sub { color: var(--mute); margin-top: 6px; }

.panel { background: var(--panel); border: 2px solid var(--line); border-radius: 14px; padding: 18px; display: flex; flex-direction: column; gap: 12px; min-width: 0; }
label { font-weight: 700; font-size: .9rem; color: var(--mute); }
input[type=text], input[type=search], input:not([type]), textarea, select {
  width: 100%; font: inherit; font-size: 1.05rem; color: var(--ink); background: #091342;
  border: 2px solid var(--line); border-radius: 10px; padding: 11px 12px; min-width: 0;
}
textarea { resize: vertical; min-height: 76px; }
input:focus-visible, textarea:focus-visible, select:focus-visible, button:focus-visible { outline: 3px solid var(--gold); outline-offset: 2px; }
input[type=radio], input[type=checkbox] { width: 22px; height: 22px; accent-color: var(--gold); flex: 0 0 auto; }

.btn, .ghost {
  font: inherit; font-weight: 900; cursor: pointer; border-radius: 10px; padding: 12px 18px; border: 2px solid var(--line);
  background: var(--panel2); color: var(--ink);
}
.btn:hover:not(:disabled) { background: #1d37a0; }
.btn.gold { background: var(--gold); border-color: var(--gold); color: var(--gold-ink); }
.btn.gold:hover:not(:disabled) { background: #ffd04d; }
.btn.big { font-size: 1.25rem; padding: 16px 22px; width: 100%; }
.btn.danger { border-color: var(--ng); color: var(--ng); background: transparent; }
.btn:disabled { opacity: .45; cursor: not-allowed; }
.ghost { background: transparent; padding: 8px 12px; border-color: transparent; color: var(--mute); }
.ghost:hover { color: var(--ink); }
.row { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
.row > .btn { flex: 1 1 160px; }
.sticky { position: sticky; bottom: max(8px, env(safe-area-inset-bottom, 0px)); background: linear-gradient(transparent, var(--stage) 30%); padding-top: 18px; }

.note { border-radius: 10px; padding: 10px 14px; background: rgba(255, 194, 26, .12); border: 1px solid var(--gold); font-size: .92rem; }
.bar { display: flex; align-items: center; gap: 10px; justify-content: space-between; flex-wrap: wrap; }
.chip { display: inline-flex; align-items: center; gap: 6px; background: var(--panel2); border: 1px solid var(--line); border-radius: 999px; padding: 4px 14px; font-weight: 900; }
.code-s { font-family: var(--disp); color: var(--gold); letter-spacing: .12em; }

/* ロビー */
.lobby { text-align: center; display: flex; flex-direction: column; gap: 14px; align-items: center; }
.code { font-family: var(--disp); font-size: clamp(3.4rem, 22vw, 7rem); line-height: 1; letter-spacing: .16em; color: var(--gold); text-shadow: 0 4px 0 rgba(0, 0, 0, .35); padding-left: .16em; }
.chips { list-style: none; padding: 0; margin: 0; display: flex; flex-wrap: wrap; gap: 8px; justify-content: center; }
.chips li { background: var(--panel2); border: 1px solid var(--line); border-radius: 999px; padding: 4px 14px; font-weight: 700; overflow-wrap: anywhere; }

/* 出題 */
.qhead { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
.qn { font-family: var(--disp); font-size: 1.8rem; color: var(--gold); }
.qn small { font-size: 1rem; color: var(--mute); }
.badge { background: var(--ng); color: #fff; font-weight: 900; border-radius: 6px; padding: 2px 10px; }
.tleft { margin-left: auto; font-family: var(--disp); font-size: 1.6rem; font-variant-numeric: tabular-nums; }
.timer { height: 14px; border-radius: 999px; background: #091342; border: 2px solid var(--line); overflow: hidden; }
.timer i { display: block; height: 100%; width: 100%; background: var(--gold); transition: width .25s linear; }
.timer i.low { background: var(--ng); }
.qtext { font-family: var(--disp); font-weight: 400; font-size: clamp(1.5rem, 6vw, 2.5rem); line-height: 1.4; text-wrap: balance; overflow-wrap: anywhere; padding: 6px 0; }
.qtext.sm { font-size: clamp(1.15rem, 4.4vw, 1.6rem); }

.chs { display: grid; grid-template-columns: 1fr; gap: 10px; }
@media (min-width: 640px) { .chs { grid-template-columns: 1fr 1fr; } }
.ch {
  display: flex; align-items: stretch; width: 100%; min-height: 66px; border: 0; border-radius: 10px; overflow: hidden;
  background: var(--cc); color: #fff; font: inherit; font-weight: 900; font-size: 1.2rem; text-align: left; padding: 0; min-width: 0;
}
button.ch { cursor: pointer; transition: transform .08s; }
button.ch:active { transform: scale(.985); }
.ch .tag { flex: 0 0 62px; display: grid; place-items: center; background: rgba(0, 0, 0, .26); font-family: var(--disp); font-size: 1.5rem; clip-path: polygon(0 0, 100% 0, 84% 100%, 0 100%); }
.ch .lab { flex: 1; padding: 12px 14px; align-self: center; overflow-wrap: anywhere; }
.c0 { --cc: var(--c0); } .c1 { --cc: var(--c1); } .c2 { --cc: var(--c2); color: var(--gold-ink); } .c3 { --cc: var(--c3); }
.ch.dim { opacity: .35; }
.ch.pick { outline: 4px solid #fff; outline-offset: 2px; }
.ch.right { outline: 4px solid var(--ok); outline-offset: 2px; }
.timeup .ch.live { opacity: .4; pointer-events: none; }
.answer-row { display: flex; gap: 10px; }
.answer-row input { flex: 1; font-size: 1.3rem; }
.answer-row .btn { flex: 0 0 auto; }

.waitbox { text-align: center; padding: 22px 12px; }
.waitbox .pulse { font-family: var(--disp); font-size: 1.4rem; }
@keyframes pulse { 50% { opacity: .45; } }
.waitbox .pulse { animation: pulse 1.6s ease-in-out infinite; }

/* 答え合わせ */
.ans { text-align: center; background: var(--panel); border: 2px solid var(--gold); border-radius: 14px; padding: 14px; }
.ans b { display: block; font-family: var(--disp); font-weight: 400; font-size: clamp(1.6rem, 7vw, 2.6rem); color: var(--gold); overflow-wrap: anywhere; }
.verdict { font-family: var(--disp); font-size: clamp(5rem, 28vw, 9rem); line-height: 1; text-align: center; }
.verdict.ok { color: var(--ok); } .verdict.ng { color: var(--ng); }
@keyframes pop { from { transform: scale(.4); opacity: 0; } to { transform: scale(1); opacity: 1; } }
.verdict { animation: pop .35s cubic-bezier(.2, 1.4, .4, 1); }
.pts { text-align: center; font-weight: 900; font-size: 1.3rem; }
.dist { display: flex; flex-direction: column; gap: 8px; }
.dist .d { display: grid; grid-template-columns: 38px 1fr 44px; gap: 8px; align-items: center; }
.dist .d .L { font-family: var(--disp); text-align: center; }
.dist .d .track { height: 26px; background: #091342; border-radius: 6px; overflow: hidden; }
.dist .d .track i { display: block; height: 100%; background: var(--cc); min-width: 3px; }
.dist .d.right .L { color: var(--gold); }
.dist .d .n { text-align: right; font-variant-numeric: tabular-nums; font-weight: 900; }

.lb { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
.lb li { display: grid; grid-template-columns: 44px 1fr auto; gap: 10px; align-items: center; background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 8px 12px; }
.lb li.me { border-color: var(--gold); background: #1a2c78; }
.lb .rk { font-family: var(--disp); font-size: 1.3rem; color: var(--gold); text-align: center; }
.lb .nm { overflow-wrap: anywhere; font-weight: 700; }
.lb .pt { font-weight: 900; font-variant-numeric: tabular-nums; }
.lb .gain { color: var(--ok); font-size: .85rem; margin-left: 6px; }

.podium { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; align-items: end; margin: 8px 0; }
.pod { border-radius: 12px 12px 0 0; padding: 12px 6px; text-align: center; background: var(--panel); border: 2px solid var(--line); border-bottom: 0; min-width: 0; display: flex; flex-direction: column; justify-content: flex-start; gap: 4px; }
.pod .r { font-family: var(--disp); font-size: 2rem; line-height: 1; }
.pod .n { font-weight: 900; overflow-wrap: anywhere; }
.pod .s { font-variant-numeric: tabular-nums; font-weight: 700; color: var(--mute); }
.pod.p1 { min-height: 190px; background: linear-gradient(var(--gold), #e59b00); color: var(--gold-ink); border-color: var(--gold); }
.pod.p1 .s { color: var(--gold-ink); }
.pod.p2 { min-height: 150px; } .pod.p3 { min-height: 120px; }
.bigrank { text-align: center; }
.bigrank b { display: block; font-family: var(--disp); font-weight: 400; font-size: clamp(4rem, 22vw, 7rem); line-height: 1.1; color: var(--gold); }

/* 作問 */
.qlist { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 10px; }
.qlist li { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; background: var(--panel); border: 2px solid var(--line); border-radius: 12px; padding: 12px 14px; }
.qlist .t { flex: 1 1 200px; min-width: 0; font-weight: 900; overflow-wrap: anywhere; }
.qlist .t small { display: block; color: var(--mute); font-weight: 500; }
.qlist .btn { padding: 8px 14px; }
.qcard { background: var(--panel); border: 2px solid var(--line); border-radius: 14px; padding: 16px; display: flex; flex-direction: column; gap: 12px; min-width: 0; }
.qcard .top { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.qcard .top .qn { font-size: 1.4rem; margin-right: auto; }
.qcard .top .btn { padding: 6px 12px; }
.seg { display: inline-flex; border: 2px solid var(--line); border-radius: 10px; overflow: hidden; }
.seg button { font: inherit; font-weight: 900; padding: 8px 14px; border: 0; background: transparent; color: var(--mute); cursor: pointer; }
.seg button[aria-pressed=true] { background: var(--gold); color: var(--gold-ink); }
.opts { display: flex; flex-direction: column; gap: 8px; }
.opt { display: flex; align-items: center; gap: 8px; background: var(--cc); border-radius: 10px; padding: 6px 8px; }
.opt .L { font-family: var(--disp); width: 26px; text-align: center; color: #fff; }
.opt.c2 .L { color: var(--gold-ink); }
.opt input[type=text] { background: rgba(0, 0, 0, .32); border-color: transparent; color: #fff; }
.opt input[type=text]::placeholder { color: rgba(255, 255, 255, .6); }
.meta { display: flex; flex-wrap: wrap; gap: 14px; align-items: center; }
.meta label { display: flex; align-items: center; gap: 8px; color: var(--ink); }
.meta select { width: auto; padding: 6px 10px; }

#toast { position: fixed; left: 50%; bottom: max(24px, env(safe-area-inset-bottom, 0px)); transform: translate(-50%, 20px); background: #fff; color: #10173d; font-weight: 900; padding: 10px 18px; border-radius: 999px; opacity: 0; pointer-events: none; transition: .2s; max-width: calc(100% - 32px); text-align: center; z-index: 50; }
#toast.on { opacity: 1; transform: translate(-50%, 0); }
@media (prefers-reduced-motion: reduce) { * { animation: none !important; transition: none !important; } }

/* ---- ステージ共通 ---- */
.badge.stage { background: var(--panel2); border: 1px solid var(--gold); color: var(--gold); }
.badge.stage small { color: var(--ink); font-weight: 500; }
.cpu { font-size: .68rem; background: var(--c3); color: #fff; border-radius: 6px; padding: 0 6px; margin-left: 6px; vertical-align: middle; }
.goldtxt { color: var(--gold); font-family: var(--disp); font-weight: 400; font-size: 1.3em; }
.boom { text-align: center; font-family: var(--disp); font-size: clamp(3rem, 16vw, 6rem); line-height: 1.1; animation: pop .4s; }
.boom.sm { font-size: clamp(1.3rem, 5.5vw, 2rem); }
.boom.bad { color: var(--ng); } .boom.good { color: var(--gold); }
.turn { text-align: center; font-weight: 700; }
.turn b { color: var(--gold); font-size: 1.15em; }
.myturn { text-align: center; background: var(--gold); color: var(--gold-ink); font-weight: 900; border-radius: 10px; padding: 8px; font-size: 1.1rem; }
.ch.dim, .side.dim { opacity: .35; }
.side.pick { outline: 4px solid #fff; outline-offset: 2px; }

/* ---- ファイブボンバー ---- */
.bombrow { display: flex; align-items: center; gap: 14px; }
.bombrow .qtext { flex: 1; min-width: 0; }
.bombwrap { flex: 0 0 auto; width: 84px; }
.bomb { width: 100%; height: auto; display: block; }
.bomb .spark { transform-box: fill-box; transform-origin: center; animation: spark .4s steps(2) infinite; }
@keyframes spark { 50% { transform: scale(1.5); opacity: .6; } }
.bombwrap.low { animation: shake .25s infinite; }
.bombwrap.low .spark { fill: var(--ng); }
@keyframes shake { 25% { transform: translateX(-3px) rotate(-3deg); } 75% { transform: translateX(3px) rotate(3deg); } }
.slots { display: grid; grid-template-columns: repeat(auto-fit, minmax(104px, 1fr)); gap: 8px; }
.slot { min-height: 62px; border: 2px dashed var(--line); border-radius: 10px; display: grid; place-items: center; text-align: center; padding: 6px; color: var(--mute); font-family: var(--disp); min-width: 0; }
.slot.on { border: 2px solid var(--gold); background: var(--panel2); color: var(--ink); animation: pop .3s; font-family: var(--body); }
.slot b { display: block; font-weight: 900; overflow-wrap: anywhere; }
.slot small { display: block; color: var(--gold); font-size: .75rem; }
.wrongs { list-style: none; padding: 0; margin: 0; display: flex; flex-wrap: wrap; gap: 6px; }
.wrongs li { background: rgba(255, 90, 110, .15); border: 1px solid var(--ng); border-radius: 999px; padding: 2px 12px; font-size: .9rem; overflow-wrap: anywhere; }
.missed { display: flex; flex-wrap: wrap; gap: 6px; }
.missed span { background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: 2px 10px; }

/* ---- トロッコアドベンチャー ---- */
.track { width: 100%; height: auto; display: block; }
.cart { transform: translateX(var(--to)); animation: roll .9s ease-out both; }
@keyframes roll { from { transform: translateX(var(--from)); } to { transform: translateX(var(--to)); } }
.derail .body { animation: fall .9s .9s ease-in both; transform-box: fill-box; transform-origin: center; }
@keyframes fall { to { transform: translateY(46px) rotate(38deg); opacity: .15; } }
.duel { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
.side { border-radius: 12px; padding: 14px; background: var(--cc); color: #fff; font-weight: 900; display: flex; flex-direction: column; gap: 8px; min-width: 0; overflow-wrap: anywhere; border: 0; font: inherit; font-weight: 900; text-align: left; }
.side .lab { font-size: 1.1rem; }
.side .cnt { font-family: var(--disp); font-size: 2rem; font-weight: 400; }
.side .vbar { display: block; height: 10px; background: rgba(0, 0, 0, .3); border-radius: 99px; overflow: hidden; }
.side .vbar i { display: block; height: 100%; background: #fff; width: 0; transition: width .25s; }
.side.right { outline: 4px solid var(--ok); outline-offset: 2px; }
button.side { cursor: pointer; min-height: 120px; }
button.side:active { transform: scale(.985); }
.timeup .side.live { opacity: .4; pointer-events: none; }

/* ---- ファイブツアーズ(漢字) ---- */
.dots { list-style: none; margin: 0; padding: 0; display: flex; gap: 8px; justify-content: center; }
.dots li { width: 44px; height: 44px; border-radius: 50%; display: grid; place-items: center; border: 2px solid var(--line); font-family: var(--disp); color: var(--mute); }
.dots li.ok { background: var(--ok); border-color: var(--ok); color: #04210f; }
.dots li.ng { background: var(--ng); border-color: var(--ng); color: #fff; }

/* ---- パーセントバルーン ---- */
.balloons { display: grid; grid-template-columns: repeat(10, 1fr); gap: 5px; max-width: 420px; margin: 0 auto; width: 100%; }
.bl { display: block; aspect-ratio: 4 / 5; border-radius: 50% 50% 46% 46%; background: var(--cc); }
.bl.b0 { --cc: var(--c0); } .bl.b1 { --cc: var(--c1); } .bl.b2 { --cc: var(--c2); } .bl.b3 { --cc: var(--c3); }
.bl.off { opacity: .08; }
.bl.pop { animation: burst .7s var(--d) ease-in both; }
@keyframes burst { 0% { transform: scale(1); opacity: 1; } 35% { transform: scale(1.5); opacity: .9; } 100% { transform: scale(.2); opacity: .08; } }
.bl.new { animation: pop .5s var(--d) both; }
.guess { display: flex; flex-direction: column; gap: 12px; }
.gnum { display: flex; align-items: baseline; justify-content: center; gap: 8px; }
.gnum input[type=number] { width: 6.5ch; text-align: center; font-family: var(--disp); font-size: 2.6rem; padding: 6px; }
.gnum span { font-family: var(--disp); font-size: 1.8rem; }
input[type=number] { width: 100%; font: inherit; color: var(--ink); background: #091342; border: 2px solid var(--line); border-radius: 10px; padding: 11px 12px; }
.balloons.mini { grid-template-columns: repeat(20, 1fr); gap: 3px; max-width: 360px; }
input[type=range] { width: 100%; accent-color: var(--gold); height: 36px; }
.timeup .guess.live { opacity: .4; pointer-events: none; }

/* ---- 作問(新ステージ) ---- */
.steps { display: flex; flex-direction: column; gap: 10px; }
.step { border: 1px solid var(--line); border-radius: 10px; padding: 10px; display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.step .top { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.step .top .btn { padding: 6px 12px; }
.step .pair { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
.step .pair label { display: flex; align-items: center; gap: 6px; color: var(--ink); min-width: 0; }
label.inline { display: flex; align-items: center; gap: 8px; color: var(--ink); }
label.inline input { width: 7ch; }
.row > select { flex: 1 1 200px; }

/* ---- トロッコ: 乗っている視点 ---- */
.povbox { overflow: hidden; border-radius: 12px; border: 2px solid var(--line); background: #0b1238; }
.pov { width: 100%; height: auto; display: block; }
.pov .world { transform-box: view-box; transform-origin: 300px 170px; }
.pov.go0 .world { transform-origin: 150px 138px; animation: goL 1.1s ease-in forwards; }
.pov.go1 .world { transform-origin: 450px 138px; animation: goR 1.1s ease-in forwards; }
@keyframes goL { to { transform: translate(150px, 32px) scale(1.9); } }
@keyframes goR { to { transform: translate(-150px, 32px) scale(1.9); } }
.pov.derail { transform-origin: 50% 95%; animation: tilt .55s 1.15s ease-in forwards; }
@keyframes tilt { to { transform: rotate(16deg) translateY(10px); filter: saturate(.4) brightness(.7); } }
.pov .msg { opacity: 0; }
.pov.safe .msg.good { animation: fadein .3s 1.15s forwards; }
.pov.derail .msg.bad { animation: fadein .3s 1.3s forwards; }
@keyframes fadein { to { opacity: 1; } }
.pov .sign.ok rect { stroke: var(--ok); stroke-width: 6; }
.pov .sign.ng { opacity: .45; }
.dots.wide li { width: auto; min-width: 44px; padding: 0 10px; border-radius: 22px; }

/* ---- パーセントバルーン: 気球に乗って ---- */
svg.ride { background: linear-gradient(#1b3fbf, #7fa6ff); width: 100%; height: auto; max-height: min(44vh, 340px); display: block; margin: 0 auto; border-radius: 12px; border: 2px solid var(--line); }
.rig { transform: translateY(var(--to)); animation: sink 1.1s ease-out both; }
@keyframes sink { from { transform: translateY(var(--from)); } to { transform: translateY(var(--to)); } }
.rb { stroke: rgba(0, 0, 0, .28); stroke-width: 1; }
.rb0 { fill: var(--c0); } .rb1 { fill: var(--c1); } .rb2 { fill: var(--c2); } .rb3 { fill: var(--c3); }
.rb.pop { transform-box: fill-box; transform-origin: center; animation: burst .7s var(--d) ease-in both; }
.rb.new { transform-box: fill-box; transform-origin: center; animation: pop .5s var(--d) both; }

/* ---- ボンバー(個人戦)の進み具合 ---- */
.prog { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 6px; }
.prog li { display: grid; grid-template-columns: 1fr auto auto; gap: 8px; align-items: center; background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 6px 10px; min-width: 0; }
.prog li.done { border-color: var(--ok); }
.prog .nm { overflow-wrap: anywhere; font-weight: 700; }
.prog .pips { display: inline-flex; gap: 3px; }
.prog .pips i { width: 10px; height: 10px; border-radius: 50%; background: #091342; border: 1px solid var(--line); }
.prog .pips i.on { background: var(--gold); border-color: var(--gold); }
.prog b { font-variant-numeric: tabular-nums; }
.missed span.got { border-color: var(--ok); background: rgba(47, 210, 122, .14); }
.missed small { color: var(--mute); margin-left: 6px; }

/* ---- 漢字(5人チーム) ---- */
.team { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(auto-fit, minmax(110px, 1fr)); gap: 6px; }
.team li { display: grid; grid-template-columns: auto 1fr; grid-template-rows: auto auto; column-gap: 8px; align-items: center; background: var(--panel); border: 2px solid var(--line); border-radius: 10px; padding: 6px 10px; min-width: 0; }
.team .no { grid-row: 1 / 3; font-family: var(--disp); color: var(--gold); font-size: 1.3rem; }
.team .nm { font-weight: 900; overflow-wrap: anywhere; }
.team .st { font-size: .75rem; color: var(--mute); }
.team li.now { border-color: var(--gold); background: #1a2c78; }
.team li.now .st { color: var(--gold); font-weight: 900; }
.team li.out { opacity: .45; }
.team li.out .nm { text-decoration: line-through; }
.team li.me { box-shadow: 0 0 0 2px #fff inset; }
`;

// ブラウザ側のコード。関数のまま書いておき、配信時に文字列化して送る(サーバー側では実行されない)。
function clientMain() {
  'use strict';
  const root = document.getElementById('app');
  const toastEl = document.getElementById('toast');

  // ---------- 小さな道具 ----------
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ls = {
    get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* 保存できない環境 */ } },
    del(k) { try { localStorage.removeItem(k); } catch (e) { /* noop */ } },
  };
  const rid = () => Math.random().toString(36).slice(2, 8);
  const val = (id) => { const el = document.getElementById(id); return el ? el.value : ''; };
  let toastTimer;
  function toast(m) {
    toastEl.textContent = m;
    toastEl.classList.add('on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('on'), 3200);
  }
  async function api(path, body, method) {
    let r;
    try {
      r = await fetch(path, method === 'GET'
        ? undefined
        : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
    } catch (e) { throw new Error('通信できません。電波状況を確認してください'); }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || '通信エラーが発生しました');
    return j;
  }

  // ---------- 状態 ----------
  const S = {
    mode: 'home', // home | quizzes | edit | host | play
    v: null, // サーバーから届く最新の状態
    code: null, pid: null, token: null, name: '',
    es: null, deadline: 0, sending: false, armClose: false,
    quizzes: ls.get('ql-quizzes') || [], draft: null, editRev: 0, delArm: null, lastKey: '',
  };
  const LETTERS = 'ABCD';
  const TYPE_LABEL = { choice: '4択', text: '入力', bomber: 'ファイブボンバー', trocco: 'トロッコアドベンチャー', kanji: 'ファイブツアーズ（漢字）', balloon: 'パーセントバルーン' };
  const LIMITS = { choice: [10, 15, 20, 30, 60], text: [10, 15, 20, 30, 60], bomber: [20, 30, 45, 60, 90], trocco: [5, 8, 10, 15, 20], kanji: [10, 15, 20, 30], balloon: [15, 20, 30, 45] };
  const STEPPED = ['trocco', 'kanji', 'balloon'];

  // ---------- 問題セット ----------
  const newStep = (type) => (type === 'kanji' ? { text: '', answers: '' } : type === 'balloon' ? { text: '', value: '' } : { text: '', left: '', right: '', correct: 0 });
  function newQ(type) {
    const q = { id: rid(), type: type || 'choice', text: '', choices: ['', '', '', ''], correct: 0, answers: '', limit: 20, mult: 1, need: 5, steps: [] };
    if (type === 'bomber') q.limit = 30;
    if (type === 'trocco') { q.limit = 10; q.text = 'トロッコアドベンチャー'; q.steps = [newStep('trocco'), newStep('trocco'), newStep('trocco')]; }
    if (type === 'kanji') { q.limit = 15; q.text = 'ファイブツアーズ'; q.steps = Array.from({ length: 5 }, () => newStep('kanji')); }
    if (type === 'balloon') { q.limit = 20; q.text = 'パーセントバルーン'; q.steps = Array.from({ length: 5 }, () => newStep('balloon')); }
    return q;
  }
  function saveQuizzes() { ls.set('ql-quizzes', S.quizzes); }
  function validate(q) {
    const e = [];
    if (!q.questions.length) e.push('ステージを1つ以上追加してください');
    q.questions.forEach((x, i) => {
      const n = 'Q' + (i + 1) + '：';
      if (x.type === 'trocco') {
        if (!x.steps.length) e.push(n + '二択問題を1つ以上追加してください');
        x.steps.forEach((s, k) => { if (!s.text.trim() || !s.left.trim() || !s.right.trim()) e.push(`${n}${k + 1}問目の問題文と選択肢を入力してください`); });
        return;
      }
      if (x.type === 'kanji' || x.type === 'balloon') {
        if (!x.steps.length) e.push(n + '問題を1つ以上追加してください');
        x.steps.forEach((s, k) => {
          const bad = x.type === 'kanji' ? !s.answers.split(/[\/／\n]/).some((t) => t.trim()) : (String(s.value).trim() === '' || !(+s.value >= 0 && +s.value <= 100));
          if (!s.text.trim() || bad) e.push(`${n}${k + 1}問目の問題文と${x.type === 'kanji' ? '正解' : '正解（0〜100）'}を入力してください`);
        });
        return;
      }
      if (!x.text.trim()) e.push(n + (x.type === 'bomber' ? 'お題が空です' : '問題文が空です'));
      if (x.type === 'bomber') {
        const lines = x.answers.split('\n').filter((l) => l.split(/[\/／]/).some((s) => s.trim()));
        if (lines.length < 3) e.push(n + '答えを3つ以上入力してください（1行に1つ）');
      } else if (x.type === 'choice') {
        if (x.choices.filter((c) => c.trim()).length < 2) e.push(n + '選択肢を2つ以上入力してください');
        else if (!(x.choices[x.correct] || '').trim()) e.push(n + '正解に選んだ選択肢が空です');
      } else if (!x.answers.split(/[\/／\n]/).some((s) => s.trim())) e.push(n + '正解を入力してください');
    });
    return e;
  }

  // ---------- 画面: ホーム・作問 ----------
  function vHome() {
    const rp = ls.get('ql-player');
    const rh = ls.get('ql-host');
    return `<header class="brand"><div class="logo">クイズ<span>リーグ</span></div><p class="sub">みんなで解いて、ランキングで勝負</p></header>
<section class="panel"><h2>ひとりで試す（デモプレイ）</h2>
  <p class="mute">CPUと一緒に、準備なしですぐ遊べます。</p>
  <div class="row">
    <button class="btn" data-act="demo" data-g="quiz">クイズ</button>
    <button class="btn" data-act="demo" data-g="bomber">ファイブボンバー</button>
    <button class="btn" data-act="demo" data-g="trocco">トロッコ アドベンチャー</button>
    <button class="btn" data-act="demo" data-g="kanji">ファイブツアーズ（漢字）</button>
    <button class="btn" data-act="demo" data-g="balloon">パーセントバルーン</button>
    <button class="btn gold" data-act="demo" data-g="full">フルコース</button>
  </div>
</section>
<section class="panel"><h2>参加する</h2>
  <div><label for="code">ルームコード（4桁）</label><input id="code" type="text" inputmode="numeric" pattern="[0-9]*" maxlength="4" autocomplete="off" value="${esc(rp ? rp.code : '')}"></div>
  <div><label for="nick">ニックネーム</label><input id="nick" type="text" maxlength="12" autocomplete="nickname" value="${esc(rp ? rp.name : '')}"></div>
  <button class="btn gold big" data-act="join">参加する</button>
  ${rp ? `<button class="btn" data-act="rejoin">さっきのルーム（${esc(rp.code)}）に戻る</button>` : ''}
</section>
<section class="panel"><h2>ホストになる</h2>
  <p class="mute">ステージを並べて出題します。画面を大きなモニターやプロジェクターに映すのがおすすめです。</p>
  <button class="btn big" data-act="quizzes">問題を作る・出題する</button>
  ${rh ? `<button class="btn" data-act="resumeHost">ホスト画面に戻る（${esc(rh.code)}）</button>` : ''}
</section>`;
  }

  function vQuizzes() {
    const list = S.quizzes.map((q) => `<li><div class="t">${esc(q.title)}<small>${q.questions.length}ステージ</small></div>
  <button class="btn gold" data-act="hostQuiz" data-id="${esc(q.id)}">出題する</button>
  <button class="btn" data-act="editQuiz" data-id="${esc(q.id)}">編集</button>
  <button class="btn danger" data-act="delQuiz" data-id="${esc(q.id)}">${S.delArm === q.id ? '本当に削除' : '削除'}</button></li>`).join('');
    return `<div class="bar"><button class="ghost" data-act="home">← 戻る</button><span class="chip">問題セット</span></div>
${S.quizzes.length ? `<ul class="qlist">${list}</ul>` : '<div class="panel"><p class="mute">まだ問題セットがありません。サンプルを追加して試すか、新しく作ってください。</p></div>'}
<div class="row"><button class="btn gold" data-act="newQuiz">＋ 新しく作る</button><button class="btn" data-act="addSample">サンプルを追加</button></div>
<p class="hint">問題セットはこの端末のブラウザに保存されます。</p>`;
  }

  const limitSelect = (q, i) => `<label for="l${i}">${q.type === 'trocco' ? '1問あたり' : '制限時間'} <select id="l${i}" data-f="limit" data-qi="${i}">${LIMITS[q.type].map((s) => `<option value="${s}" ${q.limit === s ? 'selected' : ''}>${s}秒</option>`).join('')}</select></label>`;
  const multBox = (q, i) => `<label for="m${i}"><input id="m${i}" type="checkbox" data-f="mult" data-qi="${i}" ${q.mult > 1 ? 'checked' : ''}>ボーナス（得点×2）</label>`;

  function vQuestionEditor(q, i) {
    const n = S.draft.questions.length;
    let body;
    if (q.type === 'choice') {
      body = `<div><label for="t${i}">問題文</label><textarea id="t${i}" data-f="text" data-qi="${i}" maxlength="200">${esc(q.text)}</textarea></div>
<div class="opts">${[0, 1, 2, 3].map((c) => `<div class="opt c${c}"><input type="radio" name="cor${i}" data-f="correct" data-qi="${i}" data-ci="${c}" ${q.correct === c ? 'checked' : ''} aria-label="${LETTERS[c]}を正解にする"><span class="L">${LETTERS[c]}</span><input type="text" data-f="choice" data-qi="${i}" data-ci="${c}" value="${esc(q.choices[c])}" placeholder="選択肢${LETTERS[c]}" maxlength="60" aria-label="選択肢${LETTERS[c]}"></div>`).join('')}</div>
<p class="hint">左の丸が正解です。空欄の選択肢は出題されません。</p>`;
    } else if (q.type === 'text') {
      body = `<div><label for="t${i}">問題文</label><textarea id="t${i}" data-f="text" data-qi="${i}" maxlength="200">${esc(q.text)}</textarea></div>
<div><label for="a${i}">正解（別解は / で区切る）</label><input id="a${i}" type="text" data-f="answers" data-qi="${i}" value="${esc(q.answers)}" placeholder="例：365/365日" maxlength="200"></div>
<p class="hint">ひらがな・カタカナ、全角・半角、大文字・小文字、空白の違いは同じ扱いになります。</p>`;
    } else if (q.type === 'bomber') {
      body = `<p class="hint">個人戦：答えが複数あるお題に、全員が同時に自分のペースで答えます。必要数を言えたらクリア。時間切れで爆発（言えた分だけ得点）。</p>
<div><label for="t${i}">お題</label><textarea id="t${i}" data-f="text" data-qi="${i}" maxlength="120" placeholder="例：虹の色を答えよ">${esc(q.text)}</textarea></div>
<div><label for="a${i}">答えの一覧（1行に1つ、別解は / で区切る）</label><textarea id="a${i}" data-f="answers" data-qi="${i}" rows="6" placeholder="赤/あか/レッド&#10;橙/だいだい/オレンジ&#10;黄/きいろ/イエロー">${esc(q.answers)}</textarea></div>
<div class="meta"><label for="n${i}">クリアに必要な正解数 <select id="n${i}" data-f="need" data-qi="${i}">${[3, 4, 5, 6, 7, 8, 9, 10].map((s) => `<option value="${s}" ${q.need === s ? 'selected' : ''}>${s}個</option>`).join('')}</select></label></div>`;
    } else if (q.type === 'trocco') {
      body = `<p class="hint">個人戦：全員が自分のトロッコに乗って進みます。分かれ道で左右を選び、間違えた人はその場で脱線して観戦になります。正解を左右ばらばらにしておくのがおすすめです。</p>
<div><label for="t${i}">タイトル</label><input id="t${i}" type="text" data-f="text" data-qi="${i}" value="${esc(q.text)}" maxlength="40"></div>
<div class="steps">${q.steps.map((s, k) => `<div class="step">
  <div class="top"><span class="qn">${k + 1}問目</span><button class="btn danger" data-act="rmStep" data-qi="${i}" data-si="${k}" ${q.steps.length <= 1 ? 'disabled' : ''}>削除</button></div>
  <input type="text" data-f="stext" data-qi="${i}" data-si="${k}" value="${esc(s.text)}" placeholder="問題文" maxlength="120" aria-label="${k + 1}問目の問題文">
  <div class="pair">
    <label><input type="radio" name="sc${i}_${k}" data-f="scorrect" data-qi="${i}" data-si="${k}" data-ci="0" ${s.correct === 0 ? 'checked' : ''} aria-label="左を正解にする"><input type="text" data-f="sleft" data-qi="${i}" data-si="${k}" value="${esc(s.left)}" placeholder="左の選択肢" maxlength="40" aria-label="左の選択肢"></label>
    <label><input type="radio" name="sc${i}_${k}" data-f="scorrect" data-qi="${i}" data-si="${k}" data-ci="1" ${s.correct === 1 ? 'checked' : ''} aria-label="右を正解にする"><input type="text" data-f="sright" data-qi="${i}" data-si="${k}" value="${esc(s.right)}" placeholder="右の選択肢" maxlength="40" aria-label="右の選択肢"></label>
  </div></div>`).join('')}</div>
<button class="btn" data-act="addStep" data-qi="${i}" ${q.steps.length >= 5 ? 'disabled' : ''}>＋ 二択問題を追加</button>`;
    } else if (q.type === 'kanji') {
      body = `<p class="hint">チーム戦：参加者から5人のチームを選び、順番に1問ずつ答えます（読み・書き取りどちらも可）。間違えた人は交代して退場し、次の人が同じ問題に挑戦。全員ミスか全問正解で終了です。</p>
<div><label for="t${i}">タイトル</label><input id="t${i}" type="text" data-f="text" data-qi="${i}" value="${esc(q.text)}" maxlength="40"></div>
<div class="steps">${q.steps.map((s, k) => `<div class="step">
  <div class="top"><span class="qn">${k + 1}問目</span><button class="btn danger" data-act="rmStep" data-qi="${i}" data-si="${k}" ${q.steps.length <= 1 ? 'disabled' : ''}>削除</button></div>
  <input type="text" data-f="stext" data-qi="${i}" data-si="${k}" value="${esc(s.text)}" placeholder="例：「憂鬱」の読みは？ ／ 漢字で書け：「かんぺき」" maxlength="120" aria-label="${k + 1}問目の問題文">
  <input type="text" data-f="sans" data-qi="${i}" data-si="${k}" value="${esc(s.answers)}" placeholder="正解（別解は / で区切る）例：ゆううつ" maxlength="100" aria-label="${k + 1}問目の正解">
</div>`).join('')}</div>
<button class="btn" data-act="addStep" data-qi="${i}" ${q.steps.length >= 5 ? 'disabled' : ''}>＋ 問題を追加</button>`;
    } else {
      body = `<p class="hint">みんなで同じ気球に乗り、％を予想します。予想の中央値が正解からずれた分（1％につき1個）だけ風船が割れて、気球が下がります。ぴったりなら風船が10個増えます。</p>
<div><label for="t${i}">タイトル</label><input id="t${i}" type="text" data-f="text" data-qi="${i}" value="${esc(q.text)}" maxlength="40"></div>
<div class="steps">${q.steps.map((s, k) => `<div class="step">
  <div class="top"><span class="qn">${k + 1}問目</span><button class="btn danger" data-act="rmStep" data-qi="${i}" data-si="${k}" ${q.steps.length <= 1 ? 'disabled' : ''}>削除</button></div>
  <input type="text" data-f="stext" data-qi="${i}" data-si="${k}" value="${esc(s.text)}" placeholder="例：日本の国土のうち、森林が占める割合は？" maxlength="120" aria-label="${k + 1}問目の問題文">
  <label class="inline">正解 <input type="number" min="0" max="100" inputmode="numeric" data-f="sval" data-qi="${i}" data-si="${k}" value="${esc(s.value)}" aria-label="${k + 1}問目の正解（％）"> ％</label>
</div>`).join('')}</div>
<button class="btn" data-act="addStep" data-qi="${i}" ${q.steps.length >= 5 ? 'disabled' : ''}>＋ 問題を追加</button>`;
    }
    const seg = q.type === 'choice' || q.type === 'text'
      ? `<div class="seg" role="group" aria-label="問題の形式"><button type="button" data-act="setType" data-qi="${i}" data-t="choice" aria-pressed="${q.type === 'choice'}">4択</button><button type="button" data-act="setType" data-qi="${i}" data-t="text" aria-pressed="${q.type === 'text'}">入力</button></div>`
      : `<span class="chip">${TYPE_LABEL[q.type]}</span>`;
    return `<section class="qcard">
  <div class="top"><span class="qn">Q${i + 1}</span>${seg}
    <button class="btn" data-act="up" data-qi="${i}" ${i === 0 ? 'disabled' : ''} aria-label="上へ">↑</button>
    <button class="btn" data-act="down" data-qi="${i}" ${i === n - 1 ? 'disabled' : ''} aria-label="下へ">↓</button>
    <button class="btn danger" data-act="rmq" data-qi="${i}">削除</button></div>
  ${body}
  <div class="meta">${limitSelect(q, i)}${multBox(q, i)}</div>
</section>`;
  }

  function vEdit() {
    const d = S.draft;
    return `<div class="bar"><button class="ghost" data-act="backQuizzes">← 問題セット一覧</button><span class="chip">問題を作る</span></div>
<section class="panel"><label for="title">セットのタイトル</label><input id="title" type="text" data-f="title" value="${esc(d.title)}" maxlength="40" placeholder="例：忘年会クイズ"></section>
${d.questions.map(vQuestionEditor).join('')}
<section class="panel"><h3>ステージを追加</h3><div class="row">
  <button class="btn" data-act="addq" data-t="choice">＋ 4択</button>
  <button class="btn" data-act="addq" data-t="text">＋ 入力</button>
  <button class="btn" data-act="addq" data-t="bomber">＋ ファイブボンバー</button>
  <button class="btn" data-act="addq" data-t="trocco">＋ トロッコ</button>
  <button class="btn" data-act="addq" data-t="kanji">＋ 漢字（ツアーズ）</button>
  <button class="btn" data-act="addq" data-t="balloon">＋ パーセントバルーン</button></div></section>
<section class="panel"><h3>ランダムで問題を追加</h3>
  <p class="hint">用意された問題の中から、毎回ちがう組み合わせで自動で作ります（計算問題は毎回新しく作ります）。</p>
  <div class="row"><select id="rtype" aria-label="種類">
    <option value="choice">4択クイズ（3問）</option><option value="text">入力クイズ（計算問題つき・3問）</option><option value="bomber">ファイブボンバー</option>
    <option value="trocco">トロッコアドベンチャー</option><option value="kanji">ファイブツアーズ（漢字）</option><option value="balloon">パーセントバルーン</option></select>
  <button class="btn gold" data-act="randomAdd">ランダムで追加</button></div>
  ${S.ai ? '<div><label for="aitopic">AIで作る（テーマを入力。上で選んだ種類で作ります）</label><input id="aitopic" type="text" maxlength="60" placeholder="例：日本の歴史、理科、スポーツ"></div><button class="btn" data-act="aiAdd">AIで作って追加</button>' : ''}
</section>
<div class="row sticky"><button class="btn" data-act="save">保存</button><button class="btn gold" data-act="saveHost">保存して出題する</button></div>`;
  }

  // ---------- 画面: ゲームの部品 ----------
  const rankOf = (board, t) => 1 + board.filter((b) => b.total > t).length;
  function lbHTML(board, n, meId) {
    return `<ol class="lb">${board.slice(0, n).map((p) => `<li class="${p.id === meId ? 'me' : ''}"><span class="rk">${rankOf(board, p.total)}</span><span class="nm">${esc(p.name)}</span><span class="pt">${p.total}点${p.last && p.last.pts > 0 ? `<span class="gain">+${p.last.pts}</span>` : ''}</span></li>`).join('')}</ol>`;
  }
  function podiumHTML(board) {
    const slot = (i, cls) => {
      const p = board[i];
      return p ? `<div class="pod ${cls}"><span class="r">${rankOf(board, p.total)}</span><span class="n">${esc(p.name)}</span><span class="s">${p.total}点</span></div>` : '<div></div>';
    };
    return `<div class="podium">${slot(1, 'p2')}${slot(0, 'p1')}${slot(2, 'p3')}</div>`;
  }
  function qHead(v, timer) {
    const q = v.question;
    const lab = q.type === 'choice' || q.type === 'text' ? '' : TYPE_LABEL[q.type];
    const sub = STEPPED.includes(q.type) ? `<small> ${q.step + 1}/${q.steps}問目</small>` : '';
    return `<div class="qhead"><span class="qn">Q${v.qIndex + 1}<small>/${v.total}</small></span>${lab ? `<span class="badge stage">${lab}${sub}</span>` : ''}${q.mult > 1 ? `<span class="badge">ボーナス ×${q.mult}</span>` : ''}${timer ? '<span class="tleft" id="tleft"></span>' : ''}</div>`;
  }
  function choicesStatic(q, rightIdx) {
    return `<div class="chs">${q.choices.map((c, i) => `<div class="ch c${i} ${rightIdx !== null && rightIdx !== i ? 'dim' : ''} ${rightIdx === i ? 'right' : ''}"><span class="tag">${LETTERS[i]}</span><span class="lab">${esc(c)}</span></div>`).join('')}</div>`;
  }
  function distHTML(v) {
    const r = v.reveal;
    if (!r.dist) return `<p class="center mute">${r.nAns}人が回答、${r.nCorrect}人が正解</p>`;
    const max = Math.max(1, ...r.dist);
    return `<div class="dist">${r.dist.map((n, i) => `<div class="d c${i} ${r.correct === i ? 'right' : ''}"><span class="L">${LETTERS[i]}</span><span class="track"><i style="width:${Math.round((n / max) * 100)}%"></i></span><span class="n">${n}</span></div>`).join('')}</div>`;
  }
  const BOMB_SVG = '<svg class="bomb" viewBox="0 0 120 120" aria-hidden="true"><circle cx="58" cy="72" r="38" fill="#12172e" stroke="#5b6bb5" stroke-width="3"/><circle cx="45" cy="58" r="8" fill="#fff" opacity=".18"/><rect x="50" y="26" width="16" height="12" rx="3" fill="#7b86b6"/><path d="M58 26 C58 14 74 14 80 6" stroke="#c9b27a" fill="none" stroke-width="4"/><circle class="spark" cx="80" cy="6" r="6" fill="#ffc21a"/></svg>';
  const fit = (t, w, max) => Math.max(9, Math.min(max, Math.floor(w / Math.max(1, String(t).length))));
  const dotsHTML = (list, n) => `<ol class="dots" aria-label="進行">${Array.from({ length: n }, (_, i) => `<li class="${list[i] ? (list[i].ok ? 'ok' : 'ng') : ''}">${list[i] ? (list[i].ok ? '○' : '×') : i + 1}</li>`).join('')}</ol>`;

  // ---- ファイブボンバー(個人戦) ----
  function bomberLive(v) {
    const q = v.question;
    if (S.mode === 'host') {
      return `<ul class="prog">${q.progress.map((p) => `<li class="${p.done ? 'done' : ''}"><span class="nm">${esc(p.name)}</span><span class="pips">${Array.from({ length: q.need }, (_, i) => `<i class="${i < p.n ? 'on' : ''}"></i>`).join('')}</span><b>${p.n}/${q.need}</b></li>`).join('')}</ul>`;
    }
    const b = v.me && v.me.bomb;
    const found = b ? b.found : [];
    return `<div class="slots">${Array.from({ length: q.need }, (_, i) => (found[i]
      ? `<div class="slot on"><span><b>${esc(found[i].show)}</b></span></div>`
      : `<div class="slot">${i + 1}</div>`)).join('')}</div>
${b && b.wrongs.length ? `<ul class="wrongs" aria-label="ちがった答え">${b.wrongs.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>` : ''}
${b && b.done ? '<p class="boom good sm">クリア！ ほかの人を待っています</p>' : ''}`;
  }
  function bomberResult(v) {
    const r = v.reveal;
    const mine = new Set(v.me && v.me.bomb ? v.me.bomb.found.map((f) => f.idx) : []);
    return `<div class="boom ${r.clearedN ? 'good' : 'bad'}">${r.clearedN ? 'CLEAR!' : 'BOOM!'}</div>
<p class="center"><b class="goldtxt">${r.clearedN}</b> / ${r.players}人がクリア（${r.need}個で成功）</p>
<h3>答えの一覧${S.mode === 'host' ? '（言えた人数）' : '（✓はあなたが言えた答え）'}</h3>
<div class="missed">${r.answers.map((a, i) => `<span class="${mine.has(i) ? 'got' : ''}">${mine.has(i) ? '✓ ' : ''}${esc(a.show)}${S.mode === 'host' ? `<small>${a.n}人</small>` : ''}</span>`).join('')}</div>`;
  }

  // ---- トロッコアドベンチャー(個人戦・乗っている視点) ----
  // o = { go: 0|1|null(進む側), ok: 正誤, mark: 0|1|null(正解の側) }
  function povSVG(q, o) {
    const hasMark = o.mark === 0 || o.mark === 1;
    const sign = (side, x) => {
      const t = q.choices[side];
      const cls = hasMark ? (o.mark === side ? ' ok' : ' ng') : '';
      const col = side === 0 ? '#2f7bf0' : '#e5384f';
      const cx = x + 90;
      return `<g class="sign${cls}"><text x="${cx}" y="44" text-anchor="middle" font-size="15" font-weight="900" fill="#a9b8ee" font-family="sans-serif">${side ? '右' : '左'}</text>
<rect x="${x}" y="52" width="180" height="56" rx="10" fill="${col}" stroke="#fff" stroke-width="3"/>
<text x="${cx}" y="87" text-anchor="middle" font-size="${fit(t, 160, 20)}" font-weight="900" fill="#fff" font-family="sans-serif">${esc(t)}</text>
<line x1="${cx}" y1="108" x2="${cx}" y2="150" stroke="#8aa0ff" stroke-width="5"/></g>`;
    };
    const hw = (y) => 14 + (y - 200) * 0.65;
    let sl = '';
    for (let y = 338; y > 204; y -= Math.max(7, (y - 196) * 0.17)) {
      const w = hw(y) * 1.28;
      sl += `<line x1="${300 - w}" y1="${y}" x2="${300 + w}" y2="${y}" stroke="#7a5a30" stroke-width="${2 + (y - 200) / 18}"/>`;
    }
    const branch = (sx) => {
      const A = [[300 + sx * 14, 200], [300 + sx * 166, 138]];
      const B = [[300, 200], [300 + sx * 150, 138]];
      let h = `<line x1="${A[0][0]}" y1="${A[0][1]}" x2="${A[1][0]}" y2="${A[1][1]}" stroke="#c9d2ff" stroke-width="5"/><line x1="${B[0][0]}" y1="${B[0][1]}" x2="${B[1][0]}" y2="${B[1][1]}" stroke="#c9d2ff" stroke-width="5"/>`;
      [0.18, 0.4, 0.62, 0.82].forEach((t) => {
        const ax = A[0][0] + (A[1][0] - A[0][0]) * t; const ay = A[0][1] + (A[1][1] - A[0][1]) * t;
        const bx = B[0][0] + (B[1][0] - B[0][0]) * t; const by = B[0][1] + (B[1][1] - B[0][1]) * t;
        h += `<line x1="${ax - sx * 5}" y1="${ay}" x2="${bx + sx * 5}" y2="${by}" stroke="#7a5a30" stroke-width="${4 - t * 2.4}"/>`;
      });
      if (hasMark && o.mark !== (sx < 0 ? 0 : 1)) {
        const ex = 300 + sx * 158;
        h += `<path d="M${ex - 14} 120 L${ex + 14} 150 M${ex + 14} 120 L${ex - 14} 150" stroke="#ff5a6e" stroke-width="7" stroke-linecap="round"/>`;
      }
      return h;
    };
    const cls = ['pov'];
    if (o.go === 0 || o.go === 1) cls.push('go' + o.go, o.ok ? 'safe' : 'derail');
    return `<div class="povbox"><svg class="${cls.join(' ')}" viewBox="0 0 600 340" role="img" aria-label="トロッコの視点。左右の分かれ道">
<defs><linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#050a26"/><stop offset="1" stop-color="#27409e"/></linearGradient></defs>
<g class="world"><rect x="-200" y="-100" width="1000" height="232" fill="url(#sky)"/><rect x="-200" y="130" width="1000" height="300" fill="#121a45"/>
<path d="M-40 132 L60 96 L130 126 L210 88 L300 128 L390 92 L470 124 L540 98 L640 132Z" fill="#0c1438"/>
${sl}<line x1="195" y1="340" x2="286" y2="200" stroke="#c9d2ff" stroke-width="7"/><line x1="405" y1="340" x2="314" y2="200" stroke="#c9d2ff" stroke-width="7"/>
${branch(-1)}${branch(1)}${sign(0, 12)}${sign(1, 408)}</g>
<path d="M0 340 L0 306 Q300 272 600 306 L600 340Z" fill="#1a2250" stroke="#ffc21a" stroke-width="4"/>
<text class="msg good" x="300" y="236" text-anchor="middle" font-size="58" font-weight="900" fill="#ffc21a" font-family="sans-serif">SAFE!</text>
<text class="msg bad" x="300" y="236" text-anchor="middle" font-size="58" font-weight="900" fill="#ff5a6e" font-family="sans-serif">脱線！</text></svg></div>`;
  }
  // 左右の選択ボタン/表示。mode: pick(参加者) | chosen(選択後) | host(ホストの途中経過) | result(答え合わせ)
  function duelHTML(q, mode, x) {
    const cc = ['c1', 'c0'];
    return `<div class="duel">${[0, 1].map((i) => {
      const label = `<span class="lab">${i ? '右' : '左'}：${esc(q.choices[i])}</span>`;
      if (mode === 'pick') return `<button class="side live ${cc[i]}" data-act="pick" data-i="${i}">${label}</button>`;
      if (mode === 'chosen') return `<div class="side ${cc[i]} ${x.mine === i ? 'pick' : 'dim'}">${label}</div>`;
      const cnt = mode === 'result' ? [x.l, x.r][i] : [q.votes.l, q.votes.r][i];
      const cls = mode === 'result' ? (x.correct === i ? 'right' : 'dim') : '';
      return `<div class="side ${cc[i]} ${cls}">${label}<span class="cnt" id="${i ? 'vr' : 'vl'}">${cnt}</span><span class="vbar"><i id="${i ? 'br' : 'bl'}"></i></span></div>`;
    }).join('')}</div>`;
  }
  const survHTML = (results, n) => `<ol class="dots wide" aria-label="生き残り">${Array.from({ length: n }, (_, i) => `<li class="${results[i] ? 'ok' : ''}">${results[i] ? results[i].n + '人' : i + 1}</li>`).join('')}</ol>`;
  const histDots = (tr, n) => dotsHTML(((tr && tr.hist) || []).map((ok) => ({ ok })), n);
  function troccoResultHost(v) {
    const r = v.reveal;
    const q = v.question;
    return `${povSVG(q, { mark: r.correct })}
<div class="ans"><span class="mute">正解</span><b>${esc(r.show)}</b></div>${duelHTML(q, 'result', r)}
<p class="center">セーフ <b class="goldtxt">${r.survived}</b>人 ／ 脱線 <b class="goldtxt">${r.derailed}</b>人（乗車 ${r.riders}人）</p>
<h3>生き残り</h3>${survHTML(r.results, r.steps)}`;
  }
  function troccoResultPlayer(v) {
    const r = v.reveal;
    const q = v.question;
    const tr = v.me && v.me.tr;
    const rode = !!tr && tr.hist.length === r.step + 1;
    const good = rode && tr.hist[r.step];
    const msg = !rode ? '観戦中' : good ? (r.cleared ? 'ゴール！ 全問クリア！' : 'セーフ！ 次の分かれ道へ') : '脱線！ ここまで';
    return `${rode ? povSVG(q, { go: v.me.v, ok: good, mark: r.correct }) : povSVG(q, { mark: r.correct })}
<p class="boom ${!rode ? '' : good ? 'good' : 'bad'} sm">${msg}</p>
<div class="ans"><span class="mute">正解</span><b>${esc(r.show)}</b></div>
<p class="center">セーフ <b class="goldtxt">${r.survived}</b>人 ／ 乗車 ${r.riders}人</p>${histDots(tr, r.steps)}`;
  }

  // ---- ファイブツアーズ(漢字・5人チーム) ----
  const solvedDots = (n, steps) => dotsHTML(Array.from({ length: n }, () => ({ ok: true })), steps);
  function teamHTML(team, turnPid, meId) {
    return `<ul class="team">${team.map((t, i) => `<li class="${t.out ? 'out' : ''} ${t.pid === turnPid ? 'now' : ''} ${t.pid === meId ? 'me' : ''}"><span class="no">${i + 1}</span><span class="nm">${esc(t.name)}</span><span class="st">${t.out ? '交代' : t.pid === turnPid ? '挑戦中' : '待機'}</span></li>`).join('')}</ul>`;
  }
  const missesHTML = (q) => (q.misses.length ? `<ul class="wrongs" aria-label="この問題のミス">${q.misses.map((m) => `<li>${esc(m.name)}：${m.text === null ? '時間切れ' : esc(m.text)}</li>`).join('')}</ul>` : '');
  function kanjiResult(v) {
    const r = v.reveal;
    const msg = r.cleared ? '全問クリア！' : r.ok ? '正解！' : r.retry ? `不正解… ${esc(r.turnName)}さんは交代！` : '全員ミス… ここで終了';
    return `${solvedDots(r.solved, r.steps)}<p class="boom ${r.ok ? 'good' : 'bad'} sm">${msg}</p>
<p class="center">挑戦者：<b>${esc(r.turnName)}</b>${r.given !== null ? `　回答：「${esc(r.given)}」` : '　（時間切れ）'}</p>
${r.show !== null ? `<div class="ans"><span class="mute">正解</span><b>${esc(r.show)}</b></div>` : `<p class="center turn">次は <b>${esc(r.nextName)}</b> さんが同じ問題に挑戦！</p>`}
${teamHTML(r.team, null, S.pid)}`;
  }

  // ---- パーセントバルーン(気球に乗って) ----
  const RIDE_PTS = (() => {
    const pts = [];
    for (let j = -9; j <= 9; j++) for (let i = -11; i <= 11; i++) {
      const x = (i + (j & 1 ? 0.5 : 0)) * 17;
      const y = j * 14.7;
      pts.push({ x, y, d: Math.hypot(x, y * 1.15) });
    }
    return pts.sort((a, b) => a.d - b.d).slice(0, 170);
  })();
  function rideSVG(before, after) {
    const N = Math.max(before, after);
    const sink = (n) => Math.round((1 - Math.max(0, Math.min(100, n)) / 100) * 70);
    let bl = '';
    let bottom = 0;
    for (let k = 0; k < N; k++) {
      const p = RIDE_PTS[k];
      const st = k < Math.min(before, after) ? '' : k < before ? ' pop' : ' new';
      if (k < Math.min(before, after) && 118 + p.y > bottom) bottom = 118 + p.y;
      bl += `<circle class="rb rb${k % 4}${st}" style="--d:${((k * 37) % 60) / 100}s" cx="${(200 + p.x).toFixed(1)}" cy="${(118 + p.y).toFixed(1)}" r="8.6"/>`;
    }
    bottom = bottom || 150;
    const top = 268;
    let strings = '';
    [-40, -20, 0, 20, 40].forEach((dx) => { strings += `<line x1="${200 + dx}" y1="${bottom}" x2="${200 + dx * 0.45}" y2="${top}" stroke="#c9b27a" stroke-width="1.4"/>`; });
    const crash = after <= 0;
    return `<svg class="ride" viewBox="0 0 400 400" role="img" aria-label="気球に乗っています。風船 ${after}個">
<defs><linearGradient id="rsky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#1b3fbf"/><stop offset="1" stop-color="#7fa6ff"/></linearGradient></defs>
<rect width="400" height="400" fill="url(#rsky)"/><circle cx="70" cy="300" r="26" fill="#fff" opacity=".16"/><circle cx="105" cy="308" r="32" fill="#fff" opacity=".16"/><circle cx="330" cy="250" r="24" fill="#fff" opacity=".14"/><circle cx="362" cy="258" r="30" fill="#fff" opacity=".14"/>
<path d="M0 382 Q90 350 200 372 T400 366 L400 400 L0 400Z" fill="#1c6b46"/>
<g class="rig" style="--from:${sink(before)}px;--to:${sink(after)}px">${strings}${bl}
<rect x="172" y="${top}" width="56" height="34" rx="4" fill="#b07a3c" stroke="#5b3a14" stroke-width="3"/><path d="M172 ${top + 12} H228 M172 ${top + 24} H228" stroke="#5b3a14" stroke-width="2" opacity=".6"/>
<circle cx="186" cy="${top - 2}" r="7" fill="#f2c9a0"/><circle cx="200" cy="${top - 4}" r="7" fill="#e8b88a"/><circle cx="214" cy="${top - 2}" r="7" fill="#f2c9a0"/></g>
${crash ? '<text x="200" y="210" text-anchor="middle" font-size="40" font-weight="900" fill="#ff5a6e" font-family="sans-serif">墜落…</text>' : ''}</svg>`;
  }
  function balloonResult(v) {
    const r = v.reveal;
    const msg = r.derailed ? '風船がなくなった…' : r.median === null ? '誰も答えなかった… 風船が30個割れた' : r.exact ? 'ぴったり！ 風船が10個増える！' : `ずれは${r.err}％ → 風船が${r.popped}個割れた`;
    return `<div class="ans"><span class="mute">正解</span><b>${r.truth}％</b></div>
<p class="center">みんなの予想（中央値）：<b>${r.median === null ? '-' : r.median + '％'}</b></p>
<p class="boom ${r.derailed ? 'bad' : 'good'} sm">${msg}</p>${rideSVG(r.before, r.after)}
<p class="center">のこり <b class="goldtxt">${r.after}</b>個${r.cleared ? '　無事に着陸！' : ''}</p>
${r.guesses.length ? `<h3>予想が近かった順</h3><ol class="lb">${r.guesses.map((g, i) => `<li><span class="rk">${i + 1}</span><span class="nm">${esc(g.name)}</span><span class="pt">${g.v}％<span class="gain">${g.err === 0 ? 'ぴったり' : '±' + g.err}</span></span></li>`).join('')}</ol>` : ''}`;
  }

  const hostBar = () => `<div class="bar"><span class="chip">ホスト</span><span class="code-s">コード ${esc(S.v.code)}</span><button class="ghost" data-act="closeRoom">${S.armClose ? '本当に終了する' : 'ルームを終了'}</button></div>`;
  const playBar = () => `<div class="bar"><span class="chip">${esc(S.name)}</span>${S.v.auto ? '<span class="chip">デモ</span>' : `<span class="code-s">コード ${esc(S.v.code)}</span>`}<button class="ghost" data-act="leave">${S.v.auto ? 'やめる' : '退出'}</button></div>`;
  const chipsHTML = (v) => `<ul class="chips">${v.players.map((p) => `<li>${esc(p.name)}${p.bot ? '<span class="cpu">CPU</span>' : ''}</li>`).join('')}</ul>`;
  const nextLabel = (v) => (v.reveal.more ? '次の問題へ' : v.qIndex + 1 >= v.total ? '最終結果へ' : '次のステージへ');
  const answerBox = (ph) => `<div class="answer-row live"><input id="ans" type="text" maxlength="60" autocomplete="off" placeholder="${ph || '答えを入力'}" aria-label="答え"><button class="btn gold" data-act="sendText">答える</button></div>`;
  const bombRow = (q, cls) => `<div class="bombrow"><div class="bombwrap" id="bombwrap">${BOMB_SVG}</div><h1 class="qtext${cls}">${esc(q.text)}</h1></div>`;

  // ---------- 画面: ホスト ----------
  function vHost() {
    const v = S.v;
    if (!v) return '<p class="center mute">接続中…</p>';
    const q = v.question;
    if (v.phase === 'lobby') {
      return `${hostBar()}<section class="panel lobby"><p class="mute">参加コード</p><div class="code">${esc(v.code)}</div>
<p>参加する人は、このページを開いてコードを入力してください。</p>
${v.players.length ? chipsHTML(v) : '<p class="hint">まだ誰も参加していません</p>'}
<p class="mute">${v.players.length}人が参加中　全${v.total}ステージ</p>
<button class="btn gold big" data-act="start" ${v.players.length ? '' : 'disabled'}>出題スタート</button>
<button class="btn" data-act="addbot">CPUを追加（動作確認・人数合わせ）</button></section>`;
    }
    if (v.phase === 'question') {
      const head = `${hostBar()}${qHead(v, true)}<div class="timer"><i id="bar"></i></div>`;
      if (q.type === 'bomber') {
        return `${head}${bombRow(q, '')}<p class="center mute">全員が同時に挑戦！ ${q.need}個答えるとクリア</p><div id="live">${bomberLive(v)}</div>
<div class="row"><button class="btn danger" data-act="reveal">爆発させる（終了）</button></div>`;
      }
      if (q.type === 'trocco') {
        return `${head}${povSVG(q, {})}<h1 class="qtext sm">${esc(q.text)}</h1>${duelHTML(q, 'host')}
<div class="row"><span class="chip" id="acount"></span><button class="btn gold" data-act="reveal">締め切って判定</button></div>`;
      }
      if (q.type === 'kanji') {
        return `${head}${solvedDots(q.solved, q.steps)}${teamHTML(q.team, q.turn && q.turn.pid, null)}<h1 class="qtext">${esc(q.text)}</h1>${missesHTML(q)}
<div class="row"><button class="btn" data-act="pass">時間切れにして交代</button><button class="btn gold" data-act="reveal">判定</button></div>`;
      }
      if (q.type === 'balloon') {
        return `${head}<h1 class="qtext">${esc(q.text)}</h1>
<p class="center mute">のこりの風船 <b class="goldtxt">${q.balloons}</b>個　（みんなの予想の中央値で判定）</p>${rideSVG(q.balloons, q.balloons)}
<div class="row"><span class="chip" id="acount"></span><button class="btn gold" data-act="reveal">締め切って判定</button></div>`;
      }
      return `${head}<h1 class="qtext">${esc(q.text)}</h1>
${q.type === 'choice' ? choicesStatic(q, null) : '<p class="hint center">入力式：みんなの端末に回答欄が出ています</p>'}
<div class="row"><span class="chip" id="acount"></span><button class="btn gold" data-act="reveal">締め切って答え合わせ</button></div>`;
    }
    if (v.phase === 'reveal') {
      const r = v.reveal;
      const t = `<h2 class="qtext sm">${esc(q.text)}</h2>`;
      let main;
      if (r.kind === 'bomber') main = t + bomberResult(v);
      else if (r.kind === 'trocco') main = t + troccoResultHost(v);
      else if (r.kind === 'kanji') main = t + kanjiResult(v);
      else if (r.kind === 'balloon') main = t + balloonResult(v);
      else main = `${t}<div class="ans"><span class="mute">正解</span><b>${esc(r.show)}</b></div>${distHTML(v)}`;
      return `${hostBar()}${qHead(v, false)}${main}<h3>ランキング TOP5</h3>${lbHTML(v.board, 5, null)}
<button class="btn gold big" data-act="next">${nextLabel(v)}</button>`;
    }
    return `${hostBar()}<div class="brand"><div class="logo">最終<span>結果</span></div></div>${podiumHTML(v.board)}${lbHTML(v.board, 50, null)}
<button class="btn big" data-act="closeRoom">${S.armClose ? '本当に終了する' : 'ルームを終了'}</button>`;
  }

  // ---------- 画面: 参加者 ----------
  function vPlay() {
    const v = S.v;
    if (!v) return '<p class="center mute">接続中…</p>';
    const q = v.question;
    const me = v.board.find((b) => b.id === S.pid);
    if (v.phase === 'lobby') {
      return `${playBar()}<div class="waitbox"><p class="pulse">${v.auto ? 'まもなく始まります…' : 'ホストの開始を待っています…'}</p></div>
<section class="panel"><h3>参加者 ${v.players.length}人</h3>${chipsHTML(v)}</section>`;
    }
    if (v.phase === 'question') {
      const ans = v.me && v.me.answered;
      const head = `${playBar()}${qHead(v, true)}<div class="timer"><i id="bar"></i></div>`;
      if (q.type === 'bomber') {
        const b = v.me && v.me.bomb;
        return `${head}${bombRow(q, ' sm')}<p class="center mute">あなたの爆弾！ ${q.need}個答えるとクリア（答えは何度でも）</p>
<div id="live">${bomberLive(v)}</div>${b && b.done ? '' : answerBox()}`;
      }
      if (q.type === 'trocco') {
        const tr = v.me && v.me.tr;
        const riding = !!tr && tr.alive;
        return `${head}${histDots(tr, q.steps)}${povSVG(q, {})}<h1 class="qtext sm">${esc(q.text)}</h1>
${!riding ? '<div class="waitbox"><p class="turn">脱線したので観戦中です。ほかの人の結果を待ちましょう</p></div>'
    : ans ? `${duelHTML(q, 'chosen', { mine: v.me.v })}<div class="waitbox"><p class="pulse">選びました。みんなを待っています…</p></div>`
      : `${duelHTML(q, 'pick')}<p class="hint center">あなたのトロッコです。間違えると脱線します</p>`}`;
      }
      if (q.type === 'kanji') {
        const onTeam = q.team.find((t) => t.pid === S.pid);
        const mine = q.turn && q.turn.pid === S.pid;
        let bottom;
        if (mine) bottom = ans ? '<div class="waitbox"><p class="pulse">判定中…</p></div>' : `<div class="myturn">あなたの番！ 間違えると交代です</div>${answerBox()}`;
        else if (onTeam) bottom = onTeam.out ? '<p class="turn">あなたは交代しました。チームを応援しましょう</p>' : `<p class="turn">いまは <b>${q.turn ? esc(q.turn.name) : '-'}</b> さんの番。出番を待ちましょう</p>`;
        else bottom = `<p class="turn">チーム戦です。いまは <b>${q.turn ? esc(q.turn.name) : '-'}</b> さんが挑戦中（観戦）</p>`;
        return `${head}${solvedDots(q.solved, q.steps)}${teamHTML(q.team, q.turn && q.turn.pid, S.pid)}<h1 class="qtext sm">${esc(q.text)}</h1>${missesHTML(q)}${bottom}`;
      }
      if (q.type === 'balloon') {
        return `${head}<h1 class="qtext sm">${esc(q.text)}</h1>
<p class="center mute">みんなで乗っている気球の風船 <b class="goldtxt">${q.balloons}</b>個</p>${rideSVG(q.balloons, q.balloons)}
${ans
    ? `<div class="ans"><span class="mute">あなたの予想</span><b>${v.me.v}％</b></div><div class="waitbox"><p class="pulse">みんなの予想を待っています…</p></div>`
    : '<div class="guess live"><div class="gnum"><input id="ans" type="number" min="0" max="100" inputmode="numeric" value="50" aria-label="予想（％）"><span>％</span></div><input id="rng" type="range" min="0" max="100" value="50" aria-label="スライダー"><button class="btn gold big" data-act="sendNum">この数字で答える</button></div>'}`;
      }
      let input;
      if (q.type === 'choice') {
        input = `<div class="chs">${q.choices.map((c, i) => (ans
          ? `<div class="ch c${i} ${v.me.v === i ? 'pick' : 'dim'}"><span class="tag">${LETTERS[i]}</span><span class="lab">${esc(c)}</span></div>`
          : `<button class="ch live c${i}" data-act="pick" data-i="${i}"><span class="tag">${LETTERS[i]}</span><span class="lab">${esc(c)}</span></button>`)).join('')}</div>`;
      } else if (ans) {
        input = `<div class="ans"><span class="mute">あなたの回答</span><b>${esc(v.me.v)}</b></div>`;
      } else {
        input = answerBox();
      }
      return `${head}<h1 class="qtext sm">${esc(q.text)}</h1>${input}
${ans ? '<div class="waitbox"><p class="pulse">回答しました。結果を待っています…</p></div>' : ''}`;
    }
    if (v.phase === 'reveal') {
      const r = v.reveal;
      const last = me && me.last && me.last.q === v.qIndex ? me.last : null;
      const ok = !!(last && last.ok);
      const wait = `<div class="waitbox"><p class="hint">${v.auto ? 'このあと自動で次に進みます' : 'ホストが次へ進むまでお待ちください'}</p></div>`;
      const gain = (txt) => `<p class="pts">${txt}</p>`;
      let main;
      if (r.kind === 'bomber') {
        const n = v.me && v.me.bomb ? v.me.bomb.found.length : 0;
        main = `${bomberResult(v)}${gain(`あなたは${n}個 → ${last ? last.pts : 0}点`)}`;
      } else if (r.kind === 'trocco') {
        main = `${troccoResultPlayer(v)}${gain(last && last.pts > 0 ? `+${last.pts}点` : '')}`;
      } else if (r.kind === 'kanji') {
        main = `${kanjiResult(v)}${gain(last && last.pts > 0 ? `あなたの獲得 +${last.pts}点` : '')}`;
      } else if (r.kind === 'balloon') {
        main = `${balloonResult(v)}${gain(v.me && v.me.answered ? `あなたの予想 ${v.me.v}％ → +${last ? last.pts : 0}点` : '未回答')}`;
      } else {
        const note = !last ? '' : ok ? `+${last.pts}点` : last.answered ? '不正解' : '未回答';
        main = `<div class="verdict ${ok ? 'ok' : 'ng'}">${ok ? '○' : '×'}</div>${gain(note)}<div class="ans"><span class="mute">正解</span><b>${esc(r.show)}</b></div>`;
      }
      return `${playBar()}${qHead(v, false)}${main}
${me ? `<p class="center">現在 <b>${rankOf(v.board, me.total)}位</b> / ${v.board.length}人（${me.total}点）</p>` : ''}
<h3>ランキング TOP5</h3>${lbHTML(v.board, 5, S.pid)}${wait}`;
    }
    return `${playBar()}<div class="bigrank"><span class="mute">あなたの順位</span><b>${me ? rankOf(v.board, me.total) : '-'}位</b><p>${me ? me.total : 0}点 ／ ${v.board.length}人中</p></div>
${podiumHTML(v.board)}${lbHTML(v.board, 50, S.pid)}
<button class="btn big" data-act="leave">トップへ戻る</button>`;
  }

  function view() {
    switch (S.mode) {
      case 'quizzes': return vQuizzes();
      case 'edit': return vEdit();
      case 'host': return vHost();
      case 'play': return vPlay();
      default: return vHome();
    }
  }

  // 入力欄を消さないため、画面の「内容が変わったとき」だけ描き直す。
  // 変化が頻繁な部分(#live)は、その中身だけを差し替える。
  function keyOf() {
    const v = S.v;
    const m = S.mode;
    if (m !== 'host' && m !== 'play') return [m + ':' + S.editRev + ':' + S.quizzes.map((q) => q.id + q.updatedAt).join() + ':' + S.delArm, ''];
    if (!v) return [m + ':wait', ''];
    const arm = S.armClose ? '!' : '';
    if (v.phase === 'lobby') return [m + ':lobby:' + v.players.map((x) => x.id + x.name).join('|') + arm, ''];
    if (v.phase === 'question') {
      const q = v.question;
      let ex = '';
      let live = '';
      if (q.type === 'bomber') {
        if (m === 'host') live = q.progress.map((p) => p.name + p.n).join();
        else { const b = v.me && v.me.bomb; ex = b && b.done ? 'D' : ''; live = b ? b.found.length + ':' + b.wrongs.join('|') : ''; }
      }
      if (q.type === 'kanji') ex = (q.turn ? q.turn.pid : '') + ':' + q.team.filter((t) => t.out).length + ':' + q.misses.length;
      if (q.type === 'trocco') ex = v.me && v.me.tr && v.me.tr.alive ? 'R' : 'S';
      return [`${m}:q:${v.qIndex}:${v.step}:${v.me && v.me.answered ? 1 : 0}:${ex}${arm}`, live];
    }
    if (v.phase === 'reveal') return [`${m}:r:${v.qIndex}:${v.step}:${v.board.map((b) => b.id + b.total).join()}${arm}`, ''];
    return [m + ':f:' + v.board.map((b) => b.id + b.total).join() + arm, ''];
  }
  function render(force) {
    const [k, kl] = keyOf();
    if (force || k !== S.lastKey) {
      S.lastKey = k;
      S.lastLive = kl;
      root.innerHTML = view();
      const a = document.getElementById('ans');
      if (a && a.type === 'text' && S.mode === 'play') { try { a.focus({ preventScroll: true }); } catch (e) { /* noop */ } }
    } else if (kl !== S.lastLive) {
      S.lastLive = kl;
      const el = document.getElementById('live');
      if (el && S.v && S.v.question) el.innerHTML = bomberLive(S.v);
    }
    tick();
  }

  function tick() {
    const v = S.v;
    const live = (S.mode === 'host' || S.mode === 'play') && v && v.phase === 'question';
    if (!live) { document.body.classList.remove('timeup'); return; }
    const q = v.question;
    const lim = q.limitSec * 1000;
    const left = Math.max(0, S.deadline - performance.now());
    const bar = document.getElementById('bar');
    if (bar) { bar.style.width = (left / lim) * 100 + '%'; bar.classList.toggle('low', left < 5000); }
    const tl = document.getElementById('tleft');
    if (tl) tl.textContent = Math.ceil(left / 1000) + '秒';
    const ac = document.getElementById('acount');
    if (ac) ac.textContent = `回答 ${v.answered} / ${q.type === 'trocco' ? q.aliveN : v.connected}人`;
    const bw = document.getElementById('bombwrap');
    if (bw) bw.classList.toggle('low', left < 5000);
    if (q.type === 'trocco' && q.votes) {
      const tot = Math.max(1, q.aliveN);
      [['vl', 'bl', q.votes.l], ['vr', 'br', q.votes.r]].forEach(([c, b, n]) => {
        const ce = document.getElementById(c);
        const be = document.getElementById(b);
        if (ce) ce.textContent = n;
        if (be) be.style.width = Math.min(100, (n / tot) * 100) + '%';
      });
    }
    document.body.classList.toggle('timeup', left <= 0);
  }
  setInterval(tick, 250);

  // ---------- 接続 ----------
  function connect() {
    if (S.es) S.es.close();
    const q = S.mode === 'host'
      ? `role=host&token=${encodeURIComponent(S.token)}`
      : `role=player&pid=${encodeURIComponent(S.pid)}&token=${encodeURIComponent(S.token)}`;
    const es = new EventSource(`/api/rooms/${S.code}/events?${q}`);
    S.es = es;
    es.addEventListener('state', (e) => {
      const v = JSON.parse(e.data);
      S.v = v;
      S.deadline = v.phase === 'question' ? performance.now() + v.remainingMs : 0;
      render();
    });
    es.addEventListener('closed', () => { forget(); toast('ルームが終了しました'); leave(); });
    es.onerror = () => {
      if (es.readyState === 2) { forget(); toast('ルームに接続できません。終了した可能性があります'); leave(); }
    };
  }
  function forget() { ls.del(S.mode === 'host' ? 'ql-host' : 'ql-player'); }
  function enter(mode, info) {
    S.mode = mode; S.code = info.code; S.token = info.token; S.pid = info.pid || null; S.name = info.name || '';
    S.v = null; S.armClose = false;
    render(true);
    connect();
  }
  function leave() {
    if (S.es) { S.es.close(); S.es = null; }
    S.v = null; S.mode = 'home'; S.armClose = false;
    render(true);
  }

  // ---------- 操作 ----------
  const hostCall = (action) => api(`/api/rooms/${S.code}/host`, { token: S.token, action }).catch((e) => toast(e.message));
  const A = {
    async demo(d) {
      try {
        const r = await api('/api/demo', { game: d.g, name: val('nick').trim() });
        enter('play', { code: r.code, pid: r.pid, token: r.token, name: r.name });
      } catch (e) { toast(e.message); }
    },
    async join() {
      const code = val('code').trim();
      const name = val('nick').trim();
      if (!/^\d{4}$/.test(code)) return toast('4桁のルームコードを入力してください');
      if (!name) return toast('ニックネームを入力してください');
      try {
        const r = await api(`/api/rooms/${code}/join`, { name });
        const info = { code, pid: r.pid, token: r.token, name: r.name };
        ls.set('ql-player', info);
        enter('play', info);
      } catch (e) { toast(e.message); }
    },
    async rejoin() {
      const p = ls.get('ql-player');
      if (!p) return;
      try {
        const r = await api(`/api/rooms/${p.code}/join`, { pid: p.pid, token: p.token, name: p.name });
        enter('play', { ...p, name: r.name });
      } catch (e) { ls.del('ql-player'); toast('そのルームには戻れません'); render(true); }
    },
    resumeHost() {
      const h = ls.get('ql-host');
      if (h) enter('host', h);
    },
    quizzes() { S.mode = 'quizzes'; render(true); },
    home() { S.mode = 'home'; render(true); },
    backQuizzes() { S.mode = 'quizzes'; S.draft = null; render(true); },
    newQuiz() {
      S.draft = { id: 'q' + rid(), title: '', updatedAt: 0, questions: [newQ('choice')] };
      S.mode = 'edit'; S.editRev++; render(true);
    },
    async addSample() {
      try {
        const s = await api('/api/sample', null, 'GET');
        S.quizzes.unshift({
          id: 'z' + rid(), title: s.title, updatedAt: Date.now(),
          questions: s.questions.map((x) => ({ ...newQ(x.type), ...JSON.parse(JSON.stringify(x)), id: rid() })),
        });
        saveQuizzes(); render(true); toast('サンプルを追加しました');
      } catch (e) { toast(e.message); }
    },
    editQuiz(d) {
      const q = S.quizzes.find((x) => x.id === d.id);
      if (!q) return;
      S.draft = JSON.parse(JSON.stringify(q));
      S.mode = 'edit'; S.editRev++; render(true);
    },
    delQuiz(d) {
      if (S.delArm !== d.id) { S.delArm = d.id; render(); setTimeout(() => { if (S.delArm === d.id) { S.delArm = null; render(); } }, 4000); return; }
      S.quizzes = S.quizzes.filter((x) => x.id !== d.id); S.delArm = null; saveQuizzes(); render(true);
    },
    hostQuiz(d) {
      const q = S.quizzes.find((x) => x.id === d.id);
      if (q) startHost(q);
    },
    addq(d) { S.draft.questions.push(newQ(d.t)); S.editRev++; render(); },
    rmq(d) { S.draft.questions.splice(+d.qi, 1); S.editRev++; render(); },
    up(d) { const a = S.draft.questions; const i = +d.qi; if (i > 0) { [a[i - 1], a[i]] = [a[i], a[i - 1]]; S.editRev++; render(); } },
    down(d) { const a = S.draft.questions; const i = +d.qi; if (i < a.length - 1) { [a[i + 1], a[i]] = [a[i], a[i + 1]]; S.editRev++; render(); } },
    setType(d) { S.draft.questions[+d.qi].type = d.t; S.editRev++; render(); },
    addStep(d) { const q = S.draft.questions[+d.qi]; if (q.steps.length < 5) { q.steps.push(newStep(q.type)); S.editRev++; render(); } },
    async randomAdd() {
      const type = val('rtype') || 'choice';
      const n = type === 'choice' || type === 'text' ? 3 : 1;
      try {
        const r = await api(`/api/random?type=${encodeURIComponent(type)}&n=${n}`, null, 'GET');
        addItems(r.questions);
        toast(`${r.questions.length}件追加しました`);
      } catch (e) { toast(e.message); }
    },
    async aiAdd() {
      const type = val('rtype') || 'choice';
      toast('AIが問題を作っています…');
      try {
        const r = await api('/api/ai', { type, topic: val('aitopic'), n: 3 });
        addItems(r.questions);
        toast(`${r.questions.length}件追加しました`);
      } catch (e) { toast(e.message); }
    },
    async sendNum() {
      const n = val('ans');
      if (n === '' || !(+n >= 0 && +n <= 100)) return toast('0〜100の数字を入力してください');
      await submit(Math.round(+n));
    },
    rmStep(d) { const q = S.draft.questions[+d.qi]; if (q.steps.length > 1) { q.steps.splice(+d.si, 1); S.editRev++; render(); } },
    save() { return persistDraft(); },
    async saveHost() { const q = persistDraft(); if (q) startHost(q); },
    // ホスト操作
    start() { return hostCall('start'); },
    reveal() { return hostCall('reveal'); },
    next() { return hostCall('next'); },
    addbot() { return hostCall('addbot'); },
    pass() { return hostCall('pass'); },
    closeRoom() {
      if (!S.armClose) { S.armClose = true; render(); setTimeout(() => { S.armClose = false; render(); }, 4000); return; }
      hostCall('close').then(() => { forget(); leave(); });
    },
    leave() { forget(); leave(); },
    // 参加者操作
    async pick(d) { await submit(+d.i); },
    async sendText() { await submit(val('ans')); },
  };

  function addItems(list) {
    if (S.mode !== 'edit' || !S.draft) return;
    list.forEach((x) => S.draft.questions.push({ ...newQ(x.type), ...x, id: rid() }));
    S.editRev++;
    render();
  }

  function persistDraft() {
    const d = S.draft;
    d.title = d.title.trim() || '無題のクイズ';
    const errs = validate(d);
    if (errs.length) { toast(errs[0]); return null; }
    d.updatedAt = Date.now();
    const copy = JSON.parse(JSON.stringify(d));
    const i = S.quizzes.findIndex((x) => x.id === copy.id);
    if (i >= 0) S.quizzes[i] = copy; else S.quizzes.unshift(copy);
    saveQuizzes();
    toast('保存しました');
    return copy;
  }

  async function startHost(quiz) {
    const errs = validate(quiz);
    if (errs.length) return toast(errs[0]);
    try {
      const r = await api('/api/rooms', { quiz });
      const info = { code: r.code, token: r.token };
      ls.set('ql-host', info);
      enter('host', info);
    } catch (e) { toast(e.message); }
  }

  async function submit(v) {
    const cur = S.v;
    if (S.sending || !cur || cur.phase !== 'question') return;
    if (cur.question.type !== 'bomber' && cur.me && cur.me.answered) return;
    if (cur.question.type === 'bomber' && cur.me && cur.me.bomb && cur.me.bomb.done) return;
    if (typeof v === 'string' && !v.trim()) return toast('答えを入力してください');
    S.sending = true;
    try {
      const j = await api(`/api/rooms/${S.code}/answer`, { pid: S.pid, token: S.token, v });
      if (j.result === 'ng') toast('ちがうみたい… もう一度');
      else if (j.result === 'ok') toast('正解！');
      const a = document.getElementById('ans');
      if (a) { a.value = ''; a.focus(); }
    } catch (e) { toast(e.message); }
    S.sending = false;
  }

  // ---------- イベント ----------
  root.addEventListener('click', (e) => {
    const b = e.target.closest('[data-act]');
    if (!b || b.disabled) return;
    const f = A[b.dataset.act];
    if (f) f(b.dataset);
  });
  root.addEventListener('input', (e) => {
    const t = e.target;
    if (t.id === 'rng') { const a = document.getElementById('ans'); if (a) a.value = t.value; return; }
    if (t.id === 'ans' && t.type === 'number') { const r = document.getElementById('rng'); if (r) r.value = t.value; return; }
    if (S.mode !== 'edit' || !S.draft || !t.dataset.f) return;
    const f = t.dataset.f;
    if (f === 'title') { S.draft.title = t.value; return; }
    const q = S.draft.questions[+t.dataset.qi];
    if (!q) return;
    if (f === 'text') q.text = t.value;
    else if (f === 'choice') q.choices[+t.dataset.ci] = t.value;
    else if (f === 'answers') q.answers = t.value;
    else if (q.steps[+t.dataset.si]) {
      const s = q.steps[+t.dataset.si];
      if (f === 'stext') s.text = t.value;
      else if (f === 'sans') s.answers = t.value;
      else if (f === 'sval') s.value = t.value;
      else if (f === 'sleft') s.left = t.value;
      else if (f === 'sright') s.right = t.value;
    }
  });
  root.addEventListener('change', (e) => {
    const t = e.target;
    if (S.mode !== 'edit' || !S.draft || !t.dataset.f) return;
    const q = S.draft.questions[+t.dataset.qi];
    if (!q) return;
    const f = t.dataset.f;
    if (f === 'correct') q.correct = +t.dataset.ci;
    else if (f === 'scorrect' && q.steps[+t.dataset.si]) q.steps[+t.dataset.si].correct = +t.dataset.ci;
    else if (f === 'limit') q.limit = +t.value;
    else if (f === 'need') q.need = +t.value;
    else if (f === 'mult') q.mult = t.checked ? 2 : 1;
  });
  root.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing) return;
    if (e.target.id === 'ans') { e.preventDefault(); if (e.target.type === 'number') A.sendNum(); else A.sendText(); }
    else if (e.target.id === 'nick' || e.target.id === 'code') { e.preventDefault(); A.join(); }
  });

  render(true);
  api('/api/features', null, 'GET').then((f) => {
    if (f.ai) { S.ai = true; if (S.mode === 'edit') { S.editRev++; render(); } }
  }).catch(() => {});
}


const ASSETS = {
  '/': ['text/html; charset=utf-8', INDEX_HTML],
  '/index.html': ['text/html; charset=utf-8', INDEX_HTML],
  '/style.css': ['text/css; charset=utf-8', STYLE_CSS],
  '/app.js': ['text/javascript; charset=utf-8', '(' + clientMain.toString() + ')();'],
};

// ---- HTTP ----
function json(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 200 * 1024) { reject(err('データが大きすぎます', 413)); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch (e) { reject(err('不正なデータです')); }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res, pathname) {
  const a = ASSETS[pathname];
  if (!a) return json(res, 404, { error: 'not found' });
  res.writeHead(200, { 'Content-Type': a[0], 'Cache-Control': 'no-cache' });
  res.end(req.method === 'HEAD' ? undefined : a[1]);
}

function eventsHandler(req, res, room, url) {
  const role = url.searchParams.get('role');
  const tk = url.searchParams.get('token') || '';
  let client;
  if (role === 'host') {
    if (tk !== room.hostToken) return json(res, 403, { error: '認証に失敗しました' });
    client = { res, role: 'host' };
  } else {
    const pid = url.searchParams.get('pid') || '';
    const p = room.players.get(pid);
    if (!p || p.token !== tk) return json(res, 403, { error: '認証に失敗しました' });
    client = { res, role: 'player', pid };
    p.conns++;
  }
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 2000\n\n');
  room.clients.add(client);
  room.lastActive = Date.now();
  broadcast(room);
  // デモプレイ: 本人がつながったら少し待って自動で始める
  if (room.auto && role !== 'host' && !room.autoStarted) {
    room.autoStarted = true;
    setTimeout(() => { if (rooms.has(room.code) && room.phase === 'lobby') startItem(room, 0); }, 2200);
  }
  req.on('close', () => {
    room.clients.delete(client);
    if (client.role === 'player') {
      const p = room.players.get(client.pid);
      if (p) p.conns = Math.max(0, p.conns - 1);
    }
    if (!rooms.has(room.code)) return;
    broadcast(room);
    maybeEarlyReveal(room);
    if (room.auto && ![...room.clients].some((c) => c.role === 'player')) {
      setTimeout(() => { if (rooms.has(room.code) && ![...room.clients].length) closeRoom(room); }, 30000);
    }
  });
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  if (p === '/healthz') return json(res, 200, { ok: true, rooms: rooms.size });
  if (req.method === 'GET' && p === '/api/sample') return json(res, 200, SAMPLE);
  if (req.method === 'GET' && p === '/api/features') return json(res, 200, { ai: !!process.env.ANTHROPIC_API_KEY });
  if (req.method === 'GET' && p === '/api/random') {
    return json(res, 200, { questions: randomItems(url.searchParams.get('type'), url.searchParams.get('n')) });
  }
  if (req.method === 'POST' && p === '/api/ai') {
    const body = await readBody(req);
    return json(res, 200, { questions: await aiGenerate(body.type, body.topic, body.n) });
  }

  if (req.method === 'POST' && p === '/api/rooms') {
    const body = await readBody(req);
    const room = makeRoom(sanitizeQuiz(body.quiz));
    return json(res, 200, { code: room.code, token: room.hostToken });
  }

  // ひとりで試す: CPUと一緒に、すぐ遊べる自動進行のルームを作る
  if (req.method === 'POST' && p === '/api/demo') {
    const body = await readBody(req);
    const set = DEMOS[body.game];
    if (!set) throw err('不明なデモです');
    const room = makeRoom(sanitizeQuiz(set));
    room.auto = true;
    const me = addPlayer(room, clean(body.name, 12) || 'あなた', {});
    for (let i = 0; i < 4; i++) addBot(room);
    return json(res, 200, { code: room.code, pid: me.id, token: me.token, name: me.name });
  }

  const m = p.match(/^\/api\/rooms\/(\d{4})\/(events|join|answer|host)$/);
  if (m) {
    const room = rooms.get(m[1]);
    if (!room) return json(res, 404, { error: 'ルームが見つかりません' });
    room.lastActive = Date.now();
    const act = m[2];

    if (act === 'events' && req.method === 'GET') return eventsHandler(req, res, room, url);
    if (req.method !== 'POST') throw err('method not allowed', 405);
    const body = await readBody(req);

    if (act === 'join') {
      const ex = room.players.get(body.pid);
      if (ex && ex.token === body.token) return json(res, 200, { pid: ex.id, token: ex.token, name: ex.name });
      if (room.auto) throw err('このルームには参加できません');
      const name = clean(body.name, 12);
      if (!name) throw err('ニックネームを入力してください');
      if (room.players.size >= MAX_PLAYERS) throw err('このルームは満員です');
      if ([...room.players.values()].some((x) => norm(x.name) === norm(name))) {
        throw err('同じニックネームの人がいます。別の名前にしてください');
      }
      const pl = addPlayer(room, name, {});
      broadcast(room);
      return json(res, 200, { pid: pl.id, token: pl.token, name: pl.name });
    }

    if (act === 'answer') {
      const pl = room.players.get(body.pid);
      if (!pl || pl.token !== body.token) throw err('認証に失敗しました', 403);
      if (room.phase !== 'question') throw err('いまは回答できません');
      const it = curItem(room);
      if (Date.now() - room.startedAt > it.limitSec * 1000 + GRACE_MS) throw err('時間切れです');

      if (it.type === 'bomber') {
        const t = clean(body.v, 60);
        if (!t) throw err('答えを入力してください');
        const r = bomberTry(room, pl, t);
        if (r === 'dup') throw err('それはもう出しています');
        if (r === 'done') throw err('クリア済みです。ほかの人を待ちましょう');
        return json(res, 200, { ok: true, result: r });
      }

      if (it.type === 'kanji' && room.run.turnPid !== pl.id) throw err('あなたの番ではありません');
      if (it.type === 'trocco' && !(pl.tr && pl.tr.alive)) throw err('脱線したので、このステージは観戦です');
      if (room.cur.has(pl.id)) throw err('回答済みです');
      let v = body.v;
      if (it.type === 'choice' || it.type === 'trocco' || it.type === 'balloon') {
        const n = it.type === 'choice' ? it.choices.length : it.type === 'trocco' ? 2 : 101;
        v = Number(v);
        if (!Number.isInteger(v) || v < 0 || v >= n) throw err('不正な回答です');
      } else {
        v = clean(v, 60);
        if (!v) throw err('回答を入力してください');
      }
      room.cur.set(pl.id, { v, ms: Math.max(0, Date.now() - room.startedAt) });
      broadcast(room);
      maybeEarlyReveal(room);
      return json(res, 200, { ok: true });
    }

    if (act === 'host') {
      if (body.token !== room.hostToken) throw err('認証に失敗しました', 403);
      switch (body.action) {
        case 'start':
          if (room.phase !== 'lobby') throw err('すでに開始しています');
          if (!room.players.size) throw err('参加者がいません');
          startItem(room, 0);
          break;
        case 'reveal':
          reveal(room);
          break;
        case 'next':
          if (room.phase !== 'reveal') throw err('答え合わせの後に進めます');
          advance(room);
          break;
        case 'addbot':
          if (room.phase !== 'lobby') throw err('開始前にだけ追加できます');
          if ([...room.players.values()].filter((x) => x.bot).length >= 5) throw err('CPUは5人までです');
          if (!addBot(room)) throw err('CPUを追加できません');
          broadcast(room);
          break;
        case 'pass':
          // 漢字: 離席などで答えが来ないとき、時間切れ扱いにして交代させる
          if (room.phase === 'question' && curItem(room).type === 'kanji') reveal(room);
          break;
        case 'close':
          closeRoom(room);
          break;
        default:
          throw err('不明な操作です');
      }
      return json(res, 200, { ok: true });
    }
  }

  if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res, p);
  return json(res, 404, { error: 'not found' });
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    if (res.headersSent) return;
    if (e.status) return json(res, e.status, { error: e.message });
    console.error(e);
    json(res, 500, { error: 'サーバーエラーが発生しました' });
  });
});

// SSEの接続維持(プロキシの切断対策)と、使われなくなったルームの掃除
const keepAlive = setInterval(() => {
  for (const room of rooms.values()) for (const c of room.clients) { try { c.res.write(': ping\n\n'); } catch (e) { /* noop */ } }
}, 15000);
const sweeper = setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) if (now - room.lastActive > ROOM_TTL && !room.clients.size) closeRoom(room);
}, 10 * 60 * 1000);
keepAlive.unref();
sweeper.unref();

if (require.main === module) {
  server.listen(PORT, '0.0.0.0', () => console.log(`クイズリーグ起動: http://localhost:${PORT}`));
}

module.exports = { server, rooms };
