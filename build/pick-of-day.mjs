/* ===== 精品推荐每日轮换 =====
 * 用法：GHPAT=xxx node build/pick-of-day.mjs [--dry-run] [--simulate=N]
 * 逻辑：按日期选 4 款游戏、每款轮换 1 篇攻略，重写 index.html 首页 4 张 slide，
 *       再经 push-via-api.py 推送。游戏与文章均按游标轮转，近期历史去重；
 *       同一天重复运行复用已选结果（幂等），内容无变化则跳过推送。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(root);

const { GAMES, GUIDES } = require('../assets/data.js');
const ORDER = ['ejl', 'xxtl', 'ty', 'luna2', 'cq3d', 'wlwz', 'xxjz', 'lzgsy', 'gc', 'dbwl'];
const DRY = process.argv.includes('--dry-run');
const SIM = process.argv.find(a => a.startsWith('--simulate='));

/* 各游戏兜底 hero 图（assets/ 下已确认存在的 jpg 基图） */
const HERO = {
  ejl:   { v: 'ejl-hero',       w: 1264, h: 628 },
  xxtl:  { v: 'xxtl-siege',     w: 1080, h: 608 },
  ty:    { v: 'ty-key',         w: 1600, h: 900 },
  luna2: { v: 'luna2-hero',     w: 1264, h: 711 },
  cq3d:  { v: 'cq3d-class',     w: 1264, h: 710 },
  wlwz:  { v: 'wlwz-feat-inn',  w: 750,  h: 422 },
  xxjz:  { v: 'xxjz-feat-sect', w: 750,  h: 422 },
  lzgsy: { v: 'lzgsy-hero',     w: 1264, h: 628 },
  gc:    { v: 'gc-hero',        w: 1264, h: 628 },
  dbwl:  { v: 'dbwl-hero',      w: 1264, h: 628 }
};

/* ---- 状态：近期去重历史 + 轮转游标 ----
 * 存 build/pick-state.json 并随推送上仓库——本地自动化与 GitHub Actions 云端
 * 定时共用同一份状态，幂等不冲突；旧位置 .tmp/ 仅作迁移兜底。
 */
const STATE_PATH = path.join(root, 'build', 'pick-state.json');
const STATE_LEGACY = path.join(root, '.tmp', 'pick-state.json');
const STATE_REPO = 'build/pick-state.json';
const REPO_API = 'https://api.github.com/repos/sdadsa424/gonglue-tai';
const HISTORY_SIZE = 24; // 最近 6 天（6×4 篇）内不重复

function normalizeState(s) {
  return {
    date: typeof s.date === 'string' ? s.date : '',
    picks: Array.isArray(s.picks) ? s.picks : [],
    history: Array.isArray(s.history) ? s.history : [],
    cursor: (s.cursor && typeof s.cursor === 'object') ? s.cursor : {},
    gameCursor: Number.isInteger(s.gameCursor) ? s.gameCursor : 0
  };
}

function loadState() {
  for (const p of [STATE_PATH, STATE_LEGACY]) {
    try {
      const s = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (s && typeof s === 'object') return normalizeState(s);
    } catch { /* 尝试下一个位置 */ }
  }
  return { date: '', picks: [], history: [], cursor: {}, gameCursor: 0 };
}

/* 拉取仓库上的权威状态：它与 index.html 同一 commit 推送，
 * 因此 remote.date === 今天 就代表"今天的轮播已推送成功"，本地无需再推。 */
async function fetchRemoteState() {
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 8000);
    const resp = await fetch(REPO_API + '/contents/' + STATE_REPO, {
      headers: { 'User-Agent': 'wb-deploy', Accept: 'application/vnd.github+json' },
      signal: ctl.signal
    });
    clearTimeout(timer);
    if (!resp.ok) return null;
    const j = await resp.json();
    const s = JSON.parse(Buffer.from(j.content, 'base64').toString('utf8'));
    return (s && typeof s === 'object') ? normalizeState(s) : null;
  } catch {
    return null; // 网络失败静默降级：按"远端未知"处理，仍走本地逻辑
  }
}

function saveState(s) {
  fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
  fs.writeFileSync(STATE_PATH, JSON.stringify(s, null, 2) + '\n', 'utf8');
}

/* ---- 选篇：游戏轮转取 4 款 + 每款按游标取 1 篇，近 history 去重 ---- */
function choosePicks(state) {
  const eligible = ORDER.filter(gk => GUIDES.some(g => g.game === gk));
  const games = [];
  for (let i = 0; i < Math.min(4, eligible.length); i++) {
    games.push(eligible[(state.gameCursor + i) % eligible.length]);
  }
  const gameCursor = (state.gameCursor + games.length) % eligible.length;

  const cursor = { ...state.cursor };
  const picks = [];
  const fallback = [];
  for (const gk of games) {
    const pool = GUIDES.filter(g => g.game === gk);
    if (!pool.length) continue;
    const start = cursor[gk] || 0;
    let chosen = null, nextIdx = start;
    for (let i = 0; i < pool.length; i++) {
      const k = (start + i) % pool.length;
      if (!state.history.includes(pool[k].id)) {
        chosen = pool[k];
        nextIdx = (k + 1) % pool.length;
        break;
      }
    }
    if (!chosen) { // 池子太小、全在 history：忽略去重，按游标取
      fallback.push(gk);
      chosen = pool[start % pool.length];
      nextIdx = (start + 1) % pool.length;
    }
    picks.push(chosen);
    cursor[gk] = nextIdx;
  }
  return { picks, cursor, gameCursor, fallback };
}

/* 从当前 index.html 解析已有 4 张 slide，作为首次运行的基线（避免多推一次） */
function currentPicksFromHTML(html) {
  const s = html.indexOf('<a class="fc-slide is-on"');
  const e = html.indexOf('<div class="fc-dots"', s);
  if (s < 0 || e < 0) return null;
  const ids = [...html.slice(s, e).matchAll(/href="a\/([^/]+)\//g)].map(m => m[1]);
  if (ids.length !== 4) return null;
  const guides = ids.map(id => GUIDES.find(g => g.id === id));
  return guides.every(Boolean) ? guides : null;
}

/* ---- 配图解析：优先攻略自带图，文件缺失则回退游戏 hero ---- */
function imageFor(guide) {
  const imgs = (guide.blocks || []).filter(b => b.t === 'img');
  for (const b of imgs) {
    if (fs.existsSync(path.join(root, 'assets', b.v + '.jpg'))) {
      return { v: b.v, w: b.w || 1264, h: b.h || 628, alt: b.alt || GAMES[guide.game].name + ' 攻略配图' };
    }
  }
  const hero = HERO[guide.game];
  return { v: hero.v, w: hero.w, h: hero.h, alt: GAMES[guide.game].name + ' 主视觉' };
}

/* ---- 生成 picture：探测 avif/webp 变体构建 srcset，全缺则裸 img ---- */
const SIZES = '(max-width:760px) 92vw, 1180px';
function pictureHTML(img, eager) {
  const imgAttrs = eager
    ? `src="assets/${img.v}.jpg" alt="${esc(img.alt)}" width="${img.w}" height="${img.h}" fetchpriority="high" decoding="async"`
    : `src="assets/${img.v}.jpg" alt="${esc(img.alt)}" width="${img.w}" height="${img.h}" loading="lazy" decoding="async"`;
  const fmts = [];
  for (const f of ['avif', 'webp']) {
    const entries = [];
    for (const s of [720, 960, 1264]) {
      if (s !== img.w && fs.existsSync(path.join(root, 'assets', `${img.v}_${s}w.${f}`))) entries.push(`assets/${img.v}_${s}w.${f} ${s}w`);
    }
    if (fs.existsSync(path.join(root, 'assets', `${img.v}.${f}`))) entries.push(`assets/${img.v}.${f} ${img.w}w`);
    if (entries.length) fmts.push(`<source srcset="${entries.join(', ')}" sizes="${SIZES}" type="image/${f}">`);
  }
  if (!fmts.length) return `<img ${imgAttrs}>`;
  return `<picture>${fmts.join('')}<img ${imgAttrs}></picture>`;
}

function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }

/* ---- 摘要：dek 过长则截断 ---- */
function dekOf(guide) {
  const d = (guide.dek || '').trim();
  if (d.length <= 48) return d;
  const cut = d.slice(0, 44);
  const stop = cut.lastIndexOf('。');
  return (stop > 16 ? cut.slice(0, stop + 1) : cut) + '…';
}

function slideHTML(guide, idx) {
  const game = GAMES[guide.game];
  const img = imageFor(guide);
  const cls = idx === 0 ? 'fc-slide is-on' : 'fc-slide';
  const aria = idx === 0 ? '' : ' aria-hidden="true"';
  return [
    `      <a class="${cls}" href="a/${guide.id}/" style="--ac:${game.accent}"${aria}>`,
    `        ${pictureHTML(img, idx === 0)}`,
    `        <span class="fc-shade" aria-hidden="true"></span>`,
    `        <span class="fc-cap"><span class="fc-k">精选推荐</span><h3>${esc(guide.title)}</h3><p>${esc(dekOf(guide))}</p><span class="fc-go">去读攻略 →</span></span>`,
    `      </a>`
  ].join('\n');
}

/* ---- 自检：模拟 N 天，看去重与轮转是否生效 ---- */
function simulate(days) {
  const st = { date: '', picks: [], history: [], cursor: {}, gameCursor: 0 };
  const gameCount = {}, guideCount = {};
  let repeats = 0, fallback = 0;
  for (let d = 0; d < days; d++) {
    const r = choosePicks(st);
    fallback += r.fallback.length;
    const ids = r.picks.map(g => g.id);
    if (ids.some(id => st.history.includes(id))) repeats++;
    ids.forEach(id => { guideCount[id] = (guideCount[id] || 0) + 1; });
    r.picks.forEach(g => { gameCount[g.game] = (gameCount[g.game] || 0) + 1; });
    console.log(`D${String(d + 1).padStart(2, '0')}: ` + r.picks.map(g => `${g.game}/${g.id}`).join('  '));
    st.date = 'sim-' + d;
    st.picks = ids;
    st.history = [...ids, ...st.history].slice(0, HISTORY_SIZE);
    st.cursor = r.cursor;
    st.gameCursor = r.gameCursor;
  }
  const gc = Object.values(gameCount), uc = Object.values(guideCount);
  console.log(`\n模拟 ${days} 天：游戏出现 ${Math.min(...gc)}~${Math.max(...gc)} 次；` +
    `不同攻略 ${Object.keys(guideCount).length} 篇，单篇最多 ${Math.max(...uc)} 次；` +
    `去重失效天数 ${repeats}；小池 fallback ${fallback} 次`);
}

/* ---- 主流程 ---- */
const today = new Date();
const dateStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;

if (SIM) { simulate(Math.max(1, parseInt(SIM.split('=')[1], 10) || 1)); process.exit(0); }

const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const remote = await fetchRemoteState();
const local = loadState();

// 权威判定：远端 state 与 index.html 是同一个 commit 推上去的，
// 远端日期 = 今天 就说明今天的轮播已推送成功（无论云端还是本地先跑的），直接跳过。
if (remote && remote.date === dateStr) {
  console.log(`[${dateStr}] 今日轮播已推送（远端状态确认），跳过写入与推送`);
  process.exit(0);
}

// 选文依据优先用远端（含最新轮转游标）；拉不到远端时才退回本地状态
const state = (remote && remote.date) ? remote : local;
let picks = null, reused = false;

if (state.date === dateStr && state.picks.length === 4) {
  const restored = state.picks.map(id => GUIDES.find(g => g.id === id));
  if (restored.every(Boolean)) { picks = restored; reused = true; }
}
if (!picks && state.date === '' && state.picks.length === 0) {
  // 首次运行：用当天 index.html 现有 4 篇做基线，今天不额外推送
  const baseline = currentPicksFromHTML(html);
  if (baseline) {
    picks = baseline;
    reused = true;
    state.date = dateStr;
    state.picks = baseline.map(g => g.id);
    state.history = state.picks.slice();
    if (!DRY) {
      saveState(state);
      console.log('首次运行：已用当前轮播建立去重基线，今天不重复推送');
      process.exit(0);
    }
  }
}
if (!picks) {
  const chosen = choosePicks(state);
  picks = chosen.picks;
  state.date = dateStr;
  state.picks = picks.map(g => g.id);
  state.history = [...state.picks, ...state.history].slice(0, HISTORY_SIZE);
  state.cursor = chosen.cursor;
  state.gameCursor = chosen.gameCursor;
  if (chosen.fallback.length) console.log('提示：小池文章全在近期历史，fallback 轮转 -> ' + chosen.fallback.join(','));
}
console.log(`[${dateStr}] 今日精选：` + picks.map(g => `${GAMES[g.game].name}《${g.title}》`).join(' / '));

const indexPath = path.join(root, 'index.html');
const startTag = '<a class="fc-slide is-on"';
const endTag = '      <div class="fc-dots"';
const sRaw = html.indexOf(startTag);
// 定位到行首：连同旧缩进一并替换，避免每次运行累加前导空格（历史 bug）
const s = sRaw < 0 ? -1 : html.lastIndexOf('\n', sRaw) + 1;
const e = html.indexOf(endTag);
if (s < 0 || e < 0 || e < s) { console.error('未找到轮播区块标记'); process.exit(1); }
const next = html.slice(0, s) + picks.map((g, i) => slideHTML(g, i)).join('\n') + '\n' + html.slice(e);

if (next === html) {
  if (!reused) saveState(state); // 新的一天即使内容碰巧相同，也固化轮转进度
  console.log('轮播内容无变化，跳过写入与推送');
  process.exit(0);
}
if (DRY) { console.log('--dry-run：已生成预览，未写入'); process.exit(0); }

/* 基本校验：4 张 slide、首图 eager、链接真实 */
const m = next.slice(s, next.indexOf(endTag));
if ((m.match(/class="fc-slide/g) || []).length !== 4) { console.error('slide 数量异常'); process.exit(1); }
for (const g of picks) {
  if (!fs.existsSync(path.join(root, 'a', g.id, 'index.html'))) { console.error('攻略页不存在：a/' + g.id); process.exit(1); }
  if (!fs.existsSync(path.join(root, 'assets', imageFor(g).v + '.jpg'))) { console.error('配图缺失：' + imageFor(g).v); process.exit(1); }
}
fs.writeFileSync(indexPath, next, 'utf8');
console.log('index.html 轮播已更新');
saveState(state);

/* ---- 推送：index.html + 状态文件一起上，云端/本地共用状态 ---- */
const GHPAT = process.env.GHPAT;
if (!GHPAT) { console.error('缺少 GHPAT 环境变量，已写入本地但未推送'); process.exit(1); }
const PUSH_FILES = ['index.html', STATE_REPO];
const PY_ARGS = ['build/push-via-api.py', ...PUSH_FILES];
const PUSH_ENV = { ...process.env, COMMIT_MSG: `精选推荐每日轮换 ${dateStr}：` + picks.map(g => g.title).join('、') };
let r = spawnSync('python', PY_ARGS, { stdio: 'inherit', env: PUSH_ENV });
if (r.error) r = spawnSync('python3', PY_ARGS, { stdio: 'inherit', env: PUSH_ENV });
process.exit(r.status || 0);
