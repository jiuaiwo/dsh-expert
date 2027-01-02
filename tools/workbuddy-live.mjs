#!/usr/bin/env node
/**
 * 从 WorkBuddy 新版客户端市场查询并补充专家。
 *
 * 背景：2026-10 起 WorkBuddy 的新版专家市场改走需要登录态的运营平台接口，
 * 旧的 expert-marketplace/{expert_center,internalExpert,externalExpert}.json
 * 三份 COS 清单停在 2026-10-13，不再包含新上架的专家（如「猎头顾问」）。
 *
 * 本工具借用本机已登录的 WorkBuddy 渲染进程（通过 CDP 调试端口）调用客户端
 * 自己的 `window.wb.experts.market.list` 和 `window.wb.http.post`，拿到列表与
 * 下载地址；不读取、不导出登录凭据。
 *
 * 前提：WorkBuddy 以调试端口启动。ELECTRON_RUN_AS_NODE 不要带进 GUI 启动环境：
 *   env -u ELECTRON_RUN_AS_NODE open -n "/Applications/WorkBuddy.app" \
 *     --args --remote-debugging-port=9222
 *
 * 用法：
 *   node tools/workbuddy-live.mjs search 猎头顾问
 *   node tools/workbuddy-live.mjs add flycatsoft-lie-tou-gu-wen
 *   node tools/workbuddy-live.mjs add 猎头顾问 --import
 */
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(dirname(fileURLToPath(import.meta.url)));
const TOOLS = join(HERE, "tools");
const WORKBUDDY = join(homedir(), "web", "t-team", "workbuddy-experts");
const CDP_PORT = Number(process.env.WORKBUDDY_CDP_PORT ?? "9222");
const CDP_BASE = `http://127.0.0.1:${CDP_PORT}`;
const args = process.argv.slice(2);
const has = (flag) => args.includes(flag);
const valueOf = (flag) => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : "";
};
const positionals = [];
for (let i = 0; i < args.length; i += 1) {
  if (args[i].startsWith("--")) {
    if (args[i + 1] && !args[i + 1].startsWith("--")) i += 1;
  } else positionals.push(args[i]);
}
const command = positionals[0] ?? "search";
const target = positionals.slice(1).join(" ").trim();

function die(msg) {
  process.stderr.write(`✗ ${msg}\n`);
  process.exit(1);
}

async function connectCdp() {
  let list;
  try {
    list = await (await fetch(`${CDP_BASE}/json`)).json();
  } catch {
    die(`连不上 WorkBuddy 调试端口 ${CDP_BASE}。先用带 --remote-debugging-port=${CDP_PORT} 的方式启动 WorkBuddy（见本文件头部说明）。`);
  }
  const page = list.find((x) => x.type === "page" && /index\.html/.test(x.url ?? ""));
  if (!page?.webSocketDebuggerUrl) die("没有找到 WorkBuddy 主页面（renderer index.html）");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let seq = 0;
  const pending = new Map();
  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  });
  await new Promise((res, rej) => {
    ws.addEventListener("open", res);
    ws.addEventListener("error", rej);
  });
  const call = (method, params = {}) => new Promise((res) => {
    const id = ++seq;
    pending.set(id, res);
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const r = await call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.result?.exceptionDetails) {
      throw new Error(`页面执行失败: ${JSON.stringify(r.result.exceptionDetails).slice(0, 500)}`);
    }
    const v = r.result?.result?.value;
    if (typeof v === "string") {
      try { return JSON.parse(v); } catch { return v; }
    }
    return v;
  };
  return { evaluate, close: () => ws.close() };
}

async function searchMarket(client, keyword, { pages = 1 } = {}) {
  const all = [];
  for (let page = 1; page <= pages; page += 1) {
    const expr = `(async()=>JSON.stringify(await window.wb.experts.market.list(${JSON.stringify({ keyword, page, pageSize: 100 })})))()`;
    const r = await client.evaluate(expr);
    const items = r?.items ?? [];
    all.push(...items);
    if (items.length < 100 || (r.total && all.length >= r.total)) break;
  }
  return all;
}

function printItem(it, idx = "") {
  const usage = it.useCount ?? 0;
  const name = it.displayName?.zh || it.name?.zh || "";
  const prof = it.profession?.zh || "";
  console.log(`${idx}${it.plugin}\t${it.marketExpertId}\t${name}\t${prof}\t使用 ${usage}\t更新 ${it.updatedAt ?? ""}`);
}

function safeExtractZip(zipPath, destDir) {
  const listed = spawnSync("unzip", ["-Z1", zipPath], { encoding: "utf8" });
  if (listed.status !== 0) throw new Error(`无法读取 zip 目录: ${listed.stderr.slice(0, 300)}`);
  for (const entry of listed.stdout.split(/\r?\n/).filter(Boolean)) {
    if (entry.startsWith("/") || entry.split(/[\\/]/).includes("..")) {
      throw new Error(`zip 包含不安全路径: ${entry}`);
    }
  }
  const r = spawnSync("unzip", ["-oq", zipPath, "-d", destDir], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`解包失败: ${r.stderr.slice(0, 300)}`);
}

function upsertSource(plugin, item, extractedDir) {
  const pluginJsonPath = join(extractedDir, ".codebuddy-plugin", "plugin.json");
  const pluginJson = existsSync(pluginJsonPath) ? JSON.parse(readFileSync(pluginJsonPath, "utf8")) : {};
  const dst = join(WORKBUDDY, "experts", plugin);
  if (existsSync(dst)) rmSync(dst, { recursive: true, force: true });
  mkdirSync(join(WORKBUDDY, "experts"), { recursive: true });
  cpSync(extractedDir, dst, { recursive: true });
  const agentsDir = join(dst, "agents");
  const agentFiles = existsSync(agentsDir) ? readdirSync(agentsDir).filter((f) => f.endsWith(".md")).sort() : [];
  const skillsDir = join(dst, "skills");
  const skillDirs = existsSync(skillsDir) ? readdirSync(skillsDir).filter((f) => statSync(join(skillsDir, f)).isDirectory()) : [];
  const nameZh = item.displayName?.zh || pluginJson.displayName?.zh || plugin;
  const nameEn = item.displayName?.en || pluginJson.displayName?.en || plugin;
  const descZh = item.description?.zh || pluginJson.displayDescription?.zh || "";
  const descEn = item.description?.en || pluginJson.displayDescription?.en || "";
  const entry = {
    plugin,
    id: item.marketExpertId || item.id || pluginJson.plugin || plugin,
    expertType: item.expertType || pluginJson.expertType || "agent",
    categoryId: pluginJson.categoryId || item.categoryId || "",
    name_zh: nameZh,
    name_en: nameEn,
    profession_zh: item.profession?.zh || pluginJson.profession?.zh || nameZh,
    profession_en: item.profession?.en || pluginJson.profession?.en || nameEn,
    description_zh: descZh,
    description_en: descEn,
    tags_zh: (item.tags || pluginJson.tags || []).map((t) => t.zh).filter(Boolean),
    agent_files: agentFiles,
    skill_dirs: skillDirs,
    path: `experts/${plugin}`,
    source: "workbuddy-live-market",
    updatedAt: item.updatedAt,
    version: item.version || pluginJson.version || "1.0.0",
    marketExpertId: item.marketExpertId,
  };
  const indexPath = join(WORKBUDDY, "index.json");
  const index = existsSync(indexPath) ? JSON.parse(readFileSync(indexPath, "utf8")) : { experts: [] };
  index.experts = index.experts || [];
  const i = index.experts.findIndex((e) => e.plugin === plugin);
  if (i >= 0) index.experts[i] = entry; else index.experts.push(entry);
  index.exported_count = index.experts.length;
  writeFileSync(indexPath, JSON.stringify(index, null, 2) + "\n", "utf8");
  const mergedPath = join(WORKBUDDY, "_source", "merged.json");
  if (existsSync(mergedPath)) {
    const merged = JSON.parse(readFileSync(mergedPath, "utf8"));
    merged.experts = merged.experts || [];
    const raw = {
      id: entry.id,
      categoryId: entry.categoryId,
      displayName: { zh: nameZh, en: nameEn },
      profession: { zh: entry.profession_zh, en: entry.profession_en },
      description: { zh: descZh, en: descEn },
      promptFile: `/plugins/${plugin}/agents/${agentFiles[0] ?? plugin}.md`,
      avatar: item.avatar || pluginJson.avatar || "",
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      defaultInitPrompt: item.defaultInitPrompt,
      expertType: entry.expertType,
      agentName: pluginJson.agentName || plugin,
      plugin,
      tags: item.tags || [],
      quickPrompts: item.quickPrompts || [],
      marketExpertId: entry.marketExpertId,
      _manifestPart: "workbuddy-live-market",
    };
    const j = merged.experts.findIndex((e) => e.plugin === plugin);
    if (j >= 0) merged.experts[j] = raw; else merged.experts.push(raw);
    writeFileSync(mergedPath, JSON.stringify(merged, null, 2) + "\n", "utf8");
  }
  return { dst, entry };
}

async function main() {
  if (!target) {
    console.log("用法：node tools/workbuddy-live.mjs search <关键词> | add <专家名|slug|marketExpertId> [--import]");
    console.log("（需要 WorkBuddy 以 --remote-debugging-port=9222 运行，见文件头说明）");
    return;
  }
  const client = await connectCdp();
  try {
    if (command === "search") {
      const items = await searchMarket(client, target, { pages: 3 });
      console.log(`命中 ${items.length} 个（WorkBuddy 新市场，关键词：${target}）`);
      items.slice(0, 60).forEach((it) => printItem(it));
      return;
    }
    if (command === "add") {
      let items = await searchMarket(client, target, { pages: 3 });
      const lower = target.toLowerCase();
      let exact = items.filter((it) =>
        it.plugin === target || it.marketExpertId === target || (it.displayName?.zh === target) || (it.displayName?.en === target) || (it.plugin && it.plugin.toLowerCase() === lower));
      if (exact.length === 0 && items.length === 1) exact = items;
      if (exact.length === 0 && existsSync(join(WORKBUDDY, "index.json"))) {
        const idx = JSON.parse(readFileSync(join(WORKBUDDY, "index.json"), "utf8"));
        const known = (idx.experts || []).find((e) => e.plugin === target && e.marketExpertId);
        if (known) {
          const all = await searchMarket(client, known.name_zh || target, { pages: 3 });
          exact = all.filter((it) => it.plugin === target);
        }
      }
      if (exact.length === 0) die(`未找到精确匹配「${target}」。先用 search 看候选。`);
      if (exact.length > 1) die(`「${target}」匹配到多个专家，请改用 slug 或 marketExpertId：\n${exact.map((x) => `${x.plugin}\t${x.marketExpertId}\t${x.displayName?.zh}`).join("\n")}`);
      const item = exact[0];
      const plugin = item.plugin;
      if (!/^[a-z0-9][a-z0-9-]{0,127}$/.test(plugin || "")) die(`slug 不合规：${plugin}`);
      const dl = await client.evaluate(`(async()=>JSON.stringify(await window.wb.http.post('/portal/operation-platform/market/expert/download-url',{expert_id:${JSON.stringify(item.marketExpertId)}})))()`);
      const url = dl?.data?.download_url;
      if (dl?.code !== 0 || !url) die(`取下载地址失败：${JSON.stringify(dl).slice(0, 300)}`);
      const res = await fetch(url);
      if (!res.ok) die(`下载专家包失败：HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      const tmp = mkdtempSync(join(tmpdir(), "wb-live-"));
      try {
        const zip = join(tmp, "expert.zip");
        const extract = join(tmp, "extract");
        mkdirSync(extract, { recursive: true });
        writeFileSync(zip, buf);
        safeExtractZip(zip, extract);
        const { dst } = upsertSource(plugin, item, extract);
        console.log(`✓ 已下载 ${item.displayName?.zh || plugin}（${buf.length} 字节）→ ${dst}`);
        console.log(`  marketExpertId=${item.marketExpertId}  updatedAt=${item.updatedAt}`);
        if (has("--import")) {
          const expRoot = join(HERE, "data", "experts");
          let protectedExists = false;
          for (const division of readdirSync(expRoot)) {
            if (existsSync(join(expRoot, division, plugin, ".t-team-local-override"))) { protectedExists = true; break; }
          }
          if (protectedExists && !has("--force-protected")) {
            console.log(`⚠ ${plugin} 受本地覆盖保护（含 .t-team-local-override），已跳过导入；如确需覆盖请加 --force-protected`);
            return;
          }
          const importArgs = [join(TOOLS, "import-workbuddy.py"), "--only", plugin];
          if (has("--force-protected")) importArgs.push("--force-protected");
          const r = spawnSync("python3", importArgs, { cwd: HERE, stdio: "inherit" });
          if (r.status !== 0) die(`导入失败（exit ${r.status}）`);
        } else {
          console.log(`下一步：python3 tools/import-workbuddy.py --only ${plugin}`);
        }
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
      return;
    }
    die(`未知子命令：${command}（可用：search / add）`);
  } finally {
    client.close();
  }
}

main().catch((err) => die(err?.stack || String(err)));
