#!/usr/bin/env node
/** 官方/精选口径的 WorkBuddy 市场检测：official + official_sync + featured 场景。 */
import { copyFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const HERE = dirname(dirname(fileURLToPath(import.meta.url)));
const LEDGER = join(HERE, 'tools', '.workbuddy-curated-ledger.json');
const PORT = process.env.WORKBUDDY_CDP_PORT || '9222';
let startedWorkBuddy = false;
let createdDevAuth = false;
const AUTH_DIR = join(process.env.HOME || '', '.workbuddy', 'auth');
const PROD_AUTH = join(AUTH_DIR, 'workbuddy-desktop.info');
const DEV_AUTH = join(AUTH_DIR, 'workbuddy-desktop-dev.info');
async function waitCdp() {
  for (let i = 0; i < 60; i += 1) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
      if (Array.isArray(list) && list.some((x) => x.type === 'page' && /index\.html/.test(x.url || ''))) return list;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  return null;
}
async function ensureCdp() {
  let list = await waitCdp().then((v) => v, () => null);
  if (Array.isArray(list) && list.some((x) => x.type === 'page' && /index\.html/.test(x.url || ''))) return list;
  // 没人带调试端口时，自动以调试端口启动 WorkBuddy；正在运行的普通实例先优雅退出
  const pg = spawnSync('pgrep', ['-f', '/Applications/WorkBuddy.app/Contents/MacOS/Electron'], { encoding: 'utf8' });
  if (pg.status === 0) { spawnSync('osascript', ['-e', 'tell application "WorkBuddy" to quit'], { timeout: 10000 }); await new Promise((r) => setTimeout(r, 2500)); }
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  // WorkBuddy 5.14.2 起会剥掉 --remote-debugging-port；需用 development 模式打开 CDP，
  // 但 dev 模式读独立的 workbuddy-desktop-dev.info 登录态，临时从生产登录态复制一份，结束后删除。
  if (!existsSync(DEV_AUTH) && existsSync(PROD_AUTH)) { copyFileSync(PROD_AUTH, DEV_AUTH); createdDevAuth = true; }
  spawnSync('open', ['-n', '--env', 'NODE_ENV=development', '--env', `WORKBUDDY_REMOTE_DEBUGGING_PORT=${PORT}`, '/Applications/WorkBuddy.app'], { env, timeout: 10000 });
  startedWorkBuddy = true;
  let listAfter = await waitCdp();
  if (listAfter) return listAfter;
  // 旧版本回退：直接带 --args --remote-debugging-port
  spawnSync('open', ['-n', '/Applications/WorkBuddy.app', '--args', `--remote-debugging-port=${PORT}`], { env, timeout: 10000 });
  listAfter = await waitCdp();
  return listAfter;
}
async function connect() {
  const list = await ensureCdp();
  if (!Array.isArray(list)) { process.stderr.write('✗ 官方/精选检测需要 WorkBuddy 调试端口 9222（见 tools/workbuddy-live.mjs 头部）\n'); return null; }
  const page = list.find((x) => x.type === 'page' && /index\.html/.test(x.url || ''));
  if (!page) { process.stderr.write('✗ 未找到 WorkBuddy 页面\n'); return null; }
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let seq = 0; const pending = new Map();
  ws.addEventListener('message', (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } });
  await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
  const evaluate = async (expression) => {
    const id = ++seq; const r = await new Promise((res) => { pending.set(id, res); ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } })); });
    if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 400));
    const v = r.result?.result?.value; return typeof v === 'string' ? JSON.parse(v) : v;
  };
  return { evaluate, close: () => ws.close() };
}
async function fetchCurated(c) {
  // 官方同步列表在分页边界会因排序并列抖动出现重复并漏项：不能只信单一排序。
  // 这里对 default / reco_rank / use_count 三种排序各拉一遍全部分页，再在 Node 侧按 expert_id 取并集。
  const expr = `(async()=>{for(let i=0;i<60&&!(window.wb&&window.wb.http);i++)await new Promise(r=>setTimeout(r,500));if(!(window.wb&&window.wb.http))throw new Error('WorkBuddy 桥接未就绪');const P='/portal/operation-platform/market/expert/list';const out=[];const variants=[{},{sort_by:'reco_rank',sort_order:'desc'},{sort_by:'use_count',sort_order:'desc'}];for(const extra of variants){for(const src of ['official','official_sync']){let got=0;for(let page=1;page<=10;page++){const r=await window.wb.http.post(P,{page,page_size:100,source:src,...extra});const d=r?.data||{};const ex=d.experts||[];for(const e of ex)out.push({id:e.expert_id,plugin:e.plugin_name,agent:e.agent_name,version:e.version,updatedAt:e.updated_at,name:e.display_name_zh,source:src});got+=ex.length;if(ex.length<100||got>=(d.total_count??0))break;}}}const f=await window.wb.http.post('/api/v2/open-platform/featured',{});for(const s of (f?.data?.scenes||[]))for(const e of (s.experts||[]))out.push({id:e.expert_id,plugin:e.plugin_name,agent:e.agent_name,version:e.version,updatedAt:e.updated_at,name:e.display_name_zh,source:'featured:'+e.source});return JSON.stringify(out)})()`;
  const raw = await c.evaluate(expr);
  if (!Array.isArray(raw)) throw new Error('WorkBuddy 返回了非数组结果（raw=' + typeof raw + '）');
  const map = new Map();
  for (const e of raw) if (e && e.id && !map.has(e.id)) map.set(e.id, e);
  return map;
}
/** 只关「这次检测自己拉起来的」WorkBuddy：用完即退，不把窗口留给用户（2026-12-24 修）。 */
async function stopWorkBuddyIfStarted() {
  if (createdDevAuth) { try { unlinkSync(DEV_AUTH); } catch {} createdDevAuth = false; }
  if (!startedWorkBuddy) return;
  startedWorkBuddy = false;
  spawnSync('osascript', ['-e', 'tell application "WorkBuddy" to quit'], { timeout: 10000 });
  for (let i = 0; i < 20; i += 1) {
    await new Promise((r) => setTimeout(r, 500));
    const pg = spawnSync('pgrep', ['-f', '/Applications/WorkBuddy.app/Contents/MacOS/Electron'], { encoding: 'utf8' });
    if (pg.status !== 0) return;
  }
  spawnSync('pkill', ['-f', '/Applications/WorkBuddy.app/Contents/MacOS/Electron'], { timeout: 5000 });
  process.stderr.write('⚠ 用完的 WorkBuddy 未能在 10 秒内退出，已强制结束\n');
}
const c = await connect().catch((e) => { process.stderr.write(`✗ 连接 WorkBuddy 失败：${e?.message || e}\n`); return null; });
if (!c) { await stopWorkBuddyIfStarted(); process.exit(1); }
try {
  const now = await fetchCurated(c);
  const prev = existsSync(LEDGER) ? JSON.parse(readFileSync(LEDGER, 'utf8')).entries || {} : {};
  if (Object.keys(prev).length === 0) {
    writeFileSync(LEDGER, JSON.stringify({ createdAt: new Date().toISOString(), scope: 'official + official_sync + featured', entries: Object.fromEntries(now) }, null, 2) + '\n');
    console.log(`已建立官方/精选账本（${now.size} 位）`);
  } else {
    const added = [], updated = [], removed = [];
    for (const [id, e] of now) {
      const p = prev[id];
      if (!p) added.push(e);
      else if (p.version !== e.version || p.updatedAt !== e.updatedAt) updated.push(e);
    }
    for (const [id, e] of Object.entries(prev)) if (!now.has(id)) removed.push({ id, ...e });
    if (!existsSync(LEDGER)) writeFileSync(LEDGER, JSON.stringify({ createdAt: new Date().toISOString(), scope: 'official + official_sync + featured', entries: Object.fromEntries(now) }, null, 2) + '\n');
    if (added.length + updated.length + removed.length === 0) { console.log(`✓ 官方/精选无变化（${now.size} 位）`); }
    else {
      console.log(`官方/精选有变化：新增 ${added.length}、更新 ${updated.length}、下架 ${removed.length}（当前 ${now.size} 位）`);
      for (const e of added.slice(0, 30)) console.log(`  新增 ${e.plugin} | ${e.name} | ${e.source}`);
      for (const e of updated.slice(0, 30)) console.log(`  更新 ${e.plugin} | ${e.name} | ${prev[e.id]?.version} → ${e.version}`);
      for (const e of removed.slice(0, 30)) console.log(`  下架 ${e.plugin} | ${e.name}`);
    }
  }
} finally {
  c.close();
  await stopWorkBuddyIfStarted();
}
