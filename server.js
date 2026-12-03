'use strict';
// クイズリーグ: 1ファイル完結・依存パッケージなしのリアルタイムクイズアプリ
// サーバー(下)と画面(HTML/CSS/クライアントJS)をすべてこのファイルに含みます。
// 配信はSSE(Server-Sent Events)、操作はPOST。状態はメモリ上に保持します。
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

// ひらがな/カタカナ、全角/半角、大文字/小文字、空白の違いを無視して比較する
function norm(s) {
  return String(s ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));
}

function sanitizeQuiz(raw) {
  if (!raw || !Array.isArray(raw.questions) || !raw.questions.length) throw err('問題が1つもありません');
  const questions = raw.questions.slice(0, 50).map((q, i) => {
    const n = `Q${i + 1}: `;
    const text = clean(q.text, 200);
    if (!text) throw err(n + '問題文が空です');
    const limitSec = [10, 15, 20, 30, 60].includes(+q.limit) ? +q.limit : 20;
    const mult = [1, 2, 3].includes(+q.mult) ? +q.mult : 1;
    if (q.type === 'text') {
      const list = String(q.answers ?? '').split(/[\/／\n]/).map((s) => clean(s, 60)).filter(Boolean).slice(0, 10);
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
  return { title: clean(raw.title, 40) || 'クイズ', questions };
}

function newCode() {
  for (let t = 0; t < 50; t++) {
    const c = String(Math.floor(1000 + Math.random() * 9000));
    if (!rooms.has(c)) return c;
  }
  throw err('ルームを作成できませんでした。しばらくしてからもう一度お試しください', 503);
}

// ---- 状態をクライアント向けの形にする(正解は公開フェーズまで含めない) ----
function connectedPlayers(room) {
  return [...room.players.values()].filter((p) => p.conns > 0);
}

function view(room, client) {
  const players = [...room.players.values()];
  const q = room.quiz.questions[room.qIndex];
  const ansMap = room.answers.get(room.qIndex);
  const v = {
    role: client.role,
    code: room.code,
    title: room.quiz.title,
    phase: room.phase,
    qIndex: room.qIndex,
    total: room.quiz.questions.length,
    players: players.map((p) => ({ id: p.id, name: p.name })),
    connected: connectedPlayers(room).length,
    answered: ansMap ? ansMap.size : 0,
    board: players
      .map((p) => ({ id: p.id, name: p.name, total: p.total, streak: p.streak, last: p.last }))
      .sort((a, b) => b.total - a.total),
    question: null,
    remainingMs: 0,
    reveal: null,
    me: null,
  };
  if (q && (room.phase === 'question' || room.phase === 'reveal')) {
    v.question = { text: q.text, type: q.type, choices: q.choices || null, limitSec: q.limitSec, mult: q.mult };
  }
  if (room.phase === 'question') v.remainingMs = Math.max(0, q.limitSec * 1000 - (Date.now() - room.startedAt));
  if (room.phase === 'reveal' || room.phase === 'final') v.reveal = room.reveal;
  if (client.role === 'player') {
    const p = room.players.get(client.pid);
    if (p) {
      const a = ansMap && ansMap.get(p.id);
      v.me = { id: p.id, name: p.name, answered: !!a, v: a ? a.v : null };
    }
  }
  return v;
}

function broadcast(room) {
  for (const c of room.clients) {
    try {
      c.res.write(`event: state\ndata: ${JSON.stringify(view(room, c))}\n\n`);
    } catch (e) { /* 切断済み */ }
  }
}

// ---- ゲーム進行 ----
function startQuestion(room, i) {
  clearTimeout(room.timer);
  const q = room.quiz.questions[i];
  room.phase = 'question';
  room.qIndex = i;
  room.startedAt = Date.now();
  room.reveal = null;
  room.answers.set(i, new Map());
  room.timer = setTimeout(() => reveal(room), q.limitSec * 1000 + GRACE_MS + 100);
  broadcast(room);
}

function isCorrect(q, v) {
  if (q.type === 'choice') return Number.isInteger(v) && v === q.correct;
  return q.acc.includes(norm(v));
}

function reveal(room) {
  if (room.phase !== 'question') return;
  clearTimeout(room.timer);
  const i = room.qIndex;
  const q = room.quiz.questions[i];
  const ans = room.answers.get(i) || new Map();
  const limit = q.limitSec * 1000;
  const dist = q.type === 'choice' ? q.choices.map(() => 0) : null;
  let nCorrect = 0;
  for (const p of room.players.values()) {
    const a = ans.get(p.id);
    let ok = false;
    let pts = 0;
    if (a) {
      if (dist && Number.isInteger(a.v) && dist[a.v] !== undefined) dist[a.v]++;
      ok = isCorrect(q, a.v);
    }
    if (ok) {
      p.streak += 1;
      nCorrect++;
      const base = Math.round(500 + 500 * (1 - Math.min(a.ms, limit) / limit));
      const bonus = Math.min(p.streak - 1, 3) * 50;
      pts = Math.round((base + bonus) * q.mult);
    } else {
      p.streak = 0;
    }
    p.total += pts;
    p.last = { q: i, ok, pts, answered: !!a };
  }
  room.reveal = { q: i, show: q.show, correct: q.type === 'choice' ? q.correct : null, dist, nCorrect, nAns: ans.size };
  room.phase = 'reveal';
  broadcast(room);
}

function maybeEarlyReveal(room) {
  if (room.phase !== 'question') return;
  const online = connectedPlayers(room);
  const ans = room.answers.get(room.qIndex);
  if (online.length && ans && online.every((p) => ans.has(p.id))) reveal(room);
}

function closeRoom(room) {
  clearTimeout(room.timer);
  for (const c of room.clients) {
    try { c.res.write('event: closed\ndata: {}\n\n'); c.res.end(); } catch (e) { /* noop */ }
  }
  rooms.delete(room.code);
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
  async function api(path, body) {
    let r;
    try {
      r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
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

  // ---------- 問題セット ----------
  const newQ = (type) => ({ id: rid(), type: type || 'choice', text: '', choices: ['', '', '', ''], correct: 0, answers: '', limit: 20, mult: 1 });
  function sample() {
    return {
      id: 'z' + rid(), title: 'サンプル：常識チェック', updatedAt: Date.now(),
      questions: [
        { ...newQ('choice'), text: '日本でいちばん高い山はどれ？', choices: ['富士山', '北岳', '穂高岳', '御嶽山'], correct: 0, limit: 15 },
        { ...newQ('choice'), text: '「秋刀魚」の読み方は？', choices: ['さんま', 'いわし', 'さば', 'あじ'], correct: 0, limit: 15 },
        { ...newQ('choice'), text: '面積がいちばん小さい都道府県は？', choices: ['香川県', '大阪府', '東京都', '沖縄県'], correct: 0, limit: 20 },
        { ...newQ('text'), text: 'うるう年ではない年は、1年が何日？（数字で）', answers: '365/365日', limit: 20 },
        { ...newQ('text'), text: '【ボーナス×2】お笑いトリオ「ネプチューン」は何人組？（数字で）', answers: '3/3人/三人/さん', limit: 30, mult: 2 },
      ],
    };
  }
  function saveQuizzes() { ls.set('ql-quizzes', S.quizzes); }
  function validate(q) {
    const e = [];
    if (!q.questions.length) e.push('問題を1つ以上追加してください');
    q.questions.forEach((x, i) => {
      const n = 'Q' + (i + 1) + '：';
      if (!x.text.trim()) e.push(n + '問題文が空です');
      if (x.type === 'choice') {
        if (x.choices.filter((c) => c.trim()).length < 2) e.push(n + '選択肢を2つ以上入力してください');
        else if (!(x.choices[x.correct] || '').trim()) e.push(n + '正解に選んだ選択肢が空です');
      } else if (!x.answers.split(/[\/／\n]/).some((s) => s.trim())) e.push(n + '正解を入力してください');
    });
    return e;
  }

  // ---------- 画面 ----------
  function vHome() {
    const rp = ls.get('ql-player');
    const rh = ls.get('ql-host');
    return `<header class="brand"><div class="logo">クイズ<span>リーグ</span></div><p class="sub">みんなで解いて、ランキングで勝負</p></header>
<section class="panel"><h2>参加する</h2>
  <div><label for="code">ルームコード（4桁）</label><input id="code" type="text" inputmode="numeric" pattern="[0-9]*" maxlength="4" autocomplete="off" value="${esc(rp ? rp.code : '')}"></div>
  <div><label for="nick">ニックネーム</label><input id="nick" type="text" maxlength="12" autocomplete="nickname" value="${esc(rp ? rp.name : '')}"></div>
  <button class="btn gold big" data-act="join">参加する</button>
  ${rp ? `<button class="btn" data-act="rejoin">さっきのルーム（${esc(rp.code)}）に戻る</button>` : ''}
</section>
<section class="panel"><h2>ホストになる</h2>
  <p class="mute">問題を作って出題します。画面を大きなモニターやプロジェクターに映すのがおすすめです。</p>
  <button class="btn big" data-act="quizzes">問題を作る・出題する</button>
  ${rh ? `<button class="btn" data-act="resumeHost">ホスト画面に戻る（${esc(rh.code)}）</button>` : ''}
</section>`;
  }

  function vQuizzes() {
    const list = S.quizzes.map((q) => `<li><div class="t">${esc(q.title)}<small>${q.questions.length}問</small></div>
  <button class="btn gold" data-act="hostQuiz" data-id="${esc(q.id)}">出題する</button>
  <button class="btn" data-act="editQuiz" data-id="${esc(q.id)}">編集</button>
  <button class="btn danger" data-act="delQuiz" data-id="${esc(q.id)}">${S.delArm === q.id ? '本当に削除' : '削除'}</button></li>`).join('');
    return `<div class="bar"><button class="ghost" data-act="home">← 戻る</button><span class="chip">問題セット</span></div>
${S.quizzes.length ? `<ul class="qlist">${list}</ul>` : '<div class="panel"><p class="mute">まだ問題セットがありません。サンプルを追加して試すか、新しく作ってください。</p></div>'}
<div class="row"><button class="btn gold" data-act="newQuiz">＋ 新しく作る</button><button class="btn" data-act="addSample">サンプルを追加</button></div>
<p class="hint">問題セットはこの端末のブラウザに保存されます。</p>`;
  }

  function vQuestionEditor(q, i) {
    const n = S.draft.questions.length;
    const body = q.type === 'choice'
      ? `<div class="opts">${[0, 1, 2, 3].map((c) => `<div class="opt c${c}"><input type="radio" name="cor${i}" data-f="correct" data-qi="${i}" data-ci="${c}" ${q.correct === c ? 'checked' : ''} aria-label="${LETTERS[c]}を正解にする"><span class="L">${LETTERS[c]}</span><input type="text" data-f="choice" data-qi="${i}" data-ci="${c}" value="${esc(q.choices[c])}" placeholder="選択肢${LETTERS[c]}" maxlength="60" aria-label="選択肢${LETTERS[c]}"></div>`).join('')}</div>
<p class="hint">左の丸が正解です。空欄の選択肢は出題されません。</p>`
      : `<div><label for="a${i}">正解（別解は / で区切る）</label><input id="a${i}" type="text" data-f="answers" data-qi="${i}" value="${esc(q.answers)}" placeholder="例：365/365日" maxlength="200"></div>
<p class="hint">ひらがな・カタカナ、全角・半角、大文字・小文字、空白の違いは同じ扱いになります。</p>`;
    return `<section class="qcard">
  <div class="top"><span class="qn">Q${i + 1}</span>
    <div class="seg" role="group" aria-label="問題の形式"><button type="button" data-act="setType" data-qi="${i}" data-t="choice" aria-pressed="${q.type === 'choice'}">4択</button><button type="button" data-act="setType" data-qi="${i}" data-t="text" aria-pressed="${q.type === 'text'}">入力</button></div>
    <button class="btn" data-act="up" data-qi="${i}" ${i === 0 ? 'disabled' : ''} aria-label="上へ">↑</button>
    <button class="btn" data-act="down" data-qi="${i}" ${i === n - 1 ? 'disabled' : ''} aria-label="下へ">↓</button>
    <button class="btn danger" data-act="rmq" data-qi="${i}">削除</button></div>
  <div><label for="t${i}">問題文</label><textarea id="t${i}" data-f="text" data-qi="${i}" maxlength="200">${esc(q.text)}</textarea></div>
  ${body}
  <div class="meta"><label for="l${i}">制限時間 <select id="l${i}" data-f="limit" data-qi="${i}">${[10, 15, 20, 30, 60].map((s) => `<option value="${s}" ${q.limit === s ? 'selected' : ''}>${s}秒</option>`).join('')}</select></label>
  <label for="m${i}"><input id="m${i}" type="checkbox" data-f="mult" data-qi="${i}" ${q.mult > 1 ? 'checked' : ''}>ボーナス問題（得点×2）</label></div>
</section>`;
  }

  function vEdit() {
    const d = S.draft;
    return `<div class="bar"><button class="ghost" data-act="backQuizzes">← 問題セット一覧</button><span class="chip">問題を作る</span></div>
<section class="panel"><label for="title">セットのタイトル</label><input id="title" type="text" data-f="title" value="${esc(d.title)}" maxlength="40" placeholder="例：忘年会クイズ"></section>
${d.questions.map(vQuestionEditor).join('')}
<div class="row"><button class="btn" data-act="addq" data-t="choice">＋ 4択問題</button><button class="btn" data-act="addq" data-t="text">＋ 入力問題</button></div>
<div class="row sticky"><button class="btn" data-act="save">保存</button><button class="btn gold" data-act="saveHost">保存して出題する</button></div>`;
  }

  // ---- ゲーム画面の部品 ----
  const rankOf = (board, t) => 1 + board.filter((b) => b.total > t).length;
  function lbHTML(board, n, meId) {
    return `<ol class="lb">${board.slice(0, n).map((p) => `<li class="${p.id === meId ? 'me' : ''}"><span class="rk">${rankOf(board, p.total)}</span><span class="nm">${esc(p.name)}</span><span class="pt">${p.total}点${p.last && p.last.ok ? `<span class="gain">+${p.last.pts}</span>` : ''}</span></li>`).join('')}</ol>`;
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
    return `<div class="qhead"><span class="qn">Q${v.qIndex + 1}<small>/${v.total}</small></span>${q.mult > 1 ? `<span class="badge">ボーナス ×${q.mult}</span>` : ''}${timer ? '<span class="tleft" id="tleft"></span>' : ''}</div>`;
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
  const hostBar = () => `<div class="bar"><span class="chip">ホスト</span><span class="code-s">コード ${esc(S.v.code)}</span><button class="ghost" data-act="closeRoom">${S.armClose ? '本当に終了する' : 'ルームを終了'}</button></div>`;
  const playBar = () => `<div class="bar"><span class="chip">${esc(S.name)}</span><span class="code-s">コード ${esc(S.v.code)}</span><button class="ghost" data-act="leave">退出</button></div>`;
  const chipsHTML = (v) => `<ul class="chips">${v.players.map((p) => `<li>${esc(p.name)}</li>`).join('')}</ul>`;

  function vHost() {
    const v = S.v;
    if (!v) return '<p class="center mute">接続中…</p>';
    const q = v.question;
    if (v.phase === 'lobby') {
      return `${hostBar()}<section class="panel lobby"><p class="mute">参加コード</p><div class="code">${esc(v.code)}</div>
<p>参加する人は、このページを開いてコードを入力してください。</p>
${v.players.length ? chipsHTML(v) : '<p class="hint">まだ誰も参加していません</p>'}
<p class="mute">${v.players.length}人が参加中　全${v.total}問</p>
<button class="btn gold big" data-act="start" ${v.players.length ? '' : 'disabled'}>出題スタート</button></section>`;
    }
    if (v.phase === 'question') {
      return `${hostBar()}${qHead(v, true)}<div class="timer"><i id="bar"></i></div><h1 class="qtext">${esc(q.text)}</h1>
${q.type === 'choice' ? choicesStatic(q, null) : '<p class="hint center">入力式：みんなの端末に回答欄が出ています</p>'}
<div class="row"><span class="chip" id="acount"></span><button class="btn gold" data-act="reveal">締め切って答え合わせ</button></div>`;
    }
    if (v.phase === 'reveal') {
      const last = v.qIndex + 1 >= v.total;
      return `${hostBar()}${qHead(v, false)}<h2 class="qtext sm">${esc(q.text)}</h2>
<div class="ans"><span class="mute">正解</span><b>${esc(v.reveal.show)}</b></div>${distHTML(v)}
<h3>ランキング TOP5</h3>${lbHTML(v.board, 5, null)}
<button class="btn gold big" data-act="next">${last ? '最終結果へ' : '次の問題へ'}</button>`;
    }
    return `${hostBar()}<div class="brand"><div class="logo">最終<span>結果</span></div></div>${podiumHTML(v.board)}${lbHTML(v.board, 50, null)}
<button class="btn big" data-act="closeRoom">${S.armClose ? '本当に終了する' : 'ルームを終了'}</button>`;
  }

  function vPlay() {
    const v = S.v;
    if (!v) return '<p class="center mute">接続中…</p>';
    const q = v.question;
    const me = v.board.find((b) => b.id === S.pid);
    if (v.phase === 'lobby') {
      return `${playBar()}<div class="waitbox"><p class="pulse">ホストの開始を待っています…</p></div>
<section class="panel"><h3>参加者 ${v.players.length}人</h3>${chipsHTML(v)}</section>`;
    }
    if (v.phase === 'question') {
      const ans = v.me && v.me.answered;
      let input;
      if (q.type === 'choice') {
        input = `<div class="chs">${q.choices.map((c, i) => (ans
          ? `<div class="ch c${i} ${v.me.v === i ? 'pick' : 'dim'}"><span class="tag">${LETTERS[i]}</span><span class="lab">${esc(c)}</span></div>`
          : `<button class="ch live c${i}" data-act="pick" data-i="${i}"><span class="tag">${LETTERS[i]}</span><span class="lab">${esc(c)}</span></button>`)).join('')}</div>`;
      } else if (ans) {
        input = `<div class="ans"><span class="mute">あなたの回答</span><b>${esc(v.me.v)}</b></div>`;
      } else {
        input = '<div class="answer-row live"><input id="ans" type="text" maxlength="60" autocomplete="off" placeholder="答えを入力" aria-label="答え"><button class="btn gold" data-act="sendText">送信</button></div>';
      }
      return `${playBar()}${qHead(v, true)}<div class="timer"><i id="bar"></i></div><h1 class="qtext sm">${esc(q.text)}</h1>${input}
${ans ? '<div class="waitbox"><p class="pulse">回答しました。結果を待っています…</p></div>' : ''}`;
    }
    if (v.phase === 'reveal') {
      const last = me && me.last && me.last.q === v.qIndex ? me.last : null;
      const ok = !!(last && last.ok);
      const note = !last ? '' : ok ? `+${last.pts}点` : last.answered ? '不正解' : '未回答';
      return `${playBar()}${qHead(v, false)}<div class="verdict ${ok ? 'ok' : 'ng'}">${ok ? '○' : '×'}</div><p class="pts">${note}</p>
<div class="ans"><span class="mute">正解</span><b>${esc(v.reveal.show)}</b></div>
${me ? `<p class="center">現在 <b>${rankOf(v.board, me.total)}位</b> / ${v.board.length}人（${me.total}点）</p>` : ''}
<h3>ランキング TOP5</h3>${lbHTML(v.board, 5, S.pid)}
<div class="waitbox"><p class="hint">ホストが次へ進むまでお待ちください</p></div>`;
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

  // 入力欄を消さないため、画面の「内容が変わったとき」だけ描き直す
  function keyOf() {
    const v = S.v;
    const m = S.mode;
    if (m !== 'host' && m !== 'play') return m + ':' + S.editRev + ':' + S.quizzes.map((q) => q.id + q.updatedAt).join() + ':' + S.delArm;
    if (!v) return m + ':wait';
    const arm = S.armClose ? '!' : '';
    if (v.phase === 'lobby') return m + ':lobby:' + v.players.map((x) => x.id + x.name).join('|') + arm;
    if (v.phase === 'question') return m + ':q:' + v.qIndex + ':' + (v.me && v.me.answered ? 1 : 0) + arm;
    if (v.phase === 'reveal') return m + ':r:' + v.qIndex + ':' + v.board.map((b) => b.id + b.total).join() + arm;
    return m + ':f:' + v.board.map((b) => b.id + b.total).join() + arm;
  }
  function render(force) {
    const k = keyOf();
    if (force || k !== S.lastKey) {
      S.lastKey = k;
      root.innerHTML = view();
    }
    tick();
  }

  function tick() {
    const v = S.v;
    const live = (S.mode === 'host' || S.mode === 'play') && v && v.phase === 'question';
    if (!live) { document.body.classList.remove('timeup'); return; }
    const lim = v.question.limitSec * 1000;
    const left = Math.max(0, S.deadline - performance.now());
    const bar = document.getElementById('bar');
    if (bar) { bar.style.width = (left / lim) * 100 + '%'; bar.classList.toggle('low', left < 5000); }
    const tl = document.getElementById('tleft');
    if (tl) tl.textContent = Math.ceil(left / 1000) + '秒';
    const ac = document.getElementById('acount');
    if (ac) ac.textContent = `回答 ${v.answered} / ${v.connected}人`;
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
    addSample() { S.quizzes.unshift(sample()); saveQuizzes(); render(true); toast('サンプルを追加しました'); },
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
    save() { return persistDraft(); },
    async saveHost() { const q = persistDraft(); if (q) startHost(q); },
    // ホスト操作
    start() { return hostCall('start'); },
    reveal() { return hostCall('reveal'); },
    next() { return hostCall('next'); },
    closeRoom() {
      if (!S.armClose) { S.armClose = true; render(); setTimeout(() => { S.armClose = false; render(); }, 4000); return; }
      hostCall('close').then(() => { forget(); leave(); });
    },
    leave() { forget(); leave(); },
    // 参加者操作
    async pick(d) { await submit(+d.i); },
    async sendText() { await submit(val('ans')); },
  };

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
    if (S.sending || !S.v || S.v.phase !== 'question' || (S.v.me && S.v.me.answered)) return;
    if (typeof v === 'string' && !v.trim()) return toast('答えを入力してください');
    S.sending = true;
    try { await api(`/api/rooms/${S.code}/answer`, { pid: S.pid, token: S.token, v }); } catch (e) { toast(e.message); }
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
    if (S.mode !== 'edit' || !S.draft || !t.dataset.f) return;
    const f = t.dataset.f;
    if (f === 'title') { S.draft.title = t.value; return; }
    const q = S.draft.questions[+t.dataset.qi];
    if (!q) return;
    if (f === 'text') q.text = t.value;
    else if (f === 'choice') q.choices[+t.dataset.ci] = t.value;
    else if (f === 'answers') q.answers = t.value;
  });
  root.addEventListener('change', (e) => {
    const t = e.target;
    if (S.mode !== 'edit' || !S.draft || !t.dataset.f) return;
    const q = S.draft.questions[+t.dataset.qi];
    if (!q) return;
    if (t.dataset.f === 'correct') q.correct = +t.dataset.ci;
    else if (t.dataset.f === 'limit') q.limit = +t.value;
    else if (t.dataset.f === 'mult') q.mult = t.checked ? 2 : 1;
  });
  root.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    if (e.target.id === 'ans') { e.preventDefault(); A.sendText(); }
    else if (e.target.id === 'nick' || e.target.id === 'code') { e.preventDefault(); A.join(); }
  });

  render(true);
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
  req.on('close', () => {
    room.clients.delete(client);
    if (client.role === 'player') {
      const p = room.players.get(client.pid);
      if (p) p.conns = Math.max(0, p.conns - 1);
    }
    if (rooms.has(room.code)) { broadcast(room); maybeEarlyReveal(room); }
  });
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  if (p === '/healthz') return json(res, 200, { ok: true, rooms: rooms.size });

  if (req.method === 'POST' && p === '/api/rooms') {
    if (rooms.size >= MAX_ROOMS) throw err('ただいま混み合っています。しばらくしてからお試しください', 503);
    const body = await readBody(req);
    const quiz = sanitizeQuiz(body.quiz);
    const room = {
      code: newCode(), hostToken: token(), quiz, phase: 'lobby', qIndex: -1, startedAt: 0,
      players: new Map(), answers: new Map(), clients: new Set(), reveal: null, timer: null, lastActive: Date.now(),
    };
    rooms.set(room.code, room);
    return json(res, 200, { code: room.code, token: room.hostToken });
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
      if (body.pid && room.players.get(body.pid) && room.players.get(body.pid).token === body.token) {
        const ex = room.players.get(body.pid);
        return json(res, 200, { pid: ex.id, token: ex.token, name: ex.name });
      }
      const name = clean(body.name, 12);
      if (!name) throw err('ニックネームを入力してください');
      if (room.players.size >= MAX_PLAYERS) throw err('このルームは満員です');
      const dup = [...room.players.values()].some((x) => norm(x.name) === norm(name));
      if (dup) throw err('同じニックネームの人がいます。別の名前にしてください');
      const pl = {
        id: 'p' + crypto.randomBytes(5).toString('hex'), token: token(), name, total: 0, streak: 0,
        last: null, conns: 0, joinedAt: Date.now(),
      };
      room.players.set(pl.id, pl);
      broadcast(room);
      return json(res, 200, { pid: pl.id, token: pl.token, name: pl.name });
    }

    if (act === 'answer') {
      const pl = room.players.get(body.pid);
      if (!pl || pl.token !== body.token) throw err('認証に失敗しました', 403);
      if (room.phase !== 'question') throw err('いまは回答できません');
      const q = room.quiz.questions[room.qIndex];
      const ms = Date.now() - room.startedAt;
      if (ms > q.limitSec * 1000 + GRACE_MS) throw err('時間切れです');
      const ans = room.answers.get(room.qIndex);
      if (ans.has(pl.id)) throw err('回答済みです');
      let v = body.v;
      if (q.type === 'choice') {
        v = Number(v);
        if (!Number.isInteger(v) || v < 0 || v >= q.choices.length) throw err('不正な回答です');
      } else {
        v = clean(v, 60);
        if (!v) throw err('回答を入力してください');
      }
      ans.set(pl.id, { v, ms: Math.max(0, ms) });
      broadcast(room);
      maybeEarlyReveal(room);
      return json(res, 200, { ok: true });
    }

    if (act === 'host') {
      if (body.token !== room.hostToken) throw err('認証に失敗しました', 403);
      const total = room.quiz.questions.length;
      switch (body.action) {
        case 'start':
          if (room.phase !== 'lobby') throw err('すでに開始しています');
          if (!room.players.size) throw err('参加者がいません');
          startQuestion(room, 0);
          break;
        case 'reveal':
          reveal(room);
          break;
        case 'next':
          if (room.phase !== 'reveal') throw err('答え合わせの後に進めます');
          if (room.qIndex + 1 < total) startQuestion(room, room.qIndex + 1);
          else { room.phase = 'final'; broadcast(room); }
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
