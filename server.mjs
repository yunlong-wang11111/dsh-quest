#!/usr/bin/env node
// quest 服务 —— 任务线编排核心（P1：账本+作业执行+预检+判定器；P2：worker 子会话；P3：QQ 推送）
//
// 字段说明与任务线格式：见 PLAN-TEMPLATE.md；通知出口与监督器：见 README.md
// 数据目录：~/.dsh/quests/<wsKey>/（plan.md + ledger.jsonl + logs/ + state.json）
// 端口：默认 3110，仅绑定 127.0.0.1；token 首启生成于 ~/.dsh/quests/.token
//
// 2026-09-08 P1-P3 实现。协议/会话能力复用今晚移植的 dsh-client-v2（0.1.2 @Remote 网关）。

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { exportSessionArchive } from './session-export.mjs';
import { createSessionIndex, decodeDirName, isSubagentId } from './lib/session-index.mjs';
import { buildTechRadar } from './lib/tech-radar.mjs';
import { completeText, workerViaBackend, fixerViaBackend, describeBackends } from './backends.mjs';
import { sendText, sendImage, notifyKind, isRetryable } from './notify.mjs';
import { offerResume, markResumed } from './resume.mjs';
import { parseSuccessClaims, checkClaims } from './success.mjs';

const QUEST_HOME = path.join(os.homedir(), '.dsh', 'quests');

// ── 命令行/环境覆盖（沙盒实例隔离用）：--home --port --dsh --dsh-log --------
const argOf = (name, def) => {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
};
const HOMEOverride = argOf('--home', process.env.QUEST_HOME || QUEST_HOME);
const CONFIG_PATH = path.join(HOMEOverride, 'quest-config.json');
const TOKEN_PATH = path.join(HOMEOverride, '.token');

// ── 配置 ────────────────────────────────────────────────────────────────
fs.mkdirSync(HOMEOverride, { recursive: true });
if (!fs.existsSync(CONFIG_PATH)) {
  // 默认配置必须"开箱可用"：只留真正需要的键，且都指向通用默认值。
  // 通知出口默认关闭（provider 无关，配法见 README「通知出口」）——不预置任何 IM 桥路径。
  fs.writeFileSync(CONFIG_PATH, JSON.stringify({
    port: 3110,
    // worker 总结会话要连的 DSH 地址（DSH 默认端口 3080）；token 见下
    dshBaseUrl: 'http://127.0.0.1:3080',
    dshToken: '',
    workerPreset: 'quest-worker',
    fixerPreset: 'quest-fixer',
    // 通知出口：off（默认）| bridge（任意 POST /api/send/private 的通知端）| webhook（任意 HTTP 端点）
    notify: { kind: 'off' },
    // 静默判定：账本安静这么多分钟且没有在跑的节点 → 推一条收敛通知（回答是不是真都完成了）
    quietMinutes: 10,
    // 工作区活跃度窗口（分钟）：最近这么多分钟内有文件被改 → 说明"有人正在改代码"
    wsActivityMinutes: 15,
  }, null, 2));
  console.log(`[quest] 已生成默认配置 ${CONFIG_PATH}（通知出口默认关闭，配法见 README「通知出口」）`);
}
const CFG = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
CFG.port = Number(argOf('--port', CFG.port));
CFG.dshBaseUrl = argOf('--dsh', CFG.dshBaseUrl);
CFG.dshTokenLog = argOf('--dsh-log', CFG.dshTokenLog);
if (!fs.existsSync(TOKEN_PATH)) fs.writeFileSync(TOKEN_PATH, crypto.randomBytes(24).toString('base64url'));
const QUEST_TOKEN = fs.readFileSync(TOKEN_PATH, 'utf8').trim();

const log = (...a) => console.log(`[quest ${new Date().toISOString().slice(11, 19)}]`, ...a);

// 2026-09-10 护栏：async executor 里的未捕获异常不会 reject Promise 而是变成 unhandledRejection，
// Node 默认直接杀进程——一次派发 bug 不该带走整个服务（今天就这样静默死了两小时）。
process.on('unhandledRejection', (e) => { log('unhandledRejection（已拦截，服务继续）:', String(e?.stack || e).slice(0, 300)); });
process.on('uncaughtException', (e) => { log('uncaughtException（已拦截，服务继续）:', String(e?.stack || e).slice(0, 300)); });


// ── 账本 ────────────────────────────────────────────────────────────────
// /mnt/c/Users/x（WSL 视角）与 C:\\Users\\x（Windows 视角）是同一个目录——
// 若不归一，同一条任务线会分裂成两个工作区（曾表现为"任务被吞"：quick 任务落在 /mnt/c 的 wsKey 下，
// 而主对话查的是 Windows 路径的 wsKey，看不见）。
const normalizeWs = (ws) => {
  let s = String(ws || '').trim();
  const m = s.match(/^\/mnt\/([a-zA-Z])(\/.*)?$/);
  if (m) s = m[1].toUpperCase() + ':' + (m[2] || '/');
  return s;
};
const wsKeyOf = (ws) => normalizeWs(ws).replace(/\\/g, '/').replace(/\/+$/, '').replace(/[:/]/g, (c) => (c === ':' ? '' : '-'));

function dirOf(wsKey) {
  const d = path.join(HOMEOverride, wsKey);
  fs.mkdirSync(path.join(d, 'logs'), { recursive: true });
  return d;
}

/** plan.md 解析：`---node: <id>---` 分节，字段 key: value，handoff: | 为多行块。 */
/**
 * 把用户/AI 写的节点 id 解析成真 id：支持唯一后缀或唯一片段（像 git 的短哈希）。
 * 返回 { id } 或 { error, matches }。2026-09-14：有人用短后缀取消，原样写进账本 → 冒出幽灵节点。
 */
function resolveNodeId(ids, wanted) {
  const w = String(wanted || '').trim();
  if (!w) return { error: '缺少 node' };
  if (ids.includes(w)) return { id: w };
  const hits = ids.filter((id) => id.endsWith(w) || id.includes(w));
  if (hits.length === 1) return { id: hits[0], resolvedFrom: w };
  if (hits.length > 1) return { error: `节点片段「${w}」不唯一，候选：${hits.slice(0, 5).join('、')}`, matches: hits.slice(0, 5) };
  return { error: `没有节点匹配「${w}」`, matches: [] };
}

function parsePlan(markdown) {
  const errors = [];
  const meta = {};
  const nodes = [];
  const lines = String(markdown || '').split(/\r?\n/);
  let cur = null;
  let handoffMode = false;
  for (const line of lines) {
    const m = line.match(/^---node:\s*(\S+)---\s*$/);
    if (m) {
      if (cur) nodes.push(cur);
      cur = { id: m[1], command: '', cwd: '', expectMinutes: 30, timeoutSeconds: 0, success: '', quiet: false, needsExecution: false, handoff: '', after: [], manual: false, autoFix: false, fixBudget: 2, when: '', watchLog: '', watchIntervalMinutes: 10, watchRules: [], maxLogMB: 0, pushImages: 2, shell: '', resumeOnBoot: undefined, freezeOn: '', intent: '', draft: false };
      handoffMode = false;
      continue;
    }
    if (!cur) {
      const kv = line.match(/^([a-zA-Z_]+):\s*(.*)$/);
      if (kv && ['workspace', 'title', 'shell', 'resume_on_boot', 'freeze_on'].includes(kv[1])) meta[kv[1]] = kv[2].trim();
      // 没写 title: 时，取第一个 Markdown 一级标题当标题（模板惯例是 "# 任务线：<名字>"）
      const h = line.match(/^#\s+(.+)$/);
      if (h && !meta.heading) meta.heading = h[1].replace(/^\s*任务线[：:]\s*/, '').trim().slice(0, 40);
      continue;
    }
    if (handoffMode) {
      if (/^[a-zA-Z_]+:\s/.test(line)) handoffMode = false;
      else { cur.handoff += line + '\n'; continue; }
    }
    const kv = line.match(/^([a-zA-Z_]+):\s*(.*)$/);
    if (!kv) continue;
    const [, k, v] = kv;
    switch (k) {
      case 'command': cur.command = v.trim(); break;
      case 'intent': cur.intent = v.trim(); break;   // 2026-10-10 意图节点：只声明要做什么，代码/命令由施工方（子对话）写完 quest_specify 回填
      case 'cwd': cur.cwd = v.trim(); break;
      case 'expect_minutes': cur.expectMinutes = Number(v) || 30; break;
      case 'timeout_seconds': cur.timeoutSeconds = Number(v) || 0; break;
      case 'success': cur.success = v.trim(); break;
      case 'quiet': cur.quiet = v.trim() === 'true'; break;
      case 'needs_execution': cur.needsExecution = v.trim() === 'true'; break;
      case 'after': cur.after = v.split(',').map((x) => x.trim()).filter(Boolean); break;
      case 'manual': cur.manual = v.trim() === 'true'; break;
      case 'auto_fix': cur.autoFix = v.trim() === 'true'; break;
      case 'fix_budget': cur.fixBudget = Number(v) || 2; break;
      case 'max_log_mb': cur.maxLogMB = Number(v) || 0; break; // 0 = 默认 256MB
      case 'progress_minutes': cur.progressMinutes = Number(v) || 0; break; // 2026-09-24 F1：进度推送周期（分钟，0=关）——服务端定时把日志尾摘要推给派发者，替代 AI 轮询
      case 'push_images': cur.pushImages = Number(v) || 0; break; // 成功后直推 QQ 的图片数上限，0 = 关
      case 'shell': cur.shell = v.trim().toLowerCase() === 'wsl' ? 'wsl' : 'windows'; break;
      case 'resume_on_boot': cur.resumeOnBoot = v.trim() === 'true'; break; // 开机中断后允许一键续跑（默认关）
      case 'no_checkpoint': cur.noCheckpoint = v.trim() === 'true'; break; // 显式声明不需要断点（屏蔽第一二层提醒） // wsl = 在 WSL(Ubuntu) 里跑（bash 语法，Linux 路径）
      case 'freeze_on': cur.freezeOn = v.trim().toLowerCase() === 'hard-fail-only' ? 'hard-fail-only' : 'any-fail'; break; // ②c：只有真失败（崩溃/超时/取消）才冻结下游，suspect 放行
      case 'when': cur.when = v.trim(); break;
      case 'watch_log': cur.watchLog = v.trim(); break;
      case 'watch_interval_minutes': cur.watchIntervalMinutes = Number(v) || 10; break;
      case 'watch_rules':
        // 每行一条：if=正则 ; confirm=N ; action=notify|kill（分号分隔，if 必填）
        for (const rl of v.split(/;(?=\s*if=)/)) {
          const t = rl.trim();
          if (!t) continue;
          const ifM = t.match(/if=([^;]+)/);
          const confM = t.match(/confirm=(\d+)/);
          const actM = t.match(/action=(notify|kill)/);
          if (ifM) cur.watchRules.push({ if: ifM[1].trim(), confirm: Number(confM?.[1]) || 2, action: actM?.[1] || 'notify', hits: 0 });
        }
        break;
      case 'handoff':
        if (v.trim() === '|' || v.trim() === '') handoffMode = true;
        else cur.handoff = v.trim() + '\n';
        break;
    }
  }
  if (cur) nodes.push(cur);
  meta.title = meta.title || meta.heading || '';
  // shell 解析优先级：节点级 > plan 级（meta）> windows。plan 头写一次 shell: wsl = 整条任务线默认进 WSL。
  for (const n of nodes) n.shell = n.shell === 'wsl' ? 'wsl' : (meta.shell === 'wsl' ? 'wsl' : 'windows');
  for (const n of nodes) if (n.resumeOnBoot === undefined) n.resumeOnBoot = meta.resume_on_boot === 'true';
  // ②c freeze 策略继承：节点级 > plan 级 > any-fail（默认行为与旧版一致，老 plan 不受影响）
  for (const n of nodes) if (!n.freezeOn) n.freezeOn = meta.freeze_on === 'hard-fail-only' ? 'hard-fail-only' : 'any-fail';
  for (const n of nodes) {
    // 2026-10-10 意图节点：intent 在、command 空 → 合法（draft，待施工回填）；两者皆空才报错。
    // 动机（用户洞察）：主对话"代码写好了不如直接 run"⇒ plan 被绕开——让 plan 的写入时机提前到
    // "想清楚要什么"，写码下放给子对话，回填命令后节点才可派发。
    if (!n.command && n.intent) n.draft = true;
    else if (!n.command) errors.push(`节点 ${n.id} 缺 command（或改写 intent: <要做什么> 作为意图节点，待施工方 quest_specify 回填）`);
    if (!n.cwd) n.cwd = meta.workspace || '';
  }
  return { meta, nodes, errors };
}

/**
 * 覆盖前把旧 plan.md 存档到 <wsDir>/plans/（2026-09-14 用户需求：一次科研里会有很多个短流程 plan
 * ——生成数据/训练/后处理/评估/可视化——每次一份，做完就该能回看；而一个工作区只有一份 plan.md，
 * 不存档 = 覆盖即永久丢失依赖关系（箭头）与 handoff）。
 * 只存"有条目节点"的 plan：快速单发自动补的空壳不值一存。绝不覆盖已有存档（同一毫秒也加后缀）。
 */
function archivePlanIfNeeded(wsKey) {
  try {
    const dir = dirOf(wsKey);
    const f = path.join(dir, 'plan.md');
    if (!fs.existsSync(f)) return null;
    const md = fs.readFileSync(f, 'utf8');
    const parsed = parsePlan(md);
    if (!parsed.nodes.length) return null;
    const pd = path.join(dir, 'plans');
    fs.mkdirSync(pd, { recursive: true });
    const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const title = String(parsed.meta?.title || 'plan').replace(/[^\p{L}\p{N}_-]+/gu, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'plan';
    let out = path.join(pd, `${ts}__${title}__${parsed.nodes.length}n.md`);
    for (let i = 2; fs.existsSync(out) && i < 50; i++) out = path.join(pd, `${ts}__${title}__${parsed.nodes.length}n-${i}.md`);
    fs.writeFileSync(out, md, 'utf8');
    return out;
  } catch (e) { log('存档 plan 失败:', e?.message); return null; }
}

/** 状态推导：从 ledger 事件流重建各节点当前状态。 */
function buildState(wsKey) {
  const dir = dirOf(wsKey);
  const state = { nodes: {}, updated: new Date().toISOString() };
  try { state.plan = fs.readFileSync(path.join(dir, 'plan.md'), 'utf8'); } catch { state.plan = null; }
  try {
    const lines = readLedgerEvents(wsKey).filter(Boolean);
    state.lineEvents = [];
    let planEpoch = 0;   // 计划纪元：每建一次计划 +1；修复次数只认当前纪元（见下方 fix.attempt）
    const declaredIds = new Set();
    if (state.plan) { try { for (const n0 of parsePlan(state.plan).nodes) declaredIds.add(n0.id); } catch {} }
    for (const l of lines) {
      let e = l; if (!e) continue;
      if (!e.node) {
        state.lineEvents.push(e);
        // quest 自己的记账事件（line.quiet/line.concluded）不算"工作区活动"——否则静默通知
        // 一推、活动时钟立刻被自己刷新，状态又变回"不静默"（实测踩到过）。
        // 2026-09-18：排除清单改前缀匹配——notify.*（converge/worker/fail-batch/escalate-revived）
        // 与 fix.session 全是记账类事件，不该算"工作区还有活动"（notify.converge.worker 曾把
        // lastLineEventAt 永远顶新，静默判定死活不触发，quiet-signal/dsh-session-activity 双测抓出）。
        if (e.at && !/^(line\.quiet|line\.concluded|notify\.|fix\.)/.test(String(e.t))) state.lastLineEventAt = e.at;
        // 新 plan = 新预算。2026-11-30 性能修复：原写法是在这里把**当时所有节点**遍历一遍清零
        // fixCount——quick 单发每次都建计划（大账本里已有 3500+ 次），节点又多到 3600 个，
        // 于是变成 3500×3600≈六百多万次循环。CPU 剖析实测它占 /api/status 总耗时的 90%。
        // 改为"计划纪元"：这里只把纪元 +1，统计修复次数时只认当前纪元（见 fix.attempt 与收尾），
        // 算出来的 fixCount 与原来逐一清零完全等价。
        if (e.t === 'plan.created' || e.t === 'plan.reloaded') planEpoch += 1;
        // 收线留痕（/api/close-line）：控制台据此显示"这条线已收"，不必靠人去记
        if (e.t === 'plan.closed') { state.closedAt = e.at; state.closedReason = e.reason || ''; }
        continue;
      }
      // 只有"派发"事件才有资格新建节点。别的带 node 的事件（cancel.fallback、旧版写入的短后缀 id、
      // 任何异常/手写行）只能更新**已存在**的节点——否则会凭空长出 pending 幽灵节点：它永不终结，
      // 于是 line.active 永远非 0 ⇒ 收敛信号永不触发、控制台明细多出重复条目。
      // 2026-09-14 实测：两条旧版短 id cancel.fallback 让真实在跑 1 个虚报成 active=3。
      // 例外：**plan.md 里声明过的节点**天然"已知"——冻结/等待派发的节点（node.frozen/node.ready…）
      // 没有派发记录，靠这些事件更新状态，不能当幽灵丢掉。
      const CREATES_NODE = e.t === 'node.dispatched' || e.t === 'quick.dispatched' || declaredIds.has(e.node);
      const n = state.nodes[e.node] ?? (CREATES_NODE ? (state.nodes[e.node] = { status: 'pending', events: [] }) : null);
      if (!n) { if (e.at) state.lastLineEventAt = e.at; continue; }   // 认不出所属节点的历史事件：只当活动，不建节点
      n.events.push(e.t);
      n.lastEventAt = e.at;
      // 终态时间只认**第一次**（原始跑完的时刻）。重判会补一条 node.completed，若让它覆盖终点时间，
      // 控制台就会把"重判时刻"当"完成时刻"显示（2026-09-14：4 个昨夜跑完的节点显示成今早 10:35）。
      if (!n.endedAt && ['node.completed', 'node.failed', 'node.timeout', 'node.frozen', 'node.cancelled', 'node.skipped'].includes(e.t)) n.endedAt = e.at;
      if (e.t === 'node.rejudged') n.rejudgedAt = e.at;
      if (e.t === 'node.dispatched') { n.status = 'running'; n.jobId = e.jobId; n.pid = e.pid; n.logTs = e.logTs; n.startedAt = e.at; n.verdict = undefined; n.via = undefined; n.detail = undefined; n.summary = undefined; }
      if (e.t === 'fix.attempt') {
        // 修复次数按计划纪元计：跨过一次建计划就从 0 重新数（等价于原来"建计划时全体清零"）
        if (n.fixEpoch !== planEpoch) { n.fixCount = 0; n.fixEpoch = planEpoch; }
        n.fixCount += 1; n.fixing = true;
      }
      if (e.t === 'fix.reported') { n.lastFix = e.changes; n.fixing = false; }
      if (e.t === 'fix.stopped') { n.fixing = false; n.fixStopped = e.reason; }
      if (e.t === 'node.preflight-failed') { n.status = 'failed'; n.verdict = 'preflight-failed'; n.detail = e.error; }
      if (e.t === 'node.exited') { n.exitCode = e.code; n.runSeconds = e.runSec; }
      if (e.t === 'node.judged') { n.verdict = e.verdict; n.via = e.via; n.file = e.file || null; if (e.detail) n.judgeDetail = e.detail; }
      if (e.t === 'worker.reported') { n.summary = e.summary; }
      if (e.t === 'node.completed') { n.status = 'completed'; n.completedAt = e.at; }
      if (e.t === 'node.failed') n.status = 'failed';
      if (e.t === 'node.timeout') { n.status = 'timeout'; n.verdict = 'timeout'; n.via = e.via || '超时被杀'; }
      if (e.t === 'node.frozen') { n.status = 'frozen'; n.detail = e.reason; }
      if (e.t === 'node.ready') { n.status = 'ready'; }
      if (e.t === 'node.unfrozen') { n.status = 'pending'; n.verdict = undefined; n.via = undefined; n.detail = undefined; }
      if (e.t === 'node.resumed') { n.resumeCount = (n.resumeCount ?? 0) + 1; }
      if (e.t === 'node.interrupted') n.interrupted = true;        // 幂等：已提示过就不再提示
      if (e.t === 'node.dispatched') n.interrupted = false;         // 重派后重新允许提示
      if (e.t === 'node.cancelled') { n.status = 'cancelled'; n.verdict = 'cancelled'; n.detail = e.reason; }
      if (e.t === 'node.skipped') { n.status = 'skipped'; n.detail = e.reason; }
      if (e.t === 'node.metrics') { n.metrics = e.metrics; }
      if (e.t === 'watch.warn') { n.watchWarns = (n.watchWarns ?? 0) + 1; }
      if (e.t === 'watch.kill') { n.watchKilled = e.rule; }
      // ②c：上游只是"疑似"被放行——不阻塞，但要在 progress.md 里留痕，AI 扫一眼就知道该查谁
      if (e.t === 'node.soft-pass') { n.softPass = e.upstream || []; }
      // quick 单发的车道/命令要从账本恢复：重启对账时若不知道它是 WSL 车道，会按 Windows 去找 pid
      // → 明明还在跑的 WSL 任务被判"进程已消失"（2026-09-14 实测踩到，两个假失败）
      if (e.t === 'quick.dispatched') {
        n.shell = e.shell || 'windows';
        if (e.cwd) n.cwd = e.cwd;
        if (e.command) n.command = e.command;
        if (e.expectMinutes != null) n.expectMinutes = e.expectMinutes;
        if (e.success) n.success = e.success;
      }
    }
    // 收尾：纪元落后于当前计划的节点，修复次数按 0 算（等价于原来被建计划事件清零）；
    // fixEpoch 只是内部记账用，不往外露。
    for (const n of Object.values(state.nodes)) { if (n.fixEpoch !== planEpoch) n.fixCount = 0; delete n.fixEpoch; }
  } catch {}
  return state;
}

function appendEvent(wsKey, e) {
  const dir = dirOf(wsKey);
  lastActiveWs = wsKey; // P3：任何活动都刷新"最近工作区"
  e.at = new Date().toISOString();
  fs.appendFileSync(path.join(dir, 'ledger.jsonl'), JSON.stringify(e) + '\n');
  events.push({ ...e });
  wakeEventWaiters();
  // 2026-10-12 性能修复②：这里原来为了一行日志装饰（"→ 状态"）做全量 buildState——
  // 32885 行账本回放 ~1.7s CPU，而 probe 高峰期每 6 秒来 2 条事件 ⇒ 事件循环常年被占，
  // 表现为"任务很少也服务不可达"。日志状态改为按需查（quest_status），append 只记账。
  if (e.node) log(e.t, e.node);
}

/**
 * 账本增量读缓存（2026-10-10 性能修复）：ledger 已到 6.7MB/2.9 万行，而 buildState/buildSpawns
 * 等 17 处每次都全量 readFileSync + 逐行 parse，同步阻塞事件循环 ~1.5s/次；appendEvent 自己又调
 * buildState，COMSOL 任务日志高峰期连环触发，把排队的 HTTP 请求卡到 60s+ —— MCP 侧表现为
 * "quest 服务不可达：This operation was aborted"（实测非宕机，缓过来后 1.5s 正常响应）。
 * 账本只增不删 ⇒ 按 size 增量续读安全；size 变小（截断/轮转/人工清理）→ 整读重来。
 * 返回行字符串数组的副本（消费方保留各自的 parse/遍历逻辑，语义零改动）。
 */
const ledgerLinesCache = new Map(); // wsKey -> { size, lines: [string] }
function readLedgerLines(wsKey) {
  const p = path.join(dirOf(wsKey), 'ledger.jsonl');
  let st; try { st = fs.statSync(p); } catch { return []; }
  let c = ledgerLinesCache.get(wsKey);
  if (!c || st.size < c.size) {
    let lines;
    try { lines = fs.readFileSync(p, 'utf8').split(/\r?\n/); } catch { return []; }
    while (lines.length && lines[lines.length - 1] === '') lines.pop();
    c = { size: st.size, lines };
    ledgerLinesCache.set(wsKey, c);
    return lines.slice();
  }
  if (st.size === c.size) return c.lines.slice();
  let buf = Buffer.alloc(st.size - c.size);
  const fh = fs.openSync(p, 'r');
  try { fs.readSync(fh, buf, 0, buf.length, c.size); } finally { fs.closeSync(fh); }
  const chunk = buf.toString('utf8');
  let consumed = chunk, held = '';
  if (!consumed.endsWith('\n')) {   // 防御半行：只消费到最后的完整行，剩余字节留给下次
    const i = consumed.lastIndexOf('\n');
    if (i < 0) return c.lines.slice();
    held = consumed.slice(i + 1);
    consumed = consumed.slice(0, i + 1);
  }
  const add = consumed.split(/\r?\n/);
  while (add.length && add[add.length - 1] === '') add.pop();
  const c2 = { size: st.size - Buffer.byteLength(held, 'utf8'), lines: c.lines.concat(add) };
  ledgerLinesCache.set(wsKey, c2);
  return c2.lines.slice();
}

/**
 * 解析后的事件缓存（2026-11-30 性能修复）：账本只解析一次，之后只解析新增的行。
 *
 * 事故：单个大账本长到 6 万行后，/api/status 一次要 3.5 秒 CPU——buildState、writeProgress、
 * buildSpawns、buildExternalTasks 等 17 处各自把整本账本 JSON.parse 一遍，一次查询新造几十万个
 * 对象，进程堆到 800MB 后垃圾回收占了大头。期间事件循环被占死，别的请求全部排队。
 * 现在 18 个调用点共用这一份解析结果：行数组长了只解析新增的行。
 * 缓存失效条件：账本变小（截断/轮转/人工清理），或首行、缓存末行对不上（账本被整个换掉）。
 * 返回数组副本，调用方随便 filter/slice，但不要改事件对象本身。
 */
const ledgerEventsCache = new Map(); // wsKey -> { size, first, last, events: [object|null] }
function readLedgerEvents(wsKey) {
  const lines = readLedgerLines(wsKey);
  const size = ledgerLinesCache.get(wsKey)?.size ?? -1;
  let c = ledgerEventsCache.get(wsKey);
  const n = c ? c.events.length : 0;
  const consistent = !!c && size >= c.size && lines.length >= n
    && lines[0] === c.first && (n === 0 || lines[n - 1] === c.last);
  if (!consistent) {
    c = { size, first: lines[0], last: null, events: [] };
    ledgerEventsCache.set(wsKey, c);
  }
  for (let i = c.events.length; i < lines.length; i++) {
    let ev; try { ev = JSON.parse(lines[i]); } catch { ev = null; }   // 坏行记 null，语义同原先的 continue
    c.events.push(ev);
  }
  c.size = size;
  c.last = lines.length ? lines[lines.length - 1] : null;
  return c.events.slice();
}

const events = []; // 内存事件环形（供 /api/events 拉取）
let lastActiveWs = ''; // P3：QQ 命令免带 ws 参数用的"最近活跃工作区"
const eventWaiters = [];
const wakeEventWaiters = () => { for (const w of eventWaiters.splice(0)) w(); };

// ── 实验登记簿（#1）+ 环境指纹（#2）（2026-09-29）──────────────────────────────
// 设计：机器记骨架，agent 补灵魂。节点终态时自动追加一条骨架记录（命令/车道/环境指纹/
// 判定——机器都知道）；假设/指标/结论只有 agent 知道，由 quest_exp_log 以 note 追加到
// 同一条 exp 上。文件 append-only 永不改写（事件溯源，与账本同哲学）——翻页后的新会话
// 用 quest_exp_query 查历史，而不是重读归档。错误的数字也照记（它是数据），
// 但数值门禁（#3）另行设计，登记簿本身不阻断任何东西。
function expPathOf(wsKey) { return path.join(dirOf(wsKey), 'experiments.jsonl'); }
function readExps(wsKey) {
  try {
    return fs.readFileSync(expPathOf(wsKey), 'utf8').split('\n').filter(Boolean)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}
function appendExp(wsKey, entry) {
  fs.mkdirSync(dirOf(wsKey), { recursive: true });
  fs.appendFileSync(expPathOf(wsKey), JSON.stringify(entry) + '\n');
}
// 环境指纹（#2）：解释器版本（白名单判定，绝不执行任意首词）+ git HEAD（没有则 null）。
// 全部 3 秒超时、彻底容错——指纹采不到不能影响节点收尾（复现凭证是加分项不是门）。
async function envFingerprint(command, cwd) {
  const fp = {};
  const interp = String(command || '').trim().split(/\s+/)[0]?.replace(/^["']|["']$/g, '') || '';
  const known = /^(node|python|python3|py|python\.exe|py\.exe)$/i.test(interp)
    || /[\\/](node|python|python3|py)(\.exe)?$/i.test(interp);
  if (known) {
    fp.interpreter = interp;
    try {
      const v = await new Promise((resolve) => {
        execFile(interp, ['--version'], { timeout: 3000, windowsHide: true }, (err, stdout, stderr) => resolve(err ? null : String(stdout || stderr || '').trim()));
      });
      if (v) fp.version = v.slice(0, 120);
    } catch {}
  }
  try {
    const head = await new Promise((resolve) => {
      execFile('git', ['-C', cwd || '.', 'rev-parse', '--short', 'HEAD'], { timeout: 3000, windowsHide: true }, (err, stdout) => resolve(err ? null : String(stdout || '').trim()));
    });
    fp.git = head || null; // 非 git 工作区（如 piml 22G）明确记 null，与"没采到"区分
  } catch { fp.git = null; }
  return fp;
}
// 终态自动登记骨架（fire-and-forget，全容错，永不抛）
async function registerExperiment(wsKey, node, j, runSec) {
  if (!node?.command) return;
  const exp = `e${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
  const env = await envFingerprint(node.command, node.cwd);
  const claims = Array.isArray(node.success) ? node.success.filter((c) => typeof c === 'string' && /[/\\]/.test(c)).slice(0, 10) : [];
  appendExp(wsKey, {
    kind: 'auto', exp, at: new Date().toISOString(), node: node.id,
    title: node.title || '', command: node.command, shell: node.shell || 'windows',
    cwd: node.cwd || '', verdict: j?.verdict || '', runSec: Math.round(runSec || 0),
    env, artifacts: claims,
  });
}
// 查询视图：把 auto/manual 骨架与其后的 note 按时间顺序折叠成单条实验
function foldExps(records) {
  const byExp = new Map();
  for (const r of records) {
    if (r.kind === 'auto' || r.kind === 'manual') {
      byExp.set(r.exp, { exp: r.exp, at: r.at, node: r.node || '', title: r.title || '', command: r.command || '', shell: r.shell || '', cwd: r.cwd || '', verdict: r.verdict || '', runSec: r.runSec ?? null, env: r.env || {}, artifacts: r.artifacts || [], hypothesis: '', config: '', metrics: null, conclusion: '', direction: '', noteCount: 0, lastNoteAt: null });
    } else if (r.kind === 'note') {
      const tgt = byExp.get(r.exp);
      if (!tgt) continue;
      for (const k of ['hypothesis', 'config', 'conclusion', 'direction']) if (r[k]) tgt[k] = r[k];
      if (r.metrics && typeof r.metrics === 'object') tgt.metrics = r.metrics;
      tgt.noteCount += 1; tgt.lastNoteAt = r.at;
    }
  }
  return [...byExp.values()];
}

// ── 未读收件箱（主会话 quest_status 时消费）────────────────────────────
const inbox = [];
const pushInbox = (msg) => { inbox.push({ ts: Date.now(), ...msg }); if (inbox.length > 50) inbox.shift(); };

/** 尾部读取：日志可能被允许涨到几百 MB，绝不能整读进内存。
 *  cmd.exe 中文输出默认 GBK（chcp 936）：先按 UTF-8 解，出乱码替换符就换 GBK 重解——
 *  否则"训练完成"这类中文关键词判定在 Windows 上永远失灵。 */
function readTail(file, bytes = 4096) {
  try {
    const size = fs.statSync(file).size;
    const fh = fs.openSync(file, 'r');
    const buf = Buffer.alloc(Math.min(bytes, size));
    fs.readSync(fh, buf, 0, buf.length, Math.max(0, size - buf.length));
    fs.closeSync(fh);
    let text = buf.toString('utf8');
    if (text.includes('\uFFFD')) {
      try {
        const gbk = new TextDecoder('gbk').decode(buf);
        if (!gbk.includes('\uFFFD')) text = gbk;
      } catch {} // 无 ICU 的精简版 node 退回 UTF-8 乱码（数字指标仍可提取）
    }
    return text;
  } catch { return ''; }
}

// ── 判定器（移植 python-manager checkTaskOutput，0 token）──────────────
const FINISH_KEYWORDS = ['训练完成', '训练结束', '训练成功', '训练完毕', '训练已完成',
  'training complete', 'training finished', 'training done', 'finished', 'completed',
  'success', 'successful', 'model saved', 'save model', 'saved model', 'saved successfully', 'all done', '100%', 'done!'];
const TEXT_EXTS = ['.log', '.txt', '.out', '.md', '.json', '.csv'];
const ARTIFACT_EXTS = ['.pt', '.npz', '.pth', '.ckpt', '.png', '.jpg', '.h5', '.npy', '.bin'];
// quest 自己的台账就写在任务工作区里（progress.md / research-state.md / plan.md）——它们不是任务产出。
// 不排除的后果实测过：节点运行期间任何一次 /api/status 刷新都会重写 progress.md，
// 于是一个零产物的节点也被判成 ok/artifact-fresh（假 ok，会掩盖真失败）。
const QUEST_OWN_FILES = new Set(['progress.md', 'research-state.md', 'plan.md']);

/** 从日志尾恢复真实退出码（WSL 包装器写的 EXIT_CODE:<n>）；拿不到返回 null。 */
function recoverExitCode(logFile) {
  try {
    const m = readTail(logFile, 2048).match(/EXIT_CODE:\s*(\d+)/);
    return m ? Number(m[1]) : null;
  } catch { return null; }
}

function judge(node, exitCode, runSec, logFile, startedAtMs = null, endedAtMs = null) {
  // 超时由外层标记，这里只判退出路径
  if (exitCode !== 0) {
    if (runSec < 60) return { verdict: 'startup-failed', via: 'fast-exit' };
    return { verdict: 'crashed', via: 'nonzero-exit' };
  }
  // 产物扫描：一次收集，声明判据与通用兜底共用（原来只有"取最新一个"的用法）
  // 2026-10-08 M1：有限深度递归（judge.scanDepth，默认 2）。旧版只扫 6 个固定目录的
  // 第一层，产物落在 <cwd>/子项目/out/xxx（两层）时全数漏扫 ⇒ no-output / success-
  // claim-failed 大面积误报（实测某工作区 839/1519 节点 suspect 的主要来源）。
  // 深度 2 = 根目录文件 + 一级子目录文件 + 二级子目录文件（<cwd>/aic_race/out/x 命中）。
  const dirs = node.shell === 'wsl'
    ? [node.cwd, `${node.cwd}/out`, `${node.cwd}/logs`, `${node.cwd}/output`, `${node.cwd}/results`, `${node.cwd}/runs`].filter(Boolean).map(hostPathFor)
    : [node.cwd, path.join(node.cwd, 'out'), path.join(node.cwd, 'logs'), path.join(node.cwd, 'output'), path.join(node.cwd, 'results'), path.join(node.cwd, 'runs')];
  const artifacts = [];
  {
    const SCAN_DEPTH = Math.max(0, Number(CFG.judge?.scanDepth ?? 2));
    const SCAN_MAX_FILES = 4000;              // 总条目预算：防大仓库把判定拖慢
    const SCAN_SKIP_DIRS = new Set(['.git', 'node_modules', '__pycache__', '.venv', 'venv', '.dsh', 'archive']);
    const seenDirs = new Set();
    let budget = SCAN_MAX_FILES;
    for (const d of dirs) {
      const queue = [{ dir: d, depth: 0 }];
      while (queue.length && budget > 0) {
        const { dir, depth } = queue.shift();
        let dk; try { dk = path.resolve(dir); } catch { continue; }
        if (seenDirs.has(dk)) continue;       // 根集合有包含关系时（cwd ⊃ out/…）只扫一次
        seenDirs.add(dk);
        let entries; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
        for (const en of entries) {
          if (en.isFile()) {
            const lower = en.name.toLowerCase();
            if (QUEST_OWN_FILES.has(lower)) continue; // quest 台账不算产物
            if (![...TEXT_EXTS, ...ARTIFACT_EXTS].some((x) => lower.endsWith(x))) continue;
            try { const f = path.join(dir, en.name); artifacts.push({ name: en.name, file: f, mtimeMs: fs.statSync(f).mtimeMs }); } catch {}
            if (--budget <= 0) break;
          } else if (en.isDirectory() && depth < SCAN_DEPTH) {
            if (en.name.startsWith('.') || SCAN_SKIP_DIRS.has(en.name)) continue;
            queue.push({ dir: path.join(dir, en.name), depth: depth + 1 });
          }
        }
      }
    }
  }
  // startMs = 本次运行的起点。+2s 容文件系统时间戳粒度（快任务 runSec 舍入到 0 时避免自竞争）。
  // 重算历史判定时必须传 startedAtMs 锚到**当时**——否则用今天算窗口，旧产物会被判成不新鲜（踩过）。
  const startMs = startedAtMs != null ? startedAtMs - 2000 : Date.now() - Math.max(runSec, 1) * 1000 - 2000;
  // endedAtMs 只在"重算历史判定"时给：把产物新鲜度限制在该节点**自己的运行窗口**内。
  // 不设上界的话，后来别的运行产出的同名文件会满足老节点的判据 → 把被杀掉的任务也翻成成功（假阳性）。
  const endMs = endedAtMs != null ? endedAtMs + 120000 : Infinity;
  const tailLc = (logFile ? readTail(logFile, 4096) : '').toLowerCase();

  // ⓪ 设计内中止（2026-10-08 三件套之二）：脚本自检主动早退（stdout 打 *_ABORTED / *_GEOM_BAD /
  // FAILFAST: 标记行——手册既有惯例 S23_ABORTED/V5_GEOM_BAD/SIMLIB_GEOM_BAD）是设计内行为。
  // 判 'aborted' 终态：不算 suspect、不触发修复器、不走产物宽限复核——此前被混进
  // success-claim-failed 污染 suspect 信号（用户 2026-10-07 反馈"自检主动中止被判 suspect"）。
  {
    const mAb = tailLc.match(/(?:^|\n)[ \t]*(?:failfast[ \t]*[:\uff1a]|[a-z][a-z0-9_]*_(?:aborted|geom_bad))(?=[ \t]*[:\uff1a \r\n]|$)[^\n]*/);
    if (mAb) return { verdict: 'aborted', via: 'fail-fast', detail: mAb[0].trim().slice(0, 140) };
  }

  // ① 节点自己声明的成功判据优先（plan 的 success: 字段）——AI 写下的硬约定压过通用关键词表。
  //    声明了判据却没满足 → suspect（不是 failed）：可能只是没达到预期，交给人/AI 判。
  //    解析不出任何可校验条件（纯白话）时 total=0，自动退回下面的通用路径，零回归。
  const claims = parseSuccessClaims(node.success);
  if (claims.total > 0) {
    const r = checkClaims(claims, { tail: tailLc, artifacts: artifacts.filter((f) => f.mtimeMs <= endMs), metrics: logFile ? extractMetrics(logFile) : {}, startMs, cwd: node.cwd || '' });
    if (r.failures.length) {
      return { verdict: 'suspect', via: 'success-claim-failed', detail: r.failures.map((f) => f.why).join('；').slice(0, 300), claims: r };
    }
    return {
      verdict: 'ok',
      via: r.unchecked.length ? `success-declared（未核实:${r.unchecked.map((u) => u.what).join(',')}）` : `success-declared（${r.checked.length} 项）`,
      claims: r,
    };
  }

  // ② 未声明判据：与旧版完全一致的通用兜底
  if (FINISH_KEYWORDS.some((k) => tailLc.includes(k.toLowerCase()))) return { verdict: 'ok', via: 'finish-keyword' };
  // 2026-10-22：项目自定义完成标记行（CE_PROBE3_OK / VERIFY35_DONE 这类全大写 *_OK/DONE/PASS/SUCCESS
  // 独立行）。通用词表覆盖不到各项目的标记惯例——10-21 的 89 个 no-output 假报里 32 个日志尾
  // 就带着这类标记。tailLc 已 toLowerCase，正则按小写写；标记后必须紧跟行尾/冒号/感叹号，
  // 排除 "xxx_ok but failed" 这类否定语境。
  // 2026-12-01：标记后面允许跟 `n=1000 secs=1296` 这类 key=value 汇总（仍拒绝 "xxx_ok but failed"）。
  //     此前要求标记后紧跟行尾，D3SEP_OK n=1000 … / DR_TRAIN_OK tag=dr1 … 两条实跑正常的节点被判 no-output。
  if (/(?:^|\n)[ \t]*[a-z][a-z0-9_]{2,40}_(?:ok|done|pass(?:ed)?|success)(?=[ \t]*(?:[\r\n:!]|$)|[ \t]+[a-z0-9_]+=[^\s])/.test(tailLc))
    return { verdict: 'ok', via: 'finish-marker' };
  // WSL 节点的包装器会在日志尾写 EXIT_CODE:<n>——那是真实退出码，比「产物新鲜」更硬
  const ec = tailLc.match(/exit_code:\s*(\d+)/);
  if (ec) {
    if (ec[1] === '0') return { verdict: 'ok', via: 'exit-code-0' };
    return { verdict: 'crashed', via: `exit-code-${ec[1]}` };
  }
  const latest = artifacts.filter((f) => f.mtimeMs <= endMs).reduce((best, f) => (!best || f.mtimeMs > best.mtimeMs ? f : best), null);
  if (latest && latest.mtimeMs > Date.now() - 10 * 60 * 1000 && latest.mtimeMs > startMs) {
    return { verdict: 'ok', via: 'artifact-fresh', file: latest.file };
  }
  if (latest && latest.mtimeMs > startMs) return { verdict: 'suspect', via: 'no-keyword', file: latest.file };
  return { verdict: 'suspect', via: 'no-output' };
}

// ── 预检（语法错误拦截在运行前）────────────────────────────────────────
/** 命令与 shell 车道不匹配时给出可操作的报错（替代含糊的 spawn ENOENT）。 */
function shellMismatchHint(node) {
  const first = String(node.command || '').trim().split(/\s+/)[0] || '';
  const looksLikeLinuxPath = first.startsWith('/') && !first.startsWith('//');
  const isWsl = node.shell === 'wsl';
  if (looksLikeLinuxPath && !isWsl) {
    return `命令用的是 Linux 路径（${first}），但该节点没有声明 WSL 车道。` +
      '请二选一：① 加 shell: "wsl"（并在 plan/quest_run 里把 cwd 也写成 Linux 路径）；' +
      '② 改用 Windows 路径的解释器（如 E:\\python_env\\pinn\\Scripts\\python.exe）。';
  }
  if (!looksLikeLinuxPath && isWsl && /^[A-Za-z]:[\\/]/.test(first)) {
    return `节点声明了 WSL 车道，但解释器是 Windows 路径（${first}）。WSL 内应使用 Linux 路径（如 /home/<user>/envs/ml/bin/python）。`;
  }
  // cwd 的车道不匹配（2026-09-12 补）：只查命令首 token 会漏掉"声明了 wsl 但 cwd 忘改"，
  // 那种情况 WSL 里 cd 失败，报出来的是 bash 原文而不是该怎么做。
  const cwdStr = String(node.cwd || '');
  if (isWsl && (/^[A-Za-z]:[\\/]/.test(cwdStr) || cwdStr.startsWith('\\\\'))) {
    const drive = cwdStr.slice(0, 1).toLowerCase();
    const rest = cwdStr.slice(2).replace(/^[\\/]+/, '').replace(/\\/g, '/');
    return `节点声明了 WSL 车道，但 cwd 是 Windows 路径（${cwdStr}）。WSL 里要用 Linux 路径——Windows 盘上的目录在 WSL 下是 /mnt/<盘符小写>/...，本例应写 /mnt/${drive}/${rest}。`;
  }
  if (!isWsl && /^\/(?!\/)/.test(cwdStr)) {
    return `节点没有声明 WSL 车道，但 cwd 是 Linux 路径（${cwdStr}）。Windows 车道要用 Windows 路径（C:\\...），或给该节点加 shell: "wsl"（命令也用 Linux 解释器）。`;
  }
  return null;
}

/**
 * 车道绕行检测：Windows 车道的命令手工包了 wsl（`wsl -d Ubuntu -- ...`）。
 * 能跑，但失去了 shell: wsl 的全部保障——崩溃存活（systemd 认养 + keepalive）、
 * 重启后按单元名认领、不经 cmd.exe 的引号安全。所以给一次明确提醒，但不阻断。
 */
function laneBypassWarning(node) {
  if (node.shell === 'wsl') return null;
  const first = String(node.command || '').trim().split(/\s+/)[0].replace(/^"|"$/g, '');
  const base = first.split(/[\\/]/).pop().toLowerCase();
  if (base !== 'wsl' && base !== 'wsl.exe') return null;
  return `手工包装了 wsl（${first}）：命令能跑，但**失去 shell: wsl 车道的保障**——` +
    'quest 崩溃时该负载会随会话被清理（不会被 systemd 认养）、重启后无法按单元认领、且引号要过 cmd.exe。' +
    '建议改用 shell: "wsl"（命令直接写 bash 语句、cwd 用 Linux 路径）。';
}

function preflight(node) {
  const mism = shellMismatchHint(node);
  if (mism) return Promise.resolve({ error: mism });
  const cmd = node.command;
  const pyFile = cmd.match(/\b([\w./\\:-]+\.py)\b/);
  if (!pyFile) return null; // 非 python 命令不预检
  const exe = cmd.trim().split(/\s+/)[0].replace(/^"|"$/g, '');
  const script = pyFile[1];
  if (node.shell === 'wsl') {
    return new Promise((resolve) => {
      const t = setTimeout(() => resolve(null), 15000);
      execFile('wsl.exe', ['-d', WSL_DISTRO(), '--exec', 'bash', '-c', `cd ${shq(node.cwd || `/home/${WSL_USER()}`)} && python3 -m py_compile ${shq(script)}`], { windowsHide: true, timeout: 12000 }, (err, _so, se) => {
        clearTimeout(t);
        if (err) resolve({ error: String(se || err.message || 'py_compile 失败').slice(0, 600) });
        else resolve(null);
      });
    });
  }
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(null), 15000); // 预检自身卡住则放行（判定器兜底）
    execFile(exe, ['-m', 'py_compile', script], { cwd: node.cwd, windowsHide: true, timeout: 12000 }, (err, _so, se) => {
      clearTimeout(t);
      if (err) resolve({ error: String(se || err.message || 'py_compile 失败').slice(0, 600) });
      else resolve(null);
    });
  });
}

// ── P4：运行实例（进程树）────────────────────────────────────────────────
// 每条流水线派发时创建 runs/<runId>.json；节点状态变化时同步更新。
// 与 ledger 的分工：ledger 是追加式历史（审计用），runs 是"当前活着的树"（查询用）。
// 翻篇（flip）时：跑着的 runs 继续跑（quest 进程不重启），完成的 run 归档。

function runsDirOf(wsKey) {
  const d = path.join(dirOf(wsKey), 'runs');
  fs.mkdirSync(d, { recursive: true });
  return d;
}

function newRun(wsKey, title, rootNodeId) {
  const runId = `run-${Date.now().toString(36)}`;
  const run = {
    runId, title: title || '', wsKey,
    startedAt: new Date().toISOString(),
    nodes: {
      [rootNodeId]: { status: 'running', attempts: 1, fixCount: 0, parent: null, children: [], jobId: null, metrics: null, summary: null },
    },
  };
  fs.writeFileSync(path.join(runsDirOf(wsKey), `${runId}.json`), JSON.stringify(run, null, 2));
  return { runId, run };
}

// 从 plan 的 after 关系构建树结构（children/parent），保留已有节点的运行时状态
function syncRunTree(run, planNodes) {
  for (const n of planNodes) {
    if (!run.nodes[n.id]) {
      run.nodes[n.id] = { status: 'pending', attempts: 0, fixCount: 0, parent: (n.after ?? [])[0] ?? null, children: [], jobId: null, metrics: null, summary: null };
    }
  }
  for (const n of planNodes) {
    for (const p of n.after ?? []) {
      if (run.nodes[p] && !run.nodes[p].children.includes(n.id)) run.nodes[p].children.push(n.id);
      if (run.nodes[n.id] && !n.after.includes(p)) run.nodes[n.id].parent = p;
    }
  }
}

function updateRun(wsKey, runId, nodeId, patch) {
  try {
    const f = path.join(runsDirOf(wsKey), `${runId}.json`);
    const run = JSON.parse(fs.readFileSync(f, 'utf8'));
    Object.assign(run.nodes[nodeId] ?? (run.nodes[nodeId] = {}), patch);
    fs.writeFileSync(f, JSON.stringify(run, null, 2));
  } catch {}
}

// 找 runId：节点派发时若未指定，取同 wsKey 下含该节点的最新 run
function findRunId(wsKey, nodeId) {
  const dir = runsDirOf(wsKey);
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort().reverse();
  for (const f of files) {
    try {
      const run = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      if (run.nodes[nodeId]) return run.runId;
    } catch {}
  }
  return null;
}


/**
 * P5：progress.md 实时更新——主对话的"被动快照"。
 * 节点派发/终态时重写；AI 被问到实验时读它即知最新状态（几行，零注入）。
 * 排序（2026-09-10）：已完成（按账本里的真实完成时间正序，早的在上）→ 运行中 →
 * 异常终态 → 待办（按 plan 声明顺序——声明顺序即作者的重要性排序）。
 * 时间取账本事件时刻（完成那一刻服务写入的），不是文件 mtime，无需 AI 参与排序。
 */

/** plan 节点 ∪ 账本独有节点：快速单发（quest_run）只进账本不写 plan.md 的 node 段，
 *  status/progress 若只看 plan.md 会漏掉它们——2026-09-10 修复。 */
function mergedPlanNodes(plan, state) {
  const ids = new Set(plan.nodes.map((n) => n.id));
  const extra = Object.keys(state.nodes || {})
    .filter((id) => !ids.has(id) && state.nodes[id] && state.nodes[id].status)
    // 车道从账本状态恢复（buildState 从 quick.dispatched 记了 shell）——原来硬编码 windows，
    // 会把 WSL 车道的快速单发在控制台/进度里显示成 Windows（与对账那个 bug 同源，这里只是展示）
    .map((id) => ({ id, shell: state.nodes[id]?.shell || 'windows', quiet: false, expectMinutes: state.nodes[id]?.expectMinutes ?? 0 }));
  return { meta: plan.meta, nodes: [...plan.nodes, ...extra] };
}

function nodeDisplayOrder(plan, state) {
  const order = plan.nodes.map((n, i) => ({ n, i, st: state.nodes[n.id] ?? {} }));
  const bucket = (st) => {
    const s = st.status ?? 'pending';
    if (s === 'completed') return 0;
    if (s === 'running') return 1;
    if (['failed', 'timeout', 'cancelled'].includes(s)) return 2;
    return 3;
  };
  order.sort((a, b) => {
    const ba = bucket(a.st), bb = bucket(b.st);
    if (ba !== bb) return ba - bb;
    if (ba === 0) return Date.parse(a.st.completedAt || 0) - Date.parse(b.st.completedAt || 0); // 完成时间正序：早的在上、晚的在下
    return a.i - b.i;
  });
  return order;
}

function writeProgress(wsKey, stateIn) {
  try {
    // stateIn（2026-11-30）：调用方已经 buildState 过就直接复用，同一次请求里不再回放第二遍账本
    const state = stateIn || buildState(wsKey);
    if (!state.plan) return;
    const plan = mergedPlanNodes(parsePlan(state.plan), state);
    const wsDir = plan.meta.workspace || '';
    if (!wsDir) return;
    const headers = { 0: '## ✅ 已完成', 1: '## ▶ 进行中', 2: '## ⚠️ 异常（失败/超时/终止）', 3: '## ⏳ 待办（按计划顺序）' };
    const lines = [`# 任务进度（自动更新：${new Date().toLocaleString('zh-CN')}）`];
    {
      const act = lineActivity(state);
      lines.push('', act.active.length
        ? `> 状态：**进行中**（${act.active.length} 个在跑｜最近动作 ${act.idleMinutes ?? '-'} 分钟前）`
        : `> 状态：**静默**（没有在跑的节点｜最近动作 ${act.idleMinutes ?? '-'} 分钟前｜共 ${act.nodes.length} 个）`);
      if (act.ws) lines.push(act.ws.recent
        ? `> 工作区：最近 ${act.ws.windowMinutes} 分钟有 **${act.ws.recent} 个文件**被改（最新 ${act.ws.latest?.name}，${act.ws.latest?.minutes} 分钟前）——有人正在改代码`
        : `> 工作区：最近 ${act.ws.windowMinutes} 分钟无文件改动`);
      if (act.dsh) lines.push(act.dsh.running
        ? `> 子对话：**${act.dsh.running} 个会话在跑**（本工作区共 ${act.dsh.total} 个）——AI 正在干活`
        : `> 子对话：没有会话在跑（本工作区共 ${act.dsh.total} 个）`);
      // quest_spawn 派的子对话（2026-09-22）：可见性硬约束——progress.md 必须能看到谁在替谁干活。
      const spawns = buildSpawns(wsKey);
      const open = spawns.filter((s) => s.status === 'running' || s.status === 'overdue');
      if (open.length) {
        lines.push('', '## 👥 派出的子对话（quest_spawn）', '');
        for (const s of open) {
          const icon = s.status === 'overdue' ? '⏰' : '▶';
          const dl = s.deadlineAt ? ` · 时限 ${new Date(s.deadlineAt).toLocaleTimeString('zh-CN', { hour12: false })}` : '';
          lines.push(`- ${icon} **${s.title}**（${s.spawnId.slice(0, 30)}…）${s.by ? ` · 派发 ${s.by.slice(8, 16)}…` : ''}${dl}${s.status === 'overdue' ? ' · **超期未交简报**' : ''}`);
        }
      }
    }
    let curBucket = -1;
    for (const { n, st } of nodeDisplayOrder(plan, state)) {
      const b = ({ completed: 0, running: 1, failed: 2, timeout: 2, cancelled: 2 })[st.status ?? 'pending'] ?? 3;
      if (b !== curBucket) { curBucket = b; lines.push('', headers[b], ''); }
      const icon = { running: '▶', completed: '✅', failed: '❌', cancelled: '🛑', frozen: '⛔', skipped: '⏭', ready: '⏸' }[st.status ?? 'pending'] ?? '·';
      let l = `- ${icon} **${n.id}**: ${st.status ?? 'pending'}`;
      if (st.completedAt) l += ` · 完成于 ${String(st.completedAt).slice(11, 16)}`;
      if (st.verdict && st.status !== 'completed') l += `（${st.verdict}）`;
      if (st.runSeconds != null) l += ` 已跑 ${formatDur(st.runSeconds)}`;
      if (st.metrics?.loss_last != null) l += ` · loss ${st.metrics.loss_last}`;
      if (st.metrics?.loss_slope_10ep != null) l += ` · 10ep斜率 ${st.metrics.loss_slope_10ep}`;
      if (st.watchWarns) l += ` · ⚠️watch警告×${st.watchWarns}`;
      if (st.softPass?.length) l += ` · ⚠️上游疑似放行（${st.softPass.join(',')}）——建议用探针查证`;
      if (st.judgeDetail && st.status !== 'completed') l += ` · 判据未满足：${String(st.judgeDetail).slice(0, 100)}`;
      if (st.fixCount) l += ` · 修复${st.fixCount}次`;
      lines.push(l);
      if (st.lastFix) lines.push(`  - 最近修复: ${String(st.lastFix).split('\n')[0].slice(0, 120)}`);
      if (st.summary) lines.push(`  - 总结: ${String(st.summary).split('\n')[0].slice(0, 150)}`);
    }
    fs.writeFileSync(path.join(wsDir, 'progress.md'), lines.join('\n') + '\n', 'utf8');
  } catch {}
}


// ── 硬指标提取（P1-1）：正则从日志抠逐轮数值，零幻觉 ──────────────────────
/**
 * 从日志尾部提取 loss 序列并计算趋势指标：
 *   loss_first / loss_last / loss_min     —— 绝对值（少用，判断主要看趋势）
 *   loss_slope_N                          —— 近 N 个样本的相对变化（负=在降）
 *   loss_plateau_epochs                   —— 尾部连续"变化<1%"的样本数（平台检测）
 * 返回形如 { loss_first, loss_last, loss_min, loss_slope_10ep, loss_plateau_epochs }
 * 提取不到（无 loss 字样）返回 {}——when 表达式引用缺失指标 = 条件不成立。
 */
function extractMetrics(logFile) {
  try {
    const size = fs.statSync(logFile).size;
    const buf = Buffer.alloc(Math.min(64 * 1024, size));
    const fh = fs.openSync(logFile, 'r');
    fs.readSync(fh, buf, 0, buf.length, Math.max(0, size - buf.length));
    fs.closeSync(fh);
    const text = buf.toString('utf8');
    const samples = [];
    for (const m of text.matchAll(/\b(?:val_)?loss\D{0,4}(\d+(?:\.\d+)?(?:e[+-]?\d+)?)/gi)) {
      const v = Number(m[1]);
      if (Number.isFinite(v) && v >= 0) samples.push(v);
    }
    if (!samples.length) return {};
    const s = samples.slice(-100); // 防超长
    const last = s[s.length - 1];
    const out = { loss_first: r4(s[0]), loss_last: r4(last), loss_min: r4(Math.min(...s)) };
    // 单样本也能给绝对值（阈值判据/短评估日志常见）；斜率与平台才需要更多样本
    if (s.length < 2) return out;
    // 斜率：last / N 个样本前 的相对变化（<0 = 下降）
    for (const n of [5, 10, 20]) {
      if (s.length > n) out[`loss_slope_${n}ep`] = r4(last / s[s.length - 1 - n] - 1);
    }
    // 平台：尾部连续相对变化 < 1% 的样本数
    let plateau = 0;
    for (let i = s.length - 1; i > 0; i--) {
      const rel = Math.abs(s[i] / (s[i - 1] || 1) - 1);
      if (rel < 0.01) plateau++;
      else break;
    }
    out.loss_plateau_epochs = plateau;
    return out;
  } catch { return {}; }
}
const r4 = (x) => Math.round(x * 10000) / 10000;

/**
 * when 表达式求值（P1-2）。语法：<nodeid>.verdict == ok|failed|timeout|cancelled
 *                              <nodeid>.metrics.<key> <op> <number>
 * 操作符：== != < <= > >=。引用缺失（节点不存在/指标没提到）→ false（保守）。
 */
function evalWhen(expr, state) {
  try {
    const m = String(expr).match(/^([\w.-]+)\s*(==|!=|<=|>=|<|>)\s*(.+)$/);
    if (!m) return false;
    const [, ref, op, rawVal] = m;
    const val = rawVal.trim().replace(/^['"]|['"]$/g, '');
    let actual;
    if (ref.endsWith('.verdict')) {
      actual = state.nodes[ref.slice(0, -8)]?.verdict;
    } else if (ref.includes('.metrics.')) {
      const ni = ref.indexOf('.metrics.');
      actual = state.nodes[ref.slice(0, ni)]?.metrics?.[ref.slice(ni + 9)];
    } else return false;
    if (actual === undefined || actual === null) return false;
    if (op === '==' || op === '!=') {
      const eq = String(actual) === val;
      return op === '==' ? eq : !eq;
    }
    const a = Number(actual); const b = Number(val);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
    return op === '<' ? a < b : op === '<=' ? a <= b : op === '>' ? a > b : a >= b;
  } catch { return false; }
}


// ── 作业执行器 ──────────────────────────────────────────────────────────
let jobSeq = 0;
// ── WSL 支持（2026-09-10）：shell: wsl 的节点在 WSL(Ubuntu) 里跑 ──────────
// 设计：命令经 setsid 起独立进程组，输出重定向到 WSL 内部日志（Linux 原生写，不经
// Windows 管道）——quest/DSH 崩溃时 wsl.exe 中继死了，Linux 进程照常跑照常写；
// quest 侧通过 \\wsl$ UNC 路径读同一份日志做判定/watch/metrics。杀 = 先 taskkill
// 中继，再进 WSL 按进程组 kill（pidfile 记录组长 PID）。
const WSL_DISTRO = () => CFG.wslDistro || 'Ubuntu';
const WSL_USER = () => CFG.wslUser || 'solanine';
const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const wslUnc = (linuxPath) => `//wsl$/${WSL_DISTRO()}${String(linuxPath).startsWith('/') ? '' : '/'}${linuxPath}`;

// ── 断点三层（2026-09-10）：防忘（派发前静态扫描）/ 防假（运行中盯档案）/ 防重跑（重派自动带存档指针）──
const CK_EXTS = /\.(pt|ckpt|pth)$/i;
const CK_PAT = /torch\.save|save_checkpoint|state_dict|checkpoint|resume_from|QUEST_RESUME_FROM/i;
const uncToLinux = (p) => {
  const s = String(p);
  // 原生盘路径（我们为了让 Windows 侧能读，把 /mnt/c/… 换成了 C:\…）要能换回 Linux 视图
  const m = s.match(/^([A-Za-z]):[\\/]?(.*)$/);
  if (m) return `/mnt/${m[1].toLowerCase()}/${(m[2] || '').replace(/\\/g, '/')}`;
  return s.replace(/^\/\/wsl\$\/[^/]+/i, '');
};

/**
 * WSL 的 Linux 路径 → Windows 侧**真的能读**的路径。
 * 2026-09-14 修复：\wsl$\<distro>\mnt\c\… 对 drvfs 是 EPERM（drvfs 不经 9p 共享暴露），
 * 而 /mnt/<盘> 在 Windows 侧本来就是原生 <盘>:\ —— 原生路径快且可靠；真 Linux 路径（/home/…）
 * 才走 UNC。踩坑后果：cwd 为 /mnt/c/… 的 WSL 节点，产物扫描全空 → 误判"未找到产物/无输出"，
 * 断点续跑找不到存档、图片不推送、静态检查读不到脚本。
 */
/** 2026-11-23 治"新会话落未分组"：DSH UI 按 cwd 字符串精确匹配工作区分组——
 * quest 侧路径（plan/status JSON）全是正斜杠（如 E:/workspace/…），而工作区注册的是
 * 原生反斜杠形态 ⇒ sessions.create 出来的会话（flip 新主对话/spawn/worker/fixer）
 * 全部落"未分组"。建会话前统一转原生形态；仅用于 sessions.create，不动文件路径逻辑。 */
const winCwd = (p) => {
  const s = String(p ?? '');
  return /^[a-zA-Z]:[\\/]/.test(s) ? s.replace(/\//g, '\\') : s;
};

const hostPathFor = (linuxPath) => {
  const s = String(linuxPath || '');
  // 2026-09-16 修复：Windows 盘符/UNC 路径直接原样返回。之前会落进 wslUnc 拼成
  // \\wsl$\Ubuntu\C:\… 这种死路径——收尾总结轮询 100% 超时的根因（等的是不存在的文件）。
  if (/^[a-zA-Z]:[\\/]/.test(s) || s.startsWith('\\\\') || s.startsWith('//')) return s;
  const m = s.match(/^\/mnt\/([a-zA-Z])(\/.*)?$/);
  if (m) return `${m[1].toUpperCase()}:${(m[2] || '/').replace(/\//g, '\\')}`;
  return wslUnc(s);
};

/** 找 dir 里最近 N 天内最新的存档文件（dir 为 Windows 路径或 UNC），返回 {file, mtimeMs} 或 null */
function findLatestCheckpoint(dir, withinDays = 7) {
  try {
    const cutoff = Date.now() - withinDays * 86400000;
    let best = null;
    for (const d of [dir, path.join(dir, 'out'), path.join(dir, 'checkpoints'), path.join(dir, 'runs')]) {
      let entries;
      try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        if (!e.isFile() || !CK_EXTS.test(e.name)) continue;
        try {
          const st = fs.statSync(path.join(d, e.name));
          if (st.mtimeMs > cutoff && st.size > 0 && (!best || st.mtimeMs > best.mtimeMs)) best = { file: path.join(d, e.name), mtimeMs: st.mtimeMs };
        } catch {}
      }
    }
    return best;
  } catch { return null; }
}

/** 统一杀树：Windows 侧杀 wsl.exe 中继 + WSL 侧按进程组杀真正的负载。 */
function killJobTree(job, winPid) {
  try { execFile('taskkill', ['/PID', String(winPid), '/T', '/F'], () => {}); } catch {}
  if (job?.wslUnit) {
    try {
      execFile('wsl.exe', ['-d', WSL_DISTRO(), '-u', 'root', '--exec', 'systemctl', 'kill', job.wslUnit, '--signal=SIGKILL', '--kill-whom=all'], { windowsHide: true }, () => {});
    } catch {}
  } else if (job?.wslPidFile) {
    try {
      execFile('wsl.exe', ['-d', WSL_DISTRO(), '--exec', 'bash', '-c', `kill -KILL -$(cat ${job.wslPidFile}) 2>/dev/null; rm -f ${job.wslPidFile}`], { windowsHide: true }, () => {});
    } catch {}
  }
}
// quest 派发过的 pid：活跃 + 近 15 分钟内完结的。external-exit 检测到这些 pid 时跳过
// （quest 已经直接通知过了，python-manager 的外部检测再报就是重复）。
const questPids = new Map(); // pid -> expireAt
const isQuestPid = (pid) => {
  const now = Date.now();
  for (const [p, exp] of questPids) if (exp < now) questPids.delete(p);
  return pid && questPids.has(Number(pid));
};
// 活跃作业注册表（P1-3/P1-4）：nodeKey -> { child, timers[], flags }
// 单条命令的长度上限：超过就明确拒绝，绝不静默截断。
// 2026-09-14 事故：一条 5 段流水命令被 .slice(0,500) 悄悄截断，尾部只剩 "; /"，
// bash 退出 126 → 判定 crashed → 12 分钟的有效结果被判失败，且事后无法从账本看出命令被动过。
const CMD_MAX_CHARS = 8000;
const activeJobs = new Map();
/** 2026-10-17 治理：worker 总结会话集合（账本 worker.session 出生登记）——只许总结，派单即越权 */
function workerSessionsOf(wsKey) {
  const out = new Set();
  try {
    for (const ev of readLedgerEvents(wsKey)) {
      if (ev.t === 'worker.session' && ev.sessionId) out.add(String(ev.sessionId));
    }
  } catch {}
  return out;
}

function dispatchJob(wsKey, node, body = {}) {
  return new Promise(async (resolve) => {
    // 2026-10-17 治理：worker 总结会话越权派单告警（放行不拦——但留痕+点名，fixer 重派不在告警范围）
    try {
      const by = String(body.dispatchedBy || node.dispatchedBy || '');
      if (by && workerSessionsOf(wsKey).has(by)) {
        appendEvent(wsKey, { t: 'worker.dispatch-alert', node: node.id, sessionId: by });
        qqPush(wsKey, `⚠️ [治理] 总结会话 ${by.slice(8, 16)} 派了节点 ${node.id}（越权：worker 只许总结）。已放行执行，请知悉。`).catch(() => {});
      }
    } catch {}
    // 2026-10-10：意图节点（intent 无 command）不可直接派发——先施工回填（quest_specify）
    if (!node.command && node.intent) {
      resolve({ ok: false, kind: 'specify-required', error: `节点 ${node.id} 是意图节点（command 未回填）：${node.intent.slice(0, 120)}。让施工方（子对话/主对话）写完脚本后 quest_specify 回填命令，再派发。` });
      return;
    }
    // 预检
    const pf = await preflight(node);
    if (pf) {
      appendEvent(wsKey, { t: 'node.preflight-failed', node: node.id, error: pf.error });
      if (!node.quiet) nodeEventPush(wsKey, `[❌ 预检失败] ${node.id}\n${pf.error.slice(0, 300)}`).catch(() => {});
      pushInbox({ node: node.id, verdict: 'preflight-failed' });
      resolve({ ok: false, kind: 'preflight-failed', error: pf.error });
      return;
    }
    // 断点第一层（防忘）：长任务脚本无存档模式 → 警告不拦截（拦截会冻结无人值守任务线）
    if ((node.expectMinutes >= 15) && !node.noCheckpoint) {
      const pyFile = String(node.command || '').match(/\b([\w./\:-]+\.py)\b/)?.[1];
      if (pyFile) {
        const scriptPath = node.shell === 'wsl'
          ? hostPathFor((node.cwd || `/home/${WSL_USER()}`) + '/' + pyFile.replace(/^\/+/, ''))
          : path.isAbsolute(pyFile) ? pyFile : path.join(node.cwd || '.', pyFile);
        try {
          if (!CK_PAT.test(readTail(scriptPath, 262144))) {
            appendEvent(wsKey, { t: 'checkpoint.warn', node: node.id, why: '脚本未见存档模式' });
            pushInbox({ node: node.id, verdict: 'no-checkpoint', detail: '脚本无存档模式：请按约定补断点（启动读 QUEST_RESUME_FROM、固定路径 torch.save），或确认无需断点' });
            if (!node.quiet) nodeEventPush(wsKey, `[⚠️ 无断点提醒] ${node.id} 预计 ${node.expectMinutes} 分钟，但脚本没扫到 torch.save/checkpoint 模式——中途崩了要从零跑。确认无碍请在节点加 no_checkpoint: true`).catch(() => {});
          }
        } catch {}
      }
    }
    // 车道绕行提醒（不阻断）：能跑，但保障没了——让人和 AI 都知道
    try {
      const bypass = laneBypassWarning(node);
      if (bypass) {
        appendEvent(wsKey, { t: 'node.lane-bypass', node: node.id, why: bypass.slice(0, 200) });
        pushInbox({ node: node.id, verdict: 'lane-bypass', detail: bypass });
        if (!node.quiet) nodeEventPush(wsKey, `[⚠️ 车道绕行] ${node.id}` + String.fromCharCode(10) + bypass).catch(() => {});
      }
    } catch (e) { log('车道检测失败:', e?.message); }
    const jobId = `j-${++jobSeq}-${Date.now().toString(36)}`;
    const logTs = new Date().toISOString().replace(/[:.]/g, '-');
    const startedAt = Date.now();
    const job = { child: null, timers: [], cancelledByHuman: null, killedByWatch: null, wslPidFile: null, wslUnit: null };
    let child;
    let logFile;
    if (node.shell === 'wsl') {
      // WSL 模式：日志写在 WSL 内部（Linux 原生，quest 死了也照写），quest 经 \\wsl$ 读同一份。
      // setsid 起独立进程组 + pidfile 记组长 PID：杀=进程组 kill；quest 崩溃时负载成孤儿继续跑（再认领 WSL 版待做）。
      const safe = wsKey.replace(/[^a-zA-Z0-9_-]/g, '_').slice(-40);
      const linuxLog = `/home/${WSL_USER()}/quest-logs/${safe}/${node.id}-${logTs}.log`;
      job.wslPidFile = `/home/${WSL_USER()}/quest-logs/${safe}/${node.id}-${logTs}.pid`;
      const dir = `/home/${WSL_USER()}/quest-logs/${safe}`;
      // 2026-09-10 终版：systemd-run 的 SERVICE 模式（--scope 会随会话陪葬——cgroup 挂在调用会话下；
      // service 进 system.slice 由 PID1 养，wsl.exe 会话退出/quest 崩溃都不影响）。
      // 退出码：service 模式 systemd-run 立即返回，wsl 会话改为轮询单元状态 + 从日志尾解析 EXIT_CODE。
      job.wslUnit = `quest-${String(node.id).replace(/[^a-zA-Z0-9_.-]/g, '_')}-${logTs}`.slice(0, 90);
      job.wslPidFile = `${dir}/${node.id}-${logTs}.unit`; // 记单元名（供重启后重建）
      const ckL = findLatestCheckpoint(hostPathFor(node.cwd || `/home/${WSL_USER()}`));
      const resumeExport = ckL ? `export QUEST_RESUME_FROM=${shq(uncToLinux(ckL.file))}; ` : '';
      const svcCmd = `${resumeExport}exec >> ${shq(linuxLog)} 2>&1; cd ${shq(node.cwd || `/home/${WSL_USER()}`)} 2>/dev/null || { echo 'cd 失败' >> ${shq(linuxLog)}; echo EXIT_CODE:111; exit 0; }; ${node.command}; ec=\$?; echo EXIT_CODE:\$ec`;
      const wrapped = [
        `mkdir -p ${shq(dir)}`,
        `printf '%s' ${shq(job.wslUnit)} > ${shq(job.wslPidFile)}`,
        `systemd-run --quiet --unit=${job.wslUnit} -p User=${WSL_USER()} bash -c ${shq(svcCmd)} >> ${shq(linuxLog)} 2>&1`,
        `while systemctl is-active --quiet ${job.wslUnit} 2>/dev/null; do sleep 2; done`,
        `exit $(tail -c 512 ${shq(linuxLog)} | grep -oE 'EXIT_CODE:[0-9]+' | tail -1 | cut -d: -f2 || echo 1)`,
      ].join('; ');
      logFile = wslUnc(linuxLog);
      try {
        fs.mkdirSync(wslUnc(dir), { recursive: true }); // UNC 建目录（经 9p 落到 WSL 内）
        job.outFd = fs.openSync(logFile, 'a'); // 捕获 wsl.exe 自身的报错（Linux 侧输出走它自己的重定向）
      } catch (e) { log('WSL 日志句柄降级为 ignore:', e?.message); }
      // -u root：systemd-run 创建系统单元需要 root（polkit）；负载本体经 -p User 降权为 solanine
      child = spawn('wsl.exe', ['-d', WSL_DISTRO(), '-u', 'root', '--exec', 'bash', '-c', wrapped], { windowsHide: true, stdio: job.outFd ? ['ignore', job.outFd, job.outFd] : 'ignore' });
    } else {
      logFile = path.join(dirOf(wsKey), 'logs', `${node.id}-${logTs}.log`);
      job.outFd = fs.openSync(logFile, 'a');
      // stdio 句柄直挂而非管道：quest 崩溃时管道会断裂、子进程 print 即 BrokenPipeError；
      // 直挂 append 句柄则子进程继续写日志，重启后可再认领（见 adoptOrphan）。
      // 断点第三层（防重跑）：自动找最近存档塞进 QUEST_RESUME_FROM（脚本按约定读它续跑）
      const ckW = findLatestCheckpoint(node.cwd || '.');
      child = spawn('cmd.exe', ['/c', node.command], { cwd: node.cwd || undefined, windowsHide: true, stdio: ['ignore', job.outFd, job.outFd], env: ckW ? { ...process.env, QUEST_RESUME_FROM: ckW.file } : process.env });
    }
    appendEvent(wsKey, { t: 'node.dispatched', node: node.id, jobId, pid: child.pid, logTs, dispatchedBy: body.dispatchedBy || undefined, explicit: body.explicit || undefined });   // 派发者会话（失败上报点名回它）
    // P4 进程树：同步 run 实例
    try {
      const runId = body?.runId || findRunId(wsKey, node.id);
      const state0 = buildState(wsKey);
      const plan0 = state0.plan ? parsePlan(state0.plan) : null;
      if (plan0 && plan0.nodes.length) {
        let rid = runId;
        let run;
        if (rid) {
          try { run = JSON.parse(fs.readFileSync(path.join(runsDirOf(wsKey), rid + '.json'), 'utf8')); } catch { run = null; }
        }
        if (!run) {
          const created = newRun(wsKey, plan0.meta.title || '', node.id);
          rid = created.runId; run = created.run;
        }
        syncRunTree(run, plan0.nodes);
        Object.assign(run.nodes[node.id] ?? (run.nodes[node.id] = {}), { status: 'running', attempts: (run.nodes[node.id]?.attempts ?? 0) + 1, jobId });
        fs.writeFileSync(path.join(runsDirOf(wsKey), rid + '.json'), JSON.stringify(run, null, 2));
      }
    } catch (e) { log('run sync 失败:', e?.message); }
    questPids.set(child.pid, Date.now() + 24 * 3600 * 1000); // 活跃期先按 24h 登记
    // 派发即返回：不等 job 结束（HTTP 客户端不该被 70 分钟的训练挂住；结果走账本/收件箱/推送）
    resolve({ ok: true, jobId });

    job.child = child;
    activeJobs.set(`${wsKey}|${node.id}`, job);
    writeProgress(wsKey); // 派发即刷新：运行中节点立刻上墙

    // 超时护栏：timeout_seconds 显式指定，否则 expect_minutes × 2
    const timeoutMs = (node.timeoutSeconds > 0 ? node.timeoutSeconds : node.expectMinutes * 2 * 60) * 1000;
    let timedOut = false;
    job.timers.push(setTimeout(() => {
      timedOut = true;
      killJobTree(job, child.pid);
    }, timeoutMs));

    // 日志封顶：句柄直挂后 quest 不在写入路径上，只做周期巡检——超 max_log_mb（默认 256MB）
    // 就截断（append 句柄会自动跟到新 EOF）。截断丢的是旧 stdout，账本/指标/总结都不依赖它。
    const capMB = node.maxLogMB > 0 ? node.maxLogMB : 256;
    job.timers.push(setInterval(() => {
      // F1（2026-09-24）progress_push：每 progressMinutes 把日志尾摘要推给派发者——替代 AI 用
      // Start-Sleep 盯日志的反模式（实测 kl 轮询 83 次）。只推署名派发；停滞检测：连续两个
      // 周期日志零增长 → 一次 stalled 警报（日志写错路径/训练卡死/静默循环）。
      const pushMin = Number(node.progressMinutes) || 0;
      if (pushMin > 0 && !node.quiet) {
        job.prog = job.prog || { lastAt: startedAt, lastSize: -1, stalls: 0, stalledWarned: false };
        if (Date.now() - job.prog.lastAt >= pushMin * 60000) {
          job.prog.lastAt = Date.now();
          try {
            const st = fs.statSync(logFile);
            const grew = st.size !== job.prog.lastSize;
            job.prog.lastSize = st.size;
            job.prog.stalls = grew ? 0 : job.prog.stalls + 1;
            const runMin = Math.round((Date.now() - startedAt) / 60000);
            if (job.prog.stalls >= 2 && !job.prog.stalledWarned) {
              job.prog.stalledWarned = true;
              appendEvent(wsKey, { t: 'node.progress-stalled', node: node.id, runMinutes: runMin });
              pushProgressToDispatcher(wsKey, node, `⏸【停滞警报】${node.id} 已跑 ${runMin} 分钟，连续 ${job.prog.stalls} 个周期日志零增长（${pushMin}min/周期）——检查日志路径/是否卡死。终态判定不受影响，这是过程警报。`).catch(() => {});
            } else {
              const digest = grew ? lastMeaningfulLine(readTail(logFile, 4096)) : '（本周期日志无新增）';
              pushProgressToDispatcher(wsKey, node, `📍【进度】${node.id} · 已跑 ${runMin} 分钟 · ${digest}`).catch(() => {});
            }
          } catch {}
        }
      }
      // 断点第二层（防假）：长任务 20 分钟内无新存档 → 提醒一次（存档路径写错/未生效）
      if (!job.ckWarned && node.expectMinutes >= 20 && !node.noCheckpoint && Date.now() - startedAt > 20 * 60000) {
        const latest = findLatestCheckpoint(node.shell === 'wsl' ? hostPathFor(node.cwd || '') : node.cwd || '');
        if (!latest || latest.mtimeMs < startedAt) {
          job.ckWarned = true;
          appendEvent(wsKey, { t: 'checkpoint.stale', node: node.id });
          pushInbox({ node: node.id, verdict: 'stale-checkpoint', detail: '运行期间无新存档文件：检查存档路径是否写错或条件未触发' });
          if (!node.quiet) nodeEventPush(wsKey, `[⚠️ 存档可疑] ${node.id} 已跑 ${Math.round((Date.now() - startedAt) / 60000)} 分钟，运行期间没有任何新 checkpoint 文件——存档可能写错路径或没触发`).catch(() => {});
        }
      }
      try {
        if (fs.statSync(logFile).size > capMB * 1024 * 1024) {
          fs.truncateSync(logFile, 0);
          fs.appendFileSync(logFile, `\n── quest：日志超 ${capMB}MB 已截断（${new Date().toISOString()}）──\n`);
        }
      } catch {}
    }, 60 * 1000));

    // P1-3 watch + 退出收尾见独立函数（quest 重启再认领的孤儿也复用同一套）
    setupWatch(wsKey, node, job, logFile, child.pid);

    child.on('error', (err) => {
      job.timers.forEach(clearTimeout); job.timers.forEach(clearInterval); activeJobs.delete(`${wsKey}|${node.id}`);
      if (job.outFd) { try { fs.closeSync(job.outFd); } catch {} }
      appendEvent(wsKey, { t: 'node.preflight-failed', node: node.id, error: `spawn 失败: ${err.message}` });
      resolve({ ok: false, error: err.message });
    });
    child.on('exit', (code) => handleNodeExit(wsKey, node, { code, timedOut, logFile, startedAt, timeoutMs, job, out: job.outFd, pid: child.pid }));
  });
}

/** P1-3 watch：定时 tail 节点日志；规则命中需连续 confirm 次才动作；notify 只推 QQ 不杀；kill 仅限机械致命模式。 */
function setupWatch(wsKey, node, job, logFile, pid) {
  if (!node.watchRules.length) return;
  // 默认 watch quest 捕获的 stdout 日志；watch_log 显式指定脚本自建的日志文件时才覆盖
  const watchFile = !node.watchLog ? logFile
    : path.isAbsolute(node.watchLog) ? node.watchLog : path.join(node.cwd || '.', node.watchLog);
  const ivMs = Math.max(1, node.watchIntervalMinutes) * 60 * 1000;
  job.timers.push(setInterval(async () => {
    const tail = readTail(watchFile, 4096);
    if (!tail) return; // 日志还没建 = 没东西可看
    for (const rule of node.watchRules) {
      let hit = false;
      try { hit = new RegExp(rule.if, 'i').test(tail); } catch { continue; }
      rule.hits = hit ? (rule.hits ?? 0) + 1 : 0;
      if (rule.hits >= rule.confirm) {
        rule.hits = 0;
        if (rule.action === 'kill') {
          appendEvent(wsKey, { t: 'watch.kill', node: node.id, rule: rule.if });
          if (!node.quiet) nodeEventPush(wsKey, `[👁 watch 击杀] ${node.id}\n规则「${rule.if}」连续 ${rule.confirm} 次命中，已终止任务`).catch(() => {});
          job.killedByWatch = rule.if;
          try { execFile('taskkill', ['/PID', String(pid), '/T', '/F'], () => {}); } catch {}
        } else {
          appendEvent(wsKey, { t: 'watch.warn', node: node.id, rule: rule.if });
          if (!node.quiet) nodeEventPush(wsKey, `[⚠️ watch 警告] ${node.id}\n规则「${rule.if}」命中（只警告不杀；要杀请在 plan 里配 action=kill 或人工 /q停）`).catch(() => {});
        }
      }
    }
  }, ivMs));
}

/**
 * 子进程退出统一收尾：真实 child 的 exit 事件与再认领孤儿的轮询发现共用。
 * code 为 null 表示拿不到退出码（quest 重启后再认领），按退出码 0 走证据判定（关键词/产物），via 里注明。
 */
async function handleNodeExit(wsKey, node, ctx) {
  const { code, timedOut, logFile, startedAt, timeoutMs, job, pid } = ctx;
  job.timers.forEach(clearTimeout); job.timers.forEach(clearInterval); activeJobs.delete(`${wsKey}|${node.id}`);
  if (ctx.out) { try { fs.closeSync(ctx.out); } catch {} }
  const runSec = Math.round((Date.now() - startedAt) / 1000);
  // 完结后保留 15 分钟（覆盖外部检测的确认延迟窗口），之后过期放行
  questPids.set(pid, Date.now() + 15 * 60 * 1000);
  appendEvent(wsKey, { t: 'node.exited', node: node.id, code, runSec, reAdopted: ctx.reAdopted || undefined });
  // P1-4 人工终止：独立终态，worker/fixer 全部静默，绝不续杯
  if (job.cancelledByHuman) {
    appendEvent(wsKey, { t: 'node.cancelled', node: node.id, reason: job.cancelledByHuman });
    pushInbox({ node: node.id, verdict: 'cancelled' });
    // 2026-09-23（用户定稿通道分工）：私聊只保留 静默收敛 + AI 点名；人工终止确认不再发 QQ——
    // AI 批量收线(tag)会一次几十条轰炸；/q停 的回执走命令通道、账本留痕已足够审计。
    // if (!node.quiet && notifyKind(CFG) !== 'off') qqPush(wsKey, `[🛑 人工终止] ...`)
    orchestrate(wsKey).catch(() => {});
    return;
  }
  // 硬指标提取（P1-1）：无论成败都抠一份进账本
  const metrics = extractMetrics(logFile);
  if (Object.keys(metrics).length) appendEvent(wsKey, { t: 'node.metrics', node: node.id, metrics });
  // P4：同步进程树终态
  try {
    const rid = findRunId(wsKey, node.id);
    if (rid) updateRun(wsKey, rid, node.id, { status: 'exited', exitCode: code, metrics });
  } catch {}
  if (timedOut || job.killedByWatch) {
    const via = timedOut ? `超过 ${Math.round(timeoutMs / 1000)}s 被杀` : `watch 击杀（${job.killedByWatch}）`;
    appendEvent(wsKey, { t: 'node.timeout', node: node.id, runSec });
    finishNode(wsKey, node, { verdict: 'timeout', via, logFile }, null, runSec, startedAt);
  } else {
    // 认领的作业拿不到 waitpid 的退出码——但 WSL 包装器把真实码写进了日志（EXIT_CODE:<n>）。
    // 先试着恢复：拿得到就用它，别一律标"退出码未知"（那行字会让人以为判定不可信）。
    let codeEff = code;
    if (codeEff == null && logFile) { try { const rc = recoverExitCode(logFile); if (rc != null) codeEff = rc; } catch {} }
    let j;
    try { j = judge(node, codeEff == null ? 0 : codeEff, runSec, logFile); }
    catch (e) { j = { verdict: 'suspect', via: 'judge-error', detail: String(e && e.message || e).slice(0, 200) }; log('判定器异常:', e && e.message); }
    // 宽限复核（2026-10-01 误报根修）：fire-and-forget 脚本把真活甩后台、自己秒退——
    // 判定器在退出瞬间查产物必然扑空（实测：TikZ 重编脚本 1s 退出，PNG 还在后台编译，
    // 连续 4 个节点被误判 suspect 上报打扰）。判据声明了**产物**且首判失败时，等 30s
    // 让后台活落盘，重新扫一遍再定谳；二翻成功标注 grace，失败维持原判。
    if (j.verdict === 'suspect' && j.via === 'success-claim-failed') {
      const claims = parseSuccessClaims(node.success);
      const graceMs = CFG.judge && Number.isFinite(CFG.judge.graceMs) ? CFG.judge.graceMs : 30000;
      if (claims.artifacts.length > 0 && graceMs > 0) {
        await new Promise((r) => setTimeout(r, graceMs));
        try {
          const j2 = judge(node, codeEff == null ? 0 : codeEff, runSec, logFile);
          if (j2.verdict === 'ok') {
            j = { ...j2, via: `${j2.via}（宽限复核:30s 后产物落盘）` };
            log(`宽限复核翻案 ${node.id}: 后台产物落盘，suspect→ok`);
          }
        } catch {}
      }
    }
    if (codeEff == null) j.via = `${j.via}（退出码未知：quest 重启后再认领，日志里也没写 EXIT_CODE）`;
    appendEvent(wsKey, { t: 'node.judged', node: node.id, verdict: j.verdict, via: j.via, file: j.file || undefined, ...(j.detail ? { detail: j.detail } : {}) });
    finishNode(wsKey, node, { ...j, logFile }, codeEff, runSec, startedAt);
  }
}

/**
 * 第 2 级·失败上报（2026-09-16）：节点失败（且没有 auto_fix 修复会话接手）时，
 * 给本工作区**最新的会话**（通常是派发任务的主对话）排一条指针式短讯。
 * 为什么需要：QQ 通知只到用户手机；派发任务的 AI 若收不到失败，就永远蒙在鼓里（除非主动拉）。
 * 防轰炸：逐工作区冷却（默认 10 分钟，config notify.escalate.cooldownMin）；消息只带指针不带日志。
 * queue 语义：目标忙则排队，不打断当前回合。默认开（notify.escalate.enabled=false 可关）。
 */
/** 本工作区 quest 自建过的会话（收尾 worker 等）——失败上报的"最新会话"回退绝不能命中它们：
 *  临时会话干完这轮就永不再醒，投进去的上报=死信（2026-09-18 复盘 b551f7b4：9/16 21:56 的
 *  失败上报在收尾 worker 收件箱里躺了 36 小时，直到人工归档才清掉）。 */
/** 把会话挂进 DSH 的 workspace 分组表（2026-09-21 用户实测：quest 用 API 建的会话不在
 *  workspace.json 的 tables.workspaces[].sessionIds 里 → DSH 侧栏显示"未分组"，翻页新主对话就这样）。
 *  DSH 数据目录取自配置 dshHome（如 E:\\dsh\\.dsh）；未配置则跳过（不影响翻页，仅可能显示未分组）。 */
function addSessionToWorkspaceGroup(wsPath, sessionId) {
  const home = String(CFG.dshHome || '').trim();
  if (!home || !wsPath || !sessionId) return false;
  const p = path.join(home, 'storages', 'workspace.json');
  const raw = fs.readFileSync(p, 'utf8');
  const j = JSON.parse(raw);
  const ws = j?.tables?.workspaces;
  if (!ws || typeof ws !== 'object') return false;
  const norm = (s) => String(s || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const key = Object.keys(ws).find((k) => norm(ws[k]?.path) === norm(wsPath));
  if (!key) return false;
  const arr = Array.isArray(ws[key].sessionIds) ? ws[key].sessionIds : (ws[key].sessionIds = []);
  if (arr.includes(sessionId)) return true;
  arr.unshift(sessionId);                       // 最新在前（与 DSH 侧栏顺序一致）
  fs.writeFileSync(p, JSON.stringify(j));       // 与 DSH 的写并发风险：极端情况下可能被 DSH 覆盖，不致命
  log(`workspace 分组挂载: ${sessionId.slice(8, 16)} → ${ws[key].title || key}`);
  return true;
}

function questSpawnedSids(wsKey) {
  const out = new Set();
  try {
    const raw = readLedgerEvents(wsKey);
    for (const l of raw) {
      let ev = l; if (!ev) continue;
      // 只认 worker/fixer 的出生证明。不能放宽到 notify.converge* 通配——旧版（≤0.6.0）的
      // notify.converge 事件把 sessionId 记成**被通知的主对话**（2026-09-16 的 566db392 就这么
      // 被拉黑的），通配收集会把主对话永久标成自建会话：定向层拒收它、兜底层跳过它，
      // 上报永远散弹进子会话（2026-09-19 复盘：4 次上报 4 个子会话）。
      // spawn.created（2026-09-22 quest_spawn 派的子对话）同属 quest 自建——它们不该成为兜底目标。
      // 2026-12-02 补 worker.session：节点收尾会话（2026-10-17 起有出生登记）是一次性的只读总结代理，
      // 投给它的上报只会换来一段总结、无人处理——同样不能当兜底目标。
      if (ev.sessionId && (ev.t === 'notify.converge.worker' || ev.t === 'worker.session' || String(ev.t).startsWith('fix.') || ev.t === 'spawn.created')) out.add(String(ev.sessionId));
    }
  } catch {}
  return out;
}

// ── quest_spawn：AI 派真子对话（2026-09-22 L3）─────────────────────────────
// 现状痛点（用户内测原话）："没有'起子对话'的动词 ⇒ '派子对话'对 AI 只是纸上概念，
// 于是退化成'自己写 + 子代理帮'"。本节把"派子对话"变成动作：
//   /api/spawn 建会话 + 种子提示（身份/纪律/简报契约）→ 账本 spawn.created
//   子对话干完调 quest_notify 交结构化简报 → spawn.reported + 定向回派发者
//   超期未报 → sweep 标 overdue + 催一次派发者（一次性，防风暴）
// 登记表从账本重建（spawn.created/reported/overdue），无独立状态文件，重启不丢。

/** 读账本重建子对话登记：[{spawnId,sessionId,title,by,at,deadlineAt,status}]，status∈running/reported/overdue。 */
function buildSpawns(wsKey) {
  const list = [];
  try {
    const raw = readLedgerEvents(wsKey);
    for (const l of raw) {
      let ev = l; if (!ev) continue;
      if (ev.t === 'spawn.created') {
        list.push({
          spawnId: String(ev.spawnId || ''), sessionId: String(ev.sessionId || ''),
          title: String(ev.title || ''), by: String(ev.by || ''),
          at: tsOf(ev.at), deadlineAt: Number(ev.deadlineAt) || 0,
          status: 'running',
        });
      } else if (ev.t === 'spawn.reported' && ev.spawnId) {
        const s = list.find((x) => x.spawnId === ev.spawnId); if (s) { s.status = 'reported'; s.reportedAt = tsOf(ev.at); }
      } else if (ev.t === 'spawn.overdue' && ev.spawnId) {
        const s = list.find((x) => x.spawnId === ev.spawnId); if (s && s.status === 'running') s.status = 'overdue';
      } else if (ev.t === 'spawn.closed' && ev.spawnId) {
        const s = list.find((x) => x.spawnId === ev.spawnId); if (s) { s.status = 'closed'; s.closedAt = tsOf(ev.at); s.closeReason = ev.reason || ''; }
      }
    }
  } catch {}
  return list;
}

/** 活跃 spawn 的 sessionId → 登记项（/api/notify 的简报通道鉴权用）。 */
function activeSpawnOf(wsKey, sessionId) {
  if (!sessionId) return null;
  return buildSpawns(wsKey).find((s) => s.sessionId === String(sessionId) && s.status === 'running') || null;
}

/**
 * 外部 harness 任务登记（2026-10-10 用户需求：quest 画布上要能看到 ZCode 与 DSH 各自派属的活）。
 * ZCode/GLM 等不走 quest 执行车道的会话，用 /api/track 把"我正在干什么"记进账本——
 * quest 是全景登记处，不只是执行器。事件：{t:'external.tracked', taskId, source, status, title, note}。
 * status∈running/done/failed/note；note 是纯备注更新（不改状态）。running 超 6h 标 stale（防僵尸登记）。
 */
function buildExternalTasks(wsKey) {
  const byId = new Map();
  try {
    const raw = readLedgerEvents(wsKey);
    for (const l of raw) {
      let ev = l; if (!ev) continue;
      if (ev.t !== 'external.tracked' || !ev.taskId) continue;
      const cur = byId.get(ev.taskId) || { taskId: ev.taskId, source: 'external', status: 'running', title: '', note: '', at: 0 };
      if (ev.title) cur.title = String(ev.title);
      if (ev.note) cur.note = String(ev.note);
      if (ev.status && ev.status !== 'note') cur.status = String(ev.status);
      cur.at = tsOf(ev.at) || cur.at;
      cur.updatedAt = tsOf(ev.at) || cur.updatedAt || cur.at;
      byId.set(ev.taskId, cur);
    }
  } catch {}
  const out = [...byId.values()];
  for (const t of out) {
    if (t.status === 'running' && Date.now() - (t.updatedAt || t.at) > 6 * 3600e3) t.stale = true;
  }
  return out;
}

/** 超期巡检：过 deadline 仍 running 的 spawn 标 overdue + 催一次派发者（账本防重）。 */
async function sweepSpawns() {
  let wl;
  try { wl = await questWorkspacesList(); } catch { return; }
  for (const w of (wl?.workspaces || []).filter((x) => !x.junk)) {
    const wsKey = w.wsKey;
    let spawns;
    try { spawns = buildSpawns(wsKey); } catch { continue; }
    const late = spawns.filter((s) => s.status === 'running' && s.deadlineAt && Date.now() > s.deadlineAt);
    // 2026-10-04 自动收单:running/overdue 的 spawn,如果其 DSH 会话已空闲(不在跑)且超过 30 分钟,
    // 自动 close——子对话干完活但没交简报时,不再永远挂着(用户实测 4 个僵尸 spawn 占屏)。
    const active = spawns.filter((s) => ['running', 'overdue'].includes(s.status));
    for (const s of active) {
      if (!s.sessionId) continue;
      try {
        // 2026-12-01：全量 session/list 要 35s（近万会话），原 30s 超时必中止 ⇒ 超期催报一直失效。
        // 2026-12-02：只读巡检刷好的快照，不等刷新——巡检里任何一处等列表都会拖慢整轮（含静默判定）。
        const sess = (dshSessCache.items || []).find((x) => String(x.sessionId) === String(s.sessionId));
        if (sess && !sess.running) {
          // 会话空闲;再看最近更新是否超过 30 分钟
          const idleMs = Date.now() - (sess.updatedAt || 0);
          if (idleMs > 30 * 60 * 1000) {
            appendEvent(wsKey, { t: 'spawn.closed', spawnId: s.spawnId, sessionId: s.sessionId, title: s.title, reason: `自动收单:会话空闲 ${Math.round(idleMs / 60000)} 分钟` });
            log(`spawn.auto-close ${wsKey}: ${s.title} (${s.spawnId.slice(0, 30)})`);
          }
        }
      } catch {}
    }
    if (!late.length) continue;
    const state = buildState(wsKey);
    let wsPath = ''; try { wsPath = parsePlan(state.plan || '').meta?.workspace || ''; } catch {}
    for (const s of late) {
      appendEvent(wsKey, { t: 'spawn.overdue', spawnId: s.spawnId, sessionId: s.sessionId, title: s.title });
      if (s.by) {
        try {
          const { NodeApiClient } = await import('./lib/dsh-client-v2.mjs');
          const api = new NodeApiClient(CFG.dshBaseUrl, 20000, { token: CFG.dshToken || undefined, tokenLog: CFG.dshTokenLog || undefined });
          await api.sessions.prompt({
            sessionId: s.by, mode: 'queue',
            content: [{ type: 'text', text: `⏰【子对话超期】${s.title}（${s.spawnId}）已过约定时限仍未交简报。建议：quest_status 看 spawned 区确认状态；必要时直接查它动过的文件（progress.md / 工作区最新改动），或另派节点接手。` + roleTail(wsKey, s.by) }],
          });
        } catch (e) { log('spawn.overdue 催报失败:', e?.message); }
      }
      log(`spawn.overdue ${wsKey}: ${s.spawnId}`);
    }
    writeProgress(wsKey);
  }
}

/** 死信复活：失败上报投给的会话若一直没醒（默认 6 小时）且节点至今仍失败——把要点转投主对话，
 *  不让信息烂在临时会话收件箱里（b551f7b4 事故的机制性兜底）。每条 escalate 只复活一次。
 *  notify.escalate.reviveHours 可调（0=关）。挂在静默巡检上，跟 sweepSeconds 同频。 */
async function reviveStaleEscalations(wsKey) {
  const hr = Number(CFG.notify?.escalate?.reviveHours);
  const H = Number.isFinite(hr) && hr >= 0 ? hr : 6;
  if (!(H > 0)) return;
  let raw;
  try { raw = readLedgerEvents(wsKey); } catch { return; }
  const escalated = [];   // {node, sessionId, at}
  const revived = new Set();
  let revivedTotal = 0;
  for (const l of raw) {
    let ev = l; if (!ev) continue;
    if (ev.t === 'notify.escalate' && ev.node && !ev.error) escalated.push({ node: String(ev.node), sessionId: String(ev.sessionId || ''), at: tsOf(ev.at) });
    if (ev.t === 'notify.escalate-revived' && ev.origKey) { revived.add(String(ev.origKey)); revivedTotal++; }
  }
  // 2026-09-18 止血：本工作区累计复活已达 5 条就收手——首轮上线时"每轮 3 条 × 连续巡检"
  // 对着昨天积压的 escalate 一口气打了 10+ 条进主对话收件箱，制造了新的通知风暴。
  // 复活是兜底不是催命：5 条足够把"有死信"这件事通知到，剩下的靠收敛总结与状态文件。
  if (revivedTotal >= 5) return;
  const now = Date.now();
  const stale = escalated.filter((x) => x.at && now - x.at > H * 3600e3 && !revived.has(`${x.node}@${x.at}`));
  if (!stale.length) return;
  const state = buildState(wsKey);
  const stillBad = stale.filter((x) => ['failed', 'timeout'].includes(state.nodes[x.node]?.status ?? ''));
  if (!stillBad.length) return;   // 节点后来好了/被重派过——旧上报不复活
  // 目标：主对话定向 > 最新非 quest 自建会话；都没有就只落事件不投递
  let target = loadConvergeState()[wsKey]?.mainSessionId || '';
  if (!target) {
    try {
      const { NodeApiClient } = await import('./lib/dsh-client-v2.mjs');
      // 2026-12-02：先读工作区会话索引（读目录，毫秒级）；索引里这个工作区一个会话都没有时才用全量列表复核
      target = await pickFallbackSessionAsync(wsKey, questSpawnedSids(wsKey));
    } catch {}
  }
  for (const x of stillBad.slice(0, 3)) {   // 一轮最多复活 3 条，防风暴补炸
    const key = `${x.node}@${x.at}`;
    if (target) {
      try {
        const { NodeApiClient } = await import('./lib/dsh-client-v2.mjs');
        const api = new NodeApiClient(CFG.dshBaseUrl, 20000, { token: CFG.dshToken || undefined, tokenLog: CFG.dshTokenLog || undefined });
        await api.sessions.prompt({
          sessionId: target, mode: 'queue',
          content: [{ type: 'text', text: `🔁【失败上报·死信复活】节点 ${x.node} 的失败上报投给会话 ${x.sessionId.slice(8, 16)}… 后 ${Math.round((now - x.at) / 3600e3)} 小时未被读取（该会话可能已不会再醒）。节点当前仍是失败态——若已处理请忽略，否则定位修复后 quest_dispatch 重派。` + roleTail(wsKey, target || '') }],
        });
      } catch (e) { log('escalate-revive 投递失败:', e?.message); }
    }
    appendEvent(wsKey, { t: 'notify.escalate-revived', node: x.node, origKey: key, fromSession: x.sessionId, toSession: target || '(无目标，仅留痕)' });
    log(`escalate-revived ${wsKey}: ${x.node} → ${target ? target.slice(8, 16) : '留痕'}`);
  }
}

async function maybeNotifyFailure(wsKey, node, j, summary) {
  const ne = CFG.notify?.escalate;
  if (ne && ne.enabled === false) return;
  // 0=关（与 failureBatchSec/reviveHours 约定一致；原先 Number(0)||10 会把 0 悄悄变 10 分钟）
  const cdm = Number(ne?.cooldownMin);
  const cooldownMs = (Number.isFinite(cdm) && cdm >= 0 ? cdm : 10) * 60000;
  // 冷却判据直接读账本原文：notify.escalate 带着 node 字段，buildState 会把它归进节点事件
  // （lineEvents 查不到——测试②正是抓出这个），扫原文最稳。
  let lastEscAt = 0;
  // 派发者先查（要在冷却判断之前）：点名回执不设冷却——主对话"派活→等结果→接下一步"的接力
  // 全靠失败回执驱动，冷却把它吞了就是断链（2026-09-19 实测：02:43/02:44 两条派发者自己的
  // 失败被 10 分钟冷却压掉，兜底的收敛汇报又被 pending 幽灵节点卡死，主对话睡到早上啥都不知道）。
  // 冷却只防"兜底启发式"的轰炸，不防点名回执。
  let by = '';
  try {
    const raw = readLedgerEvents(wsKey);
    for (let i = raw.length - 1; i >= 0; i--) {
      let ev = raw[i]; if (!ev) continue;
      if (ev.t === 'notify.escalate') { lastEscAt = tsOf(ev.at); break; }
    }
    for (let i = raw.length - 1; i >= 0; i--) {
      let ev = raw[i]; if (!ev) continue;
      if (ev.node === node.id && (ev.t === 'node.dispatched' || ev.t === 'quick.dispatched') && ev.dispatchedBy) { by = String(ev.dispatchedBy); break; }
    }
  } catch {}
  if (!by && lastEscAt && Date.now() - lastEscAt < cooldownMs) return;   // 冷却内（仅兜底路径）：这批失败靠 QQ/收敛汇报兜底
  // 2026-12-01 修（主对话收不到失败上报的直接原因）：这里原本第一步就 session/list 全量拉会话，
  // 30s 超时。DSH 会话涨到近万个后这一步要 35s，必被中止；而中止走的是最外层 catch——只记一条
  // error 事件，既不退回登记主对话直投，也不重试；死信复活又只认"投递成功"的事件 ⇒ 永久丢失
  // （近 7 天 536 条失败上报丢了 245 条，242 条是这一种）。改法：
  //   ① 有明确目标（账本里的派发者 / 登记主对话）时不等列表，直接投；
  //   ② 只有目标不明才去拉列表，且走共享缓存 + 120s 超时（listSessionsCached）；
  //   ③ 整体失败按 30s / 120s 重试两次，仍失败才落 error（带 retries）。
  const spawned = questSpawnedSids(wsKey);
  const mainSid = String(loadConvergeState()[wsKey]?.mainSessionId || '');
  const text = [
    `❌【失败上报】节点 ${node.id} 判定 ${j.verdict}（${j.via || '无判定路径'}）${runSecText(j)}`,
    String(summary || j.detail || '').slice(0, 200) || '（无摘要）',
    '详情：quest_log 读该节点日志尾；判据/产物情况见 quest_status。',
    by ? '你是本节点的派发者：定位修复后 quest_dispatch 重派。' : '如果你是派发者：定位修复后 quest_dispatch 重派；与本线无关请忽略本消息。',
  ].join('\n');
  const sent = (sid, via) => {
    queueReceiptPrompt(wsKey, sid, text);
    appendEvent(wsKey, { t: 'notify.escalate', node: node.id, verdict: j.verdict, sessionId: sid, via, dispatchedBy: by || undefined });
    log(`notify.escalate ${wsKey}: ${node.id} → ${sid}（${via}）`);
  };
  try {
    // 直投候选：派发者 > 登记主对话（都不依赖 session/list）
    const direct = [];
    if (by && String(by).startsWith('session-')) direct.push({ sid: String(by), via: 'dispatcher-direct' });
    if (mainSid && mainSid.startsWith('session-') && !spawned.has(mainSid) && mainSid !== String(by || '')) direct.push({ sid: mainSid, via: 'main-direct' });
    // 2026-12-02：目标校验与兜底都改读工作区会话索引（读目录，毫秒级），不再等全量列表。
    //   校验只看"会话还在不在"，不看它属于哪个工作区——谁署名回执给谁：派发者可能是来串门的别区主对话，
    //   也可能是 cwd 不在工作区根目录的会话，投给署名者永远是对的。
    const idx = dshIndex.sessions(wsKey);
    const exists = (sid) => idx.some((x) => x.sessionId === sid) || !!dshIndex.dirOfSession(sid);
    const hit = direct.find((d) => exists(d.sid));
    if (hit) { sent(hit.sid, `${hit.via}（索引校验）`); return; }
    const fallback = pickFallbackSession(wsKey, spawned);
    if (fallback) { sent(fallback, 'latest-session（索引）'); return; }
    if (!idx.length) {
      // 索引里这个工作区一个会话都没有。多半是它真没有会话（比如只在 ZCode 里干活的工作区）；但也可能是索引
      // 不认识 DSH 的会话根（配置的目录和 DSH 实际存盘的位置不一致）——用全量列表复核一次，别把"没有"当定论。
      // 复核先用现成快照；快照里也没有本工作区的会话时强制刷新一次再定论（服务刚启动时刷的快照可能是空的），
      // 同一工作区 5 分钟内不重复强制刷新（见 listSessionsForWsKey）。索引有结果时根本走不到这里。
      const mine = await listSessionsForWsKey(wsKey, direct.map((d) => d.sid));
      if (mine) {
        // 署名派发者 > 登记主对话（与索引分支、原逻辑同一优先级）：派发者若在这个工作区的列表里，点名回它
        const hitL = direct.find((d) => mine.some((x) => String(x.sessionId) === d.sid));
        if (hitL) { sent(hitL.sid, `${hitL.via}（列表校验）`); return; }
        const cand = mine.filter((x) => !spawned.has(String(x.sessionId)) && !isSubagentId(x.sessionId));
        if (cand.length) { sent(String(cand.reduce((p, q) => (Number(q.updatedAt || 0) >= Number(p.updatedAt || 0) ? q : p), cand[0]).sessionId), 'latest-session（列表）'); return; }
        if (direct.length) { sent(direct[0].sid, `${direct[0].via}（会话目录与列表里都找不到，直投）`); return; }
        appendEvent(wsKey, { t: 'notify.escalate', node: node.id, error: `本工作区没有能收消息的会话（索引 0 个，列表里 ${mine.length} 个，均为 quest 自建或子代理）` });
        return;
      }
    }
    if (direct.length) { sent(direct[0].sid, `${direct[0].via}（会话目录里找不到，直投）`); return; }   // 索引说没有也别丢：直投一次，投不出去会有 receipt-failed 留痕
    appendEvent(wsKey, { t: 'notify.escalate', node: node.id, error: '本工作区没有能收消息的会话；session/list 也不可用（超时或异常），无法复核' });
  } catch (e) {
    const rk = `${wsKey}|${node.id}`;
    const n = escalateRetry.get(rk) || 0;
    if (n < 2) {
      escalateRetry.set(rk, n + 1);
      const delay = n === 0 ? 30000 : 120000;
      appendEvent(wsKey, { t: 'notify.escalate-retry', node: node.id, attempt: n + 1, delayMs: delay, error: String(e?.message || e).slice(0, 140) });
      log(`notify.escalate 失败，${Math.round(delay / 1000)}s 后重试（第 ${n + 1} 次）:`, e?.message);
      setTimeout(() => { maybeNotifyFailure(wsKey, node, j, summary).catch(() => {}); }, delay);
      return;
    }
    escalateRetry.delete(rk);
    appendEvent(wsKey, { t: 'notify.escalate', node: node.id, error: String(e?.message || e).slice(0, 140), retries: 2 });
    log('notify.escalate 失败:', e?.message);
  }
}
const escalateRetry = new Map();   // `${wsKey}|${node.id}` -> 已重试次数
const runSecText = (j) => (j.runSec != null ? ` · 跑了 ${Math.round(j.runSec)}s` : '');

/** 成功回执（2026-09-19 署名回执制）：节点完成 → 一行短讯队列给署名派发者。
 *  无署名（自动链/旧节点/未升级插件）不回执——那类由收尾汇总兜底。 */
/** 角色锚点尾巴（2026-09-21 用户实测："主对话和子对话交流久了会忘记自己是主对话"）。
 *  长对话里"我是主对话"没有稳定锚点，全靠上下文推断；而主对话天天收子对话格式的回报，
 *  久了会漂移成"我也该向谁汇报"。每条 quest→会话 的消息都带上收件人角色，反复强化。 */
function roleTail(wsKey, sid) {
  try {
    const main = String(loadConvergeState()[wsKey]?.mainSessionId || '');
    if (main && String(sid) === main) {
      return '\n——角色：主对话（汇总筛选后决定是否点名用户；回报到你为止）';
    }
    return '\n——角色：子对话（结果交给主对话，别越级）';
  } catch { return ''; }
}

/** F1（2026-09-24）progress_push 的投递腿：把一行进度摘要按回执同款通道推给派发者。
 *  只推署名派发的节点（回执制同款边界——自动链节点不推，防轰炸）；投递失败只落账不重试。 */
async function pushProgressToDispatcher(wsKey, node, text) {
  let by = '';
  try {
    const raw = readLedgerEvents(wsKey);
    for (let i = raw.length - 1; i >= 0; i--) { let ev = raw[i]; if (!ev) continue; if (ev.node === node.id && (ev.t === 'node.dispatched' || ev.t === 'quick.dispatched') && ev.dispatchedBy) { by = String(ev.dispatchedBy); break; } }
  } catch {}
  if (!by) return false;
  try {
    const { NodeApiClient } = await import('./lib/dsh-client-v2.mjs');
    const api = new NodeApiClient(CFG.dshBaseUrl, 20000, { token: CFG.dshToken || undefined, tokenLog: CFG.dshTokenLog || undefined });
    await api.sessions.prompt({ sessionId: by, mode: 'queue', content: [{ type: 'text', text }] });
    return true;
  } catch (e) { log('progress_push 投递失败:', e?.message); return false; }
}

/** F1：日志尾的"最后一行有意义内容"（≤160 字符），做进度摘要用。 */
function lastMeaningfulLine(tailText) {
  const lines = String(tailText || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  return (lines[lines.length - 1] || '').slice(0, 160);
}

// ── 回执合并（2026-10-08 三件套之一）────────────────────────────────────────
// 用户反馈：一大批 verdict ok/no-checkpoint/suspect 每条都占主对话一轮上下文。
// 规则：同一目标会话的回执/失败上报攒进 90s 窗口，满批 12 条立即冲刷；
// 单条 = 原文照发；多条 = 合并摘要（各类计数 + 每条首行 180 字）。quest 重启会丢
// 未冲刷批次（可接受：账本是真相源，回执只是通知）。
const receiptBuf = new Map();   // `${wsKey}|${sid}` -> { items: [], timer }
function queueReceiptPrompt(wsKey, sid, line) {
  if (!sid || !line) return;
  // 2026-10-10：外部 harness 署名（如 zcode:glm，非 DSH 会话 id）——回执不投 DSH prompt
  // （prompt 对不存在的会话会 404 并刷错误日志）。外部署名方自带完成信号：
  // quest_status/quest_log 随查随有、quest_track 全景登记、各家自己的后台通知。
  // 背景：此前 MCP 派单不带署名 → 完成时兜底投给登记主对话（DSH），它收到莫名回执（用户实测）。
  if (!String(sid).startsWith('session-')) {
    log(`回执跳过（外部署名 ${String(sid).slice(0, 30)}）：${String(line).split('\n')[0].slice(0, 120)}`);
    return;
  }
  // 2026-10-08（审核会话遗留⑥收口）：窗口认配置 notify.receiptBatchSec（默认 90s，显式 0=立即发）——
  // 与 QQ 侧的 notify.failureBatchSec（batchFailPush 用）分工互不干扰。
  const winRaw = Number(CFG.notify?.receiptBatchSec);
  const win = Number.isFinite(winRaw) && winRaw >= 0 ? winRaw : 90;
  if (win === 0) { flushSingleReceipt(wsKey, sid, line); return; }
  const key = wsKey + '|' + sid;
  let b = receiptBuf.get(key);
  if (!b) { b = { items: [], timer: null }; receiptBuf.set(key, b); }
  b.items.push(String(line));
  if (!b.timer) b.timer = setTimeout(() => { flushReceipts(key).catch(() => {}); }, win * 1000);
  if (b.items.length >= 12) flushReceipts(key).catch(() => {});
}
/** 投一条排队消息到会话（2026-12-01）：传输失败/超时按 10s、40s 重试两次；DSH 返回 result.ok=false
 *  （如会话已不存在）不重试——重试也没用。最终失败落 notify.receipt-failed 账本事件（此前只打一行日志，丢了无痕）。 */
async function promptWithRetry(wsKey, sid, text, label) {
  let lastErr;
  for (let i = 0; i < 3; i++) {
    try {
      const { NodeApiClient } = await import('./lib/dsh-client-v2.mjs');
      const api = new NodeApiClient(CFG.dshBaseUrl, 30000, { token: CFG.dshToken || undefined, tokenLog: CFG.dshTokenLog || undefined });
      const resp = await api.sessions.prompt({ sessionId: sid, mode: 'queue', content: [{ type: 'text', text }] });
      if (resp?.result?.ok === false) {
        lastErr = new Error(`DSH 拒收: ${JSON.stringify(resp.result.error ?? {}).slice(0, 140)}`);
        break;
      }
      return true;
    } catch (e) {
      lastErr = e;
      if (i < 2) await new Promise((r) => setTimeout(r, [10000, 40000][i]));
    }
  }
  try { appendEvent(wsKey, { t: 'notify.receipt-failed', sessionId: sid, error: String(lastErr?.message || lastErr).slice(0, 140), head: String(text).split('\n')[0].slice(0, 120) }); } catch {}
  log(`${label}投递失败:`, lastErr?.message);
  return false;
}
async function flushSingleReceipt(wsKey, sid, line) {
  await promptWithRetry(wsKey, sid, line + roleTail(wsKey, sid), '回执直发');
}
async function flushReceipts(key) {
  const b = receiptBuf.get(key);
  if (!b) return;
  receiptBuf.delete(key);
  if (b.timer) clearTimeout(b.timer);
  const barI = key.indexOf('|');
  const wsKey = key.slice(0, barI), sid = key.slice(barI + 1);
  let text;
  if (b.items.length === 1) {
    text = b.items[0];
  } else {
    const counts = {};
    for (const s of b.items) { const c = [...s][0]; counts[c] = (counts[c] || 0) + 1; }
    const parts = [];
    if (counts['\u2705']) parts.push(`完成 ${counts['\u2705']}`);
    if (counts['\u274c']) parts.push(`失败 ${counts['\u274c']}`);
    if (counts['\ud83d\udee0'] || counts['\ud83d\udd27']) parts.push(`修复中 ${(counts['\ud83d\udee0'] || 0) + (counts['\ud83d\udd27'] || 0)}`);
    const known = ['\u2705', '\u274c', '\ud83d\udee0', '\ud83d\udd27'];
    const otherN = Object.entries(counts).filter(([c]) => !known.includes(c)).reduce((a, [, n]) => a + n, 0);
    if (otherN) parts.push(`其它 ${otherN}`);
    text = `\ud83d\udccb【回执·合并 ${b.items.length} 条】${parts.join(' · ')}\n`
      + b.items.map((s) => '- ' + s.split('\n')[0].slice(0, 180)).join('\n')
      + '\n详情：quest_log 读各节点日志尾；全景 quest_status。';
  }
  text += roleTail(wsKey, sid);
  await promptWithRetry(wsKey, sid, text, '回执合并投递');
}

// ── 同脚本并发锁（2026-10-08 三件套之三）────────────────────────────────────
// §5.18 事故：两个会话同时派同一脚本，"先删后写"空窗互踩（s28_3d.csv 被并发覆盖）。
// 键 = 命令里第一个 .py 路径（与预检同款正则）；无 .py 用整串前 120 字符。
// 限制（明示）：内存锁，quest 重启即清——重启后仍在跑的孤儿不识别（可接受，steady-state 并发才是主场景）。
const scriptLocks = new Map();  // wsKey -> Map(scriptKey -> { node, startedAt })
function scriptKeyOf(cmd) {
  const s = String(cmd || '');
  // 2026-10-12 修（用户抓到的"包装器都被占了"）：中文路径预检规避方案让几乎所有命令都走
  // <包装器>.py --run=<真实脚本>.py 形态——原来抓"第一个 .py"恒等于抓包装器，全局一把锁，
  // 两个会话派不相干任务也互拒。锁的 key 改为优先取 --run= 的真实目标脚本。
  const rw = s.match(/--run[=\s]+([^\s"]+\.py)/i);
  if (rw && rw[1]) return rw[1].toLowerCase().replace(/\\/g, '/');
  const m = s.match(/\b[\w./\\:-]+\.py\b/);
  if (m && m[0]) return m[0].toLowerCase().replace(/\\/g, '/');
  return s.slice(0, 120).toLowerCase();
}

// ── 连败熔断（2026-10-08 M3）：同前缀 quick 连续 startup/prefailure 失败 ≥N → 拒单 ──
// 背景：FH1i v3~v6、ESP32 编译系都是 5 连 startup-failed——派发端每次换个新节点 id 盲试，
// fixBudget 管不到（新节点预算重置），每败一条还吃一串回执。规则：quick-<title>-<ts36>
// 去掉时间戳尾巴取前缀，账本窗口内该前缀连续 startup-failed / preflight-failed ≥ 阈值
// （judge.startupStrike，默认 3，<2 关闭）即拒；中间出现任何 ok/crashed/aborted/timeout
// 终态即断链重计。suspect 不计数也不断链（记账层信号，两可）。
function startupStrike(wsKey, node) {
  const N = Number(CFG.judge?.startupStrike ?? 3);
  if (N < 2) return null;
  const WIN = Number(CFG.judge?.startupStrikeMin ?? 30) * 60 * 1000;
  const pref = String(node.id || '').slice(0, String(node.id || '').lastIndexOf('-'));
  if (!pref) return null;
  let raw;
  try { raw = readLedgerEvents(wsKey); } catch { return null; }
  let strikes = 0; let lastWhy = '';
  const cutoff = Date.now() - WIN;
  for (let i = raw.length - 1; i >= 0 && i >= raw.length - 4000; i--) {
    let ev = raw[i]; if (!ev) continue;
    const at = Date.parse(ev.at || '') || 0;
    if (at && at < cutoff) break;                       // 倒扫出窗口即停
    if (!ev.node || !String(ev.node).startsWith(pref)) continue;
    if (ev.t === 'node.judged') {
      if (ev.verdict === 'startup-failed') { strikes++; if (!lastWhy) lastWhy = ev.via || ''; }
      else if (ev.verdict && ev.verdict !== 'suspect') return null;  // ok/crashed/aborted/… 断链
    } else if (ev.t === 'node.preflight-failed') {
      strikes++; if (!lastWhy) lastWhy = String(ev.error || '').slice(0, 80);
    }
  }
  return strikes >= N ? { n: strikes, why: lastWhy } : null;
}

function checkScriptLock(wsKey, cmd, ownNode) {
  const m = scriptLocks.get(wsKey);
  if (!m) return null;
  const k = scriptKeyOf(cmd);
  const cur = m.get(k);
  if (cur && cur.node !== ownNode) {
    // 陈旧锁兜底：取消/异常路径漏释放时，6 小时后自动失效（长任务 expectMinutes 也能对上）
    if (Date.now() - cur.startedAt > 6 * 3600 * 1000) { m.delete(k); return null; }
    return { held: cur, key: k };
  }
  return null;
}
function acquireScriptLock(wsKey, nodeId, cmd) {
  let m = scriptLocks.get(wsKey);
  if (!m) { m = new Map(); scriptLocks.set(wsKey, m); }
  m.set(scriptKeyOf(cmd), { node: nodeId, startedAt: Date.now() });
}
function releaseScriptLock(wsKey, nodeId) {
  const m = scriptLocks.get(wsKey);
  if (!m) return;
  for (const [k, v] of m) if (v.node === nodeId) m.delete(k);
}

async function maybeNotifyReceipt(wsKey, nodeId, runSec, summary) {
  let by = '';
  let isQuick = false;
  let isExplicit = false;
  try {
    const raw = readLedgerEvents(wsKey);
    for (let i = raw.length - 1; i >= 0; i--) {
      let ev = raw[i]; if (!ev) continue;
      if (ev.node !== nodeId) continue;
      if (ev.t === 'quick.dispatched') isQuick = true;                  // 单发任务（人/会话主动派）
      if (ev.t === 'node.dispatched' && ev.explicit) isExplicit = true; // 手工派 plan 节点（/api/dispatch，含 QQ /q派发）
      if ((ev.t === 'node.dispatched' || ev.t === 'quick.dispatched') && ev.dispatchedBy && !by) by = String(ev.dispatchedBy);
      if ((isQuick || isExplicit) && by) break;
    }
  } catch {}
  // 2026-10-29 署名净化（"C4x 回执 subagent 静默"事故）：AI 会把 quest_status 返回的 role 值
  // （'subagent'）学舌当 by 传——queueReceiptPrompt 的外部署名防御（非 session- 即静默跳过）
  // 会把它当真外部署名（zcode:glm 那类）而不投，回执石沉大海。合法署名只有两种形态：
  // session-<uuid>（DSH 会话）或 带冒号的命名署名（zcode:xxx / dsh:xxx）；其余一律视为
  // 无效署名，落回主对话兜底（main-fallback）——学舌值不再吞回执。
  if (by && !/^(session-[0-9a-f-]{10,}|[a-z0-9]+:[^:\s]+)$/i.test(by)) by = '';
  // 2026-09-20 补洞（用户抓到的不对称）：无署名任务**成功时完全静默**——失败有兜底（主对话层），
  // 成功没有。无署名的来源是常态：QQ 桥 /q派发 不带署名、插件未升级/未重启时派的任务、readopted 的旧任务。
  // 兜底规则：**人主动派的**（quick 单发，或手工 dispatch 的 plan 节点）→ 回执给登记主对话；
  // plan 链自动派发（纯 node.dispatched 无 explicit）→ 保持静默（收尾汇总覆盖，防轰炸）。
  let via = 'signed';
  if (!by) {
    const mainSid = loadConvergeState()[wsKey]?.mainSessionId || '';
    if ((!isQuick && !isExplicit) || !mainSid) return;
    by = mainSid; via = 'main-fallback';
  }
  try {
    // 2026-10-08 三件套之一：改走 90s 合并窗口（多条同类回执不再逐条轰炸主对话上下文）
    queueReceiptPrompt(wsKey, by, `✅【回执】节点 ${nodeId} 完成（${runSec != null ? Math.max(1, Math.round(runSec / 60)) + ' 分钟' : '时长未知'}）。${String(summary || '').split('\n')[0].slice(0, 150)}${via === 'main-fallback' ? '\n（本任务派发时未记录署名——QQ 桥派发或插件未升级；按兜底规则回执给主对话。）' : ''}`);
    appendEvent(wsKey, { t: 'notify.receipt', node: nodeId, sessionId: by, via });
    log(`notify.receipt ${wsKey}: ${nodeId} → ${String(by).slice(8, 16)}${via === 'main-fallback' ? '（兜底）' : ''}`);
  } catch (e) {
    appendEvent(wsKey, { t: 'notify.receipt', node: nodeId, error: String(e?.message || e).slice(0, 120) });
    log('notify.receipt 失败:', e?.message);
  }
}

/** Tier-0 节点级 QQ 推送的总闸（2026-09-18 用户定稿："只有收尾需要我决策时才通知"）。
 * notify.nodeEvents: false → 中途的成败/警告/修复类推送全部静音（收尾汇报与人工终止确认不受影响），
 * 需要人时由主对话用 quest_notify 工具点名——通知时点从'每个节点'收敛到'AI 判断需要人'。 */
function nodeEventPush(wsKey, text) {
  // 2026-09-23 根修（kl 反馈"同一个 catch 崩溃影响 5 节点"）：两处早退都必须返回 Promise——
  // ① nodeEvents:false（生产 9/19 起就是它）：裸 return undefined ⇒ 7 个调用点的 .catch 同步抛
  //    TypeError；fixer 在 fix.reported 之后崩（吞掉重派/结案），dispatchJob 预检失败路径更会让
  //    /api/run 挂死到超时。② kind=off 时 qqPush 返回 undefined（2026-09-22 只修了这半）。
  if (CFG.notify?.nodeEvents === false) return Promise.resolve();
  return Promise.resolve(qqPush(wsKey, text)).catch(() => {});
}

// ── 失败风暴聚合（2026-09-17 用户定稿："同一波失败只发一条汇总"）──────────────
// Tier-0 逐节点 QQ 推送在风暴日会打爆桥的 8/分钟、60/小时限额（当日实测 60/60 顶满 + 429 丢信）。
// 失败类（suspect/failed/timeout…一切非 ok）进缓冲，窗口 notify.failureBatchSec（默认 45s，显式 0=关）内合并成一条；
// ok 仍即时推——成功稀罕且有产物图跟随。单个失败不聚（免延迟）。
const FAIL_BATCH = new Map();   // wsKey -> { items: [{icon, text}], timer }
function batchFailPush(wsKey, icon, text) {
  const winRaw = Number(CFG.notify?.failureBatchSec);
  const win = Number.isFinite(winRaw) && winRaw >= 0 ? winRaw : 45;
  if (win === 0) { nodeEventPush(wsKey, text); return; }
  let b = FAIL_BATCH.get(wsKey);
  if (!b) { b = { items: [], timer: null }; FAIL_BATCH.set(wsKey, b); }
  b.items.push({ icon, text });
  if (b.timer) return;
  b.timer = setTimeout(() => {
    const cur = FAIL_BATCH.get(wsKey);
    FAIL_BATCH.delete(wsKey);
    if (!cur || !cur.items.length) return;
    if (cur.items.length === 1) {
      nodeEventPush(wsKey, cur.items[0].text);
      return;
    }
    const lines = cur.items.slice(0, 10).map((it, i) => `${i + 1}. ${it.text.split('\n')[0].slice(0, 130)}`);
    const more = cur.items.length > 10 ? `\n…共 ${cur.items.length} 个` : '';
    // 2026-10-08 修（GV2 四连败强推用户事故）：聚合汇总原来直调 qqPush 绕过了 nodeEvents 总闸——
    // failureBatchSec=0 时代此路径死路没人发现；审核会话恢复 45s 聚合后漏洞激活：
    // 单条失败被闸门静音、多条聚合反而强推。改走 nodeEventPush(带闸)。
    nodeEventPush(wsKey, `[❌ 失败汇总·${cur.items.length} 个节点（${win}s 窗口聚合，防刷屏限流）]\n${lines.join('\n')}${more}\n逐个排查用 quest_log；全景与判据见 quest_status。`.slice(0, 800));
    try { appendEvent(wsKey, { t: 'notify.fail-batch', count: cur.items.length }); } catch {}
  }, win * 1000);
  if (b.timer.unref) b.timer.unref();
}

/** 判定后的收尾：worker 总结（P2）→ 账本终结 → QQ（P3）→ 收件箱。 */
async function finishNode(wsKey, node, j, _code, runSec, startedAt = Date.now() - runSec * 1000) {
  let summary = '';
  if (CFG.workersEnabled !== false) {
    try { summary = await runWorker(wsKey, node, j, runSec); } catch (e) { log('worker 失败:', e.message); }
  }
  const ok = j.verdict === 'ok';
  releaseScriptLock(wsKey, node.id);   // 2026-10-08 三件套之三：任何终态都释放同脚本锁
  try { appendEvent(wsKey, { t: ok ? 'node.completed' : 'node.failed', node: node.id, verdict: j.verdict }); } catch (e) { log('落账本失败:', e?.message); }
  // 实验登记簿（2026-09-29 #1/#2）：终态自动落一条骨架（含环境指纹），假设/指标/结论
  // 由 agent 用 quest_exp_log 补记。fire-and-forget + 全容错——登记失败不影响节点收尾。
  registerExperiment(wsKey, node, j, runSec).catch(() => {});
  // 第 2 级·失败上报（2026-09-16 用户定稿）：失败要报告给派发它的主对话——否则派发者永远蒙在鼓里。
  // 指针式短讯（不带日志）+ 冷却防轰炸；目标=本工作区最新会话（queue 语义，忙则等）。auto_fix 已接手的跳过（修复者自己知道）。
  if (!ok && !node.quiet && !node.autoFix) maybeNotifyFailure(wsKey, node, j, summary).catch((e) => log('失败上报异常:', e?.message));
  // 成功回执（2026-09-19 用户定稿"署名回执制"）：谁派的活，**成败都回它**——接力（派活→等结果→
  // 接下一步）靠回执驱动，只有成功回执才闭环。仅署名派发才回（自动链节点不带署名，不轰炸；
  // 线级汇总仍归收尾）。notify.receipt=false 可关。
  if (ok && !node.quiet && CFG.notify?.receipt !== false) maybeNotifyReceipt(wsKey, node.id, runSec, summary).catch((e) => log('成功回执异常:', e?.message));
  try { pushInbox({ wsKey, node: node.id, verdict: j.verdict, summary }); } catch {}   // 2026-10-29 带 wsKey：status 按工作区取，防串台
  if (!node.quiet && !node.__suppressFinishPush && notifyKind(CFG) !== 'off') {
    const icon = ok ? '✅' : (j.verdict === 'timeout' ? '⏹' : '❌');
    const text = `[${icon} ${j.verdict}] ${node.id} · ${formatDur(runSec)}\n${summary || [j.via, j.detail].filter(Boolean).join(' · ') || j.error || ''}`.slice(0, 600);
    if (ok) nodeEventPush(wsKey, text);
    else batchFailPush(wsKey, icon, text);   // 失败进聚合窗口（2026-09-17）
  }
  try { writeProgress(wsKey); } catch (e) { log('writeProgress 失败:', e?.message); }
  // 产物图直推（2026-09-09）：成功节点把运行窗口内新产出的 png/jpg（≤push_images 张，默认 2）发 owner QQ
  if (ok && (node.pushImages ?? 2) > 0 && !node.quiet) pushArtifactImages(wsKey, node, startedAt).catch(() => {});
  // 依赖编排：成功续链 / 失败冻结下游 / 全线落定推收尾铃
  orchestrate(wsKey).catch(() => {});
  // WA 触发器：失败 + 节点声明 auto_fix + 预算未烧完 → 修复会话（最小修复+备份+重派）
  // 2026-10-08 三件套之二：aborted = 设计内中止（自检早退），不是故障——不修、不报失败链
  if (!ok && j.verdict !== 'aborted' && node.autoFix) {
    // 2026-09-23（三件"静默失败"复盘）：auto_fix 接手会跳过即时失败上报（防修复中重复打扰），
    // 但派发者至少要知道"已被接手"——否则像今早那样：失败被吸收、修复又当场崩，
    // 两头无消息，派发者以为任务凭空消失。给署名派发者发一行接手回执（不设冷却，同点名回执制）。
    maybeNotifyReceipt(wsKey, node.id, 0, `🛠【已接手自动修复】节点 ${node.id} 判定 ${j.verdict}（${j.via}）。修复中：改好自动重派并回执；放弃或超时会再通知你。`).catch(() => {});
    runFixer(wsKey, node, j, summary).catch(async (e) => {
      // 2026-09-23 保险：fixer 自身崩溃不能再次静音失败——落账 + 把被吸收的那条失败上报补发给派发者。
      // 同日降级（kl 建议"fixer 异常不改判定"）：若本次修复已成功落账 fix.reported（崩在收尾通知层，
      // 5 节点事故的实形——修复本身结论有效），则只记 fix.error，**不再把节点当失败重发上报**。
      log('fixer 异常:', e?.message);
      let repairConcluded = false;
      try {
        const raw = readLedgerEvents(wsKey);
        let lastAttempt = -1;
        for (let i = 0; i < raw.length; i++) {
          let ev = raw[i]; if (!ev) continue;
          if (ev.node !== node.id) continue;
          if (ev.t === 'fix.attempt') lastAttempt = i;
          if (ev.t === 'fix.reported' && i > lastAttempt) { repairConcluded = true; break; }
        }
      } catch {}
      try { appendEvent(wsKey, { t: 'fix.error', node: node.id, error: String(e?.message || e).slice(0, 300), ...(repairConcluded ? { note: '修复已落账，崩溃仅影响收尾通知，不重发失败上报' } : {}) }); } catch {}
      if (!repairConcluded) {
        await maybeNotifyFailure(wsKey, node, { ...j, via: `${j.via}（修复器异常：${String(e?.message || e).slice(0, 80)}）` }, summary).catch(() => {});
      }
    });
  }
}

/** 扫节点 cwd（不递归）里运行窗口内新产出的 png/jpg，按 mtime 取最新 N 张直推 QQ。
 *  时间窗用节点真实起点（worker 总结耗时几秒到几分钟，不能用 now-runSec 倒推，会把刚产出的图当旧货滤掉）。 */
async function pushArtifactImages(wsKey, node, startedAt) {
  const dir = node.shell === 'wsl' ? hostPathFor(node.cwd) : node.cwd; // WSL 节点：/mnt/<盘> 用原生盘路径，其余走 UNC
  if (!dir) return;
  const sinceMs = startedAt - 2000;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  const cands = [];
  for (const e of entries) {
    if (!e.isFile() || !/\.(png|jpe?g)$/i.test(e.name)) continue;
    const f = path.join(dir, e.name);
    try {
      const st = fs.statSync(f);
      if (st.mtimeMs > sinceMs && st.size > 0 && st.size <= 15 * 1024 * 1024) cands.push({ f, mtimeMs: st.mtimeMs });
    } catch {}
  }
  cands.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const c of cands.slice(0, node.pushImages ?? 2)) {
    await qqPushImage(wsKey, c.f, `[🖼 ${node.id}] ${path.basename(c.f)}`);
  }
}

/**
 * PID 复用防御：进程命令行里应含节点命令的指纹片段（我们派的是 cmd /c <command>，命令行原样可见）。
 * 查询失败（权限/超时）时退回只信存活信号——再认领错杀的代价由超时护栏承担，概率极低。
 */
function pidMatches(pid, node) {
  return new Promise((resolve) => {
    const fingerprint = node.command.replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 30);
    if (!fingerprint) return resolve(true);
    execFile('powershell', ['-NoProfile', '-Command',
      `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`],
    { windowsHide: true, timeout: 8000 }, (err, stdout) => {
      const cl = String(stdout || '').trim();
      if (err || !cl) return resolve(true);
      resolve(cl.toLowerCase().includes(fingerprint));
    });
  });
}

/**
 * 工作进程定位：账本 pid 是 cmd.exe 包装层，quest 崩溃时包装层可能先死而真正的
 * python/训练进程还活着（被挂到别的父进程下）。按命令行指纹搜全进程表找回它。
 * 排除探针自身（powershell）与 quest 自身（node）；拿 CreationDate 靠近节点起点再过滤一层。
 */
function findWorkerPid(node, startedAt) {
  return new Promise((resolve) => {
    const needle = node.command.replace(/\s+/g, ' ').trim().toLowerCase().replace(/"/g, '').slice(0, 40);
    if (!needle) return resolve(null);
    const psNeedle = needle.replace(/'/g, "''");
    const ps = `Get-CimInstance Win32_Process | Where-Object { $_.Name -ne 'powershell.exe' -and $_.Name -ne 'node.exe' -and $_.CommandLine -and ($_.CommandLine.ToLower() -replace '\\s+',' ').Contains('${psNeedle}') } | ForEach-Object { if ($_.CreationDate -gt [DateTimeOffset]::FromUnixTimeSeconds(${Math.floor(startedAt / 1000) - 120}).LocalDateTime) { "$($_.ProcessId)" } }`;
    execFile('powershell', ['-NoProfile', '-Command', ps], { windowsHide: true, timeout: 12000 }, (err, stdout) => {
      if (err || !String(stdout || '').trim()) return resolve(null);
      const pid = Number(String(stdout).trim().split(/\r?\n/)[0]);
      resolve(Number.isFinite(pid) && pid > 0 ? pid : null);
    });
  });
}

/** 引号感知分词（探针用）：python -c "print('x')" → ['python','-c',"print('x')"]。
 *  外层引号按 shell 语义消费，内层原样保留——探针不经过 cmd.exe，绕开其剥引号的老毛病。 */
function shellSplit(s) {
  const out = [];
  let cur = '';
  let q = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === q) q = null; else cur += c; continue; }
    if (c === '"' || c === "'") { q = c; continue; }
    if (/\s/.test(c)) { if (cur) { out.push(cur); cur = ''; } continue; }
    cur += c;
  }
  if (cur) out.push(cur);
  return out;
}

/** WSL 单元存活探测（systemd service 模式）。探测本身会按需拉起 WSL VM。 */
function wslUnitActive(unit) {
  return new Promise((resolve) => {
    execFile('wsl.exe', ['-d', WSL_DISTRO(), '--exec', 'systemctl', 'is-active', '--quiet', unit],
    { windowsHide: true, timeout: 12000 }, (err) => {
      resolve(!err); // is-active --quiet：退出码 0 = 活着
    });
  });
}

/**
 * 孤儿再认领（2026-09-09）：quest 重启后接管仍存活的作业。
 * 句柄直挂（stdio fd）保证子进程在 quest 死亡期间继续跑、继续写日志；
 * 这里轮询 PID 等退出（拿不到退出码，判定走关键词/产物证据路线），
 * 超时护栏按原起点重算剩余时间，watch 规则照常挂，/q停 照常可用。
 */
async function adoptOrphan(wsKey, node, n) {
  const startedAt0 = Date.parse(n.startedAt) || Date.now();

  // ── WSL 节点的再认领（2026-09-10）：账本里的 pid 是 wsl.exe 中继（quest 重启后已死，无意义），
  // 真正的存活判据是 WSL 内的 pidfile（setsid 进程组长）。日志在 WSL 内部，UNC 路径持久有效。
  if (node.shell === 'wsl') {
    const safe = wsKey.replace(/[^a-zA-Z0-9_-]/g, '_').slice(-40);
    const base = `/home/${WSL_USER()}/quest-logs/${safe}/${node.id}-${n.logTs}`;
    const logFile = wslUnc(`${base}.log`);
    const startedAt = startedAt0;
    // 单元名持久化在 .unit 文件里（新）；没有则按派发时的规则重建（旧账本兼容）
    let unit = '';
    try { unit = fs.readFileSync(wslUnc(`${base}.unit`), 'utf8').trim(); } catch {}
    if (!unit) unit = `quest-${String(node.id).replace(/[^a-zA-Z0-9_.-]/g, '_')}-${n.logTs}`.slice(0, 90);
    n.wslUnit = unit;
    // 判"WSL 作业是否结束"要用两个独立信号，任一表示"还在跑"就不结案：
    //   ① 日志尾没有 EXIT_CODE:<n>（包装器最后写它，是"跑完了"的权威信号）
    //   ② systemd 单元仍 active
    // 2026-09-14 事故：重启对账在进程起来约 9 秒后就问一次 is-active，而单元可能还没被
    // systemd-run 建出来（或 VM 刚醒）→"问不到"被当成"死了"→ 明明还在跑的任务被判 suspect
    // （实测：75 秒后日志写着"训练完成 / EXIT_CODE:0"、产物也落盘，却已经判了 failed）。
    // 教训与 DSH 看门狗那次一样：**必须把"问不到"和"确实不活"分开**。
    const finishedByLog = () => /EXIT_CODE:\s*\d+/.test(readTail(logFile, 2048));
    const finished0 = finishedByLog();
    let alive = finished0 ? false : await wslUnitActive(unit);
    if (!finished0 && !alive) {
      for (let i = 0; i < 3 && !alive; i++) { // 宽限期：单元/VM 可能还在起
        await new Promise((r) => setTimeout(r, 5000));
        if (finishedByLog()) break;
        alive = await wslUnitActive(unit);
      }
    }
    const finished = finished0 || finishedByLog();
    if (finished || !alive) {
      appendEvent(wsKey, { t: 'node.readopted', node: node.id, result: 'gone-wsl' });
      const runSec = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
      const metrics = extractMetrics(logFile);
      if (Object.keys(metrics).length) appendEvent(wsKey, { t: 'node.metrics', node: node.id, metrics });
      const recovered = recoverExitCode(logFile);
    const j = judge(node, recovered == null ? 0 : recovered, runSec, logFile);
      j.via = `${j.via}（quest 重启期间${finished ? '作业已结束，按日志退出码/产物判定' : 'WSL 进程已消失，按产物/关键词判定'}）`;
      try {
              node.__startedAt = n.startedAt;
              if (await offerResume(wsKey, node, j, n.resumeCount, n.interrupted, { cfg: CFG, appendEvent, qqPush, pushInbox, findLatestCheckpoint, wslUnc, log })) node.__suppressFinishPush = true;
            } catch (e) { log('续跑检测失败:', e?.message); }
      appendEvent(wsKey, { t: 'node.judged', node: node.id, verdict: j.verdict, via: j.via, file: j.file || undefined, ...(j.detail ? { detail: j.detail } : {}) });
      await finishNode(wsKey, node, { ...j, logFile }, null, runSec, startedAt);
      return;
    }
    const timeoutMs = (node.timeoutSeconds > 0 ? node.timeoutSeconds : node.expectMinutes * 2 * 60) * 1000;
    let timedOut = false;
    const job = { child: { pid: 0 }, timers: [], cancelledByHuman: null, killedByWatch: null, wslUnit: unit };
    activeJobs.set(`${wsKey}|${node.id}`, job);
    appendEvent(wsKey, { t: 'node.readopted', node: node.id, result: 'adopted-wsl' });
    job.timers.push(setTimeout(() => { timedOut = true; killJobTree(job, 0); }, Math.max(0, startedAt + timeoutMs - Date.now())));
    setupWatch(wsKey, node, job, logFile, 0);
    const iv = setInterval(async () => {
      // 盯梢判"还在跑"同样要两个信号：日志没有终标记 **且** 单元活着 → 继续等；
      // 否则（日志写了 EXIT_CODE，或单元确实不在了）才结案。
      if (!finishedByLog() && (await wslUnitActive(unit))) return;
      clearInterval(iv);
      handleNodeExit(wsKey, node, { code: null, timedOut, logFile, startedAt, timeoutMs, job, pid: 0, reAdopted: true });
    }, 10000);
    job.timers.push(iv);
    log(`WSL 再认领: ${wsKey}/${node.id}`);
    return;
  }

  let pid = Number(n.pid);
  let alive = false;
  try { process.kill(pid, 0); alive = true; } catch {}
  if (alive && !(await pidMatches(pid, node))) alive = false;
  const logFile = path.join(dirOf(wsKey), 'logs', `${node.id}-${n.logTs}.log`);
  const startedAt = startedAt0;

  if (!alive) {
    // 包装层（cmd.exe）可能先死而工作进程还在：按命令指纹找回真正的负载
    const found = await findWorkerPid(node, startedAt);
    if (found) {
      pid = found;
      alive = true;
    }
  }

  if (!alive) {
    // 进程在 quest 停机期间已消失（跑完或崩了）：按证据判定落终态，账本留痕
    appendEvent(wsKey, { t: 'node.readopted', node: node.id, pid, result: 'gone' });
    const runSec = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
    const metrics = extractMetrics(logFile);
    if (Object.keys(metrics).length) appendEvent(wsKey, { t: 'node.metrics', node: node.id, metrics });
    const recovered = recoverExitCode(logFile);
    const j = judge(node, recovered == null ? 0 : recovered, runSec, logFile);
    j.via = `${j.via}（quest 重启期间进程已消失，按产物/关键词判定）`;
    try {
              node.__startedAt = n.startedAt;
              if (await offerResume(wsKey, node, j, n.resumeCount, n.interrupted, { cfg: CFG, appendEvent, qqPush, pushInbox, findLatestCheckpoint, wslUnc, log })) node.__suppressFinishPush = true;
            } catch (e) { log('续跑检测失败:', e?.message); }
    appendEvent(wsKey, { t: 'node.judged', node: node.id, verdict: j.verdict, via: j.via, file: j.file || undefined, ...(j.detail ? { detail: j.detail } : {}) });
    await finishNode(wsKey, node, { ...j, logFile }, null, runSec, startedAt);
    return;
  }

  const timeoutMs = (node.timeoutSeconds > 0 ? node.timeoutSeconds : node.expectMinutes * 2 * 60) * 1000;
  let timedOut = false;
  const job = { child: { pid }, timers: [], cancelledByHuman: null, killedByWatch: null };
  activeJobs.set(`${wsKey}|${node.id}`, job);
  questPids.set(pid, Date.now() + 24 * 3600 * 1000);
  appendEvent(wsKey, { t: 'node.readopted', node: node.id, pid, result: 'adopted' });
  // 超时护栏按原起点续算；已超时的立刻杀
  job.timers.push(setTimeout(() => {
    timedOut = true;
    killJobTree(job, pid);
  }, Math.max(0, startedAt + timeoutMs - Date.now())));
  setupWatch(wsKey, node, job, logFile, pid);
  const iv = setInterval(() => {
    let a = false;
    try { process.kill(pid, 0); a = true; } catch {}
    if (!a) handleNodeExit(wsKey, node, { code: null, timedOut, logFile, startedAt, timeoutMs, job, pid, reAdopted: true });
  }, 5000);
  job.timers.push(iv);
  log(`再认领孤儿: ${wsKey}/${node.id} pid=${pid}`);
}

/**
 * 修复会话（2026-09-09 WA 化第一步）：
 * 失败节点（判定非 ok）+ auto_fix:true + fix.attempt 次数 < fix_budget →
 * 建一个带写权限的一次性修复会话：输入崩溃日志尾+worker 诊断+修复纪律 →
 * 回复以 FIX_OK / FIX_GIVEUP 结尾 → FIX_OK 则解冻下游并重派本节点。
 * 纪律写死：只做机械性最小修复（显存/参数/路径/环境），改前先 .bak，不碰实验逻辑。
 */
async function runFixer(wsKey, node, j, diagnosis) {
  // 可插拔后端（v0.5）：非 dsh 时由 backends.mjs 处理（cli / off）
  const _fAlt = await fixerViaBackend(wsKey, node, j, diagnosis, { cfg: CFG, completeText, readTail, log, qqPush, appendEvent, buildState, parsePlan, dispatchJob });
  if (_fAlt) return;
  const state = buildState(wsKey);
  const st = state.nodes[node.id] ?? {};
  const attempt = (st.fixCount ?? 0) + 1;
  if (attempt > (node.fixBudget ?? 2)) {
    appendEvent(wsKey, { t: 'fix.stopped', node: node.id, reason: `预算耗尽（${node.fixBudget ?? 2} 次）` });
    nodeEventPush(wsKey, `[🛑 自动修复停手] ${node.id}：${node.fixBudget ?? 2} 次尝试后仍失败，等人工。
最近一次修复：${String(st.lastFix || '').slice(0, 200)}`).catch(() => {});
    return;
  }
  appendEvent(wsKey, { t: 'fix.attempt', node: node.id, n: attempt });

  // 2026-10-17 双修护栏：告知原派发者"自动修复已启动"——防它收到失败回执后自己重派、与 fixer 双修同一节点
  try {
    let fixBy = '';
    for (const ev of readLedgerEvents(wsKey)) {
      if ((ev.t === 'quick.dispatched' || ev.t === 'node.dispatched') && ev.node === node.id && ev.dispatchedBy) {
        fixBy = String(ev.dispatchedBy);
        if (ev.t === 'quick.dispatched') break;
      }
    }
    if (fixBy) queueReceiptPrompt(wsKey, fixBy,
      `🔧【fix 已启动】节点 ${node.id}：quest 拉起自动修复（第 ${attempt} 次）。请勿重复处理——要接管就 quest_cancel 该节点（联动停修），修复结果会另行回执。`);
  } catch {}

  const api = await getClient();
  const { createTurnCollector } = await import('./lib/dsh-client-v2.mjs');
  let sessionId = null;
  try {
    const created = await api.sessions.create({ cwd: winCwd(node.cwd || os.homedir()), agentPreset: CFG.fixerPreset || 'quest-fixer' });
    if (!created.result.ok) throw new Error(JSON.stringify(created.result.error).slice(0, 120));
    sessionId = created.result.value.sessionId;
    activeWorkers.add(sessionId);
    try { appendEvent(wsKey, { t: 'fix.session', node: node.id, sessionId }); } catch {}   // 登记为 quest 自建（防死信定向）
    const collector = createTurnCollector();
    let done; const turnP = new Promise((r) => { done = r; });
    workerCollectors.set(sessionId, { collector, resolve: done });

    const logTail = (() => {
      if (!j.logFile) return '';
      if (/\.(pt|npz|pth|ckpt|png|jpg|h5|npy|bin)$/i.test(j.logFile)) return '';
      return readTail(j.logFile, 4096);
    })();
    const script = String(node.command || '').match(/\b([\w.\-]+\.py)\b/)?.[1] || '';

    await api.sessions.prompt({
      sessionId, mode: 'queue',
      content: [{ type: 'text', text: `【自动修复任务】节点 ${node.id} 第 ${attempt}/${node.fixBudget ?? 2} 次尝试失败，请你做最小修复。

命令：${node.command}
判定：${j.verdict}（${j.via}）
${diagnosis ? `前一位分析员的诊断：
${diagnosis}` : ''}

崩溃日志尾部：
${logTail}

修复纪律（违反即失败）：
1. 只做机械性修复：显存不足→调小 batch/梯度累积/相关参数；NaN→调小学习率/加 clip；路径/环境错→修路径；缺依赖→修 import。绝不修改实验逻辑、模型结构、数据处理方法。
2. 动任何文件之前先复制一份 .bak-<今天日期> 备份。
3. 改完对主脚本跑 py_compile 验证；需要看中间量（张量形状/变量值/路径是否存在）可调 quest_probe 跑 30 秒内的诊断命令（如 python -c），改前改后都可以探。
4. 你的回复：先一句话说明改了什么文件什么参数，然后以单独一行 "FIX_OK" 结尾；如果判断这问题不属于机械性修复（需要人决策），回复原因并以 "FIX_GIVEUP" 结尾。` }],
    });
    const ended = await Promise.race([turnP, new Promise((_, rej) => setTimeout(() => rej(new Error('修复会话超时（8min）')), 480000))]);
    const reply = (ended?.text || '').trim();
    // 客观 diff：修复后对 cwd 里的 .bak-* 与原文件做逐行对比（不信任自述）
    let diffLines = [];
    try {
      const files = fs.readdirSync(node.cwd || '.');
      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      for (const f of files) {
        const m2 = f.match(/^(.+)\.bak-\d{8}$/);
        if (!m2 || !files.includes(m2[1])) continue;
        const orig = fs.readFileSync(path.join(node.cwd, m2[1]), 'utf8').split(/\r?\n/);
        const bak = fs.readFileSync(path.join(node.cwd, f), 'utf8').split(/\r?\n/);
        for (let li = 0; li < Math.max(orig.length, bak.length); li++) {
          if (orig[li] !== bak[li]) diffLines.push(`${m2[1]}:${li + 1}: ${String(bak[li] ?? '(删)').trim().slice(0, 80)} → ${String(orig[li] ?? '(删)').trim().slice(0, 80)}`);
        }
      }
    } catch {}
    const diff = diffLines.slice(0, 20).join('\n');
    const giveup = /FIX_GIVEUP/i.test(reply.slice(-200));
    const okFix = /FIX_OK/i.test(reply.slice(-200));
    appendEvent(wsKey, { t: 'fix.reported', node: node.id, changes: reply.slice(0, 600), diff: diff || '(无文件改动)' });
    if (!node.quiet && notifyKind(CFG) !== 'off') {
      nodeEventPush(wsKey, `[🔧 自动修复 ${giveup ? '放弃' : okFix ? '完成' : '未知'}] ${node.id} 第${attempt}次
${reply.slice(0, 250)}${diff ? `
── 实际改动 ──
${diff}` : ''}`.slice(0, 900)).catch(() => {});
    }
    if (okFix) {
      // 解冻下游 + 重派本节点
      const plan = parsePlan(state.plan || '');
      const reach = new Set([node.id]);
      for (;;) {
        const add = (plan.nodes || []).filter((n2) => (n2.after ?? []).some((a) => reach.has(a)) && !reach.has(n2.id)).map((n2) => n2.id);
        if (!add.length) break;
        for (const a of add) reach.add(a);
      }
      for (const id of reach) {
        if (['frozen', 'ready'].includes(state.nodes[id]?.status ?? '')) appendEvent(wsKey, { t: 'node.unfrozen', node: id });
      }
      log('fixer 重派:', node.id);
      dispatchJob(wsKey, node).catch(() => {});
    } else if (giveup) {
      appendEvent(wsKey, { t: 'fix.stopped', node: node.id, reason: '修复会话判断需人工' });
    }
  } finally {
    if (sessionId) {
      activeWorkers.delete(sessionId);
      workerCollectors.delete(sessionId);
      try { await api.workspace.archiveSession({ sessionId }); } catch {}
    }
  }
}

/**
 * 依赖编排（2026-09-08 流水线支持）：
 * - 节点 completed → after 指向它的 pending 节点自动派发（manual:true 只标 ready 等人）
 * - 节点 failed/timeout → 下游冻结；全部节点终态 → line.concluded + QQ 收尾铃
 * 每个终态事件后调用；同刻多就绪只推进一个（链式天然串行）。
 */
// ── 静默判定（2026-09-13）：回答"任务是不是真的都完成了" ─────────────────────
// 为什么需要它：quest 原来只在"plan 声明的节点全部终态"时推一次"任务线结束"，而且只推一次。
// 真实事故：某工作区 4 个 plan 节点 9/8 就全终态，之后又跑了 29 个 quest_run 快速单发任务，
// 用户却再也收不到任何"都完成了"的信号——因为 (a) 判定只看 plan.nodes，quick 节点不在里面；
// (b) 有个"只响一次"的守卫。用户侧的感受就是"我根本不知道子对话是在改代码、在重派，还是真完了"。
//
// 判据：没有非终态节点 + 最近 quietMinutes 分钟账本里没有任何动作（含 probe.run——那说明
// AI/人在工作区里干活）+ 上次静默之后又有过新动作（所以可重复，不是一次性）。
// 诚实边界：这是"收敛推断"不是"完成保证"——agent 会不会再派任务事前不可观测，
// 所以通知里必须写清依据（最近动作多久前、共几个节点）。
const TERMINAL_STATUS = ['completed', 'failed', 'timeout', 'frozen', 'cancelled', 'skipped'];
const tsOf = (x) => (x ? Date.parse(x) || 0 : 0);

/** 工作区活跃度快照（/api/status 与 progress.md 共用，不触发通知）。 */
// C：DSH 会话活跃度——直接回答"子对话现在在不在干活"
//
// DSH 的 session/list 返回 SessionSummary { sessionId, updatedAt, running, cwd, parentSessionId, origin }，
// 其中 running 是布尔、cwd 能跟工作区对上。所以"子对话忙不忙"是可读的事实，而不是推断。
//
// 三条设计约束：
//   1) /api/status 会被 dashboard 频繁轮询 → 绝不能在请求路径上打 DSH。只由巡检（每 sweepSeconds）刷新，
//      状态查询读缓存。探测失败 = 当作"不知道"，不门控（宁可不拦，也不能因为 DSH 抽风把信号憋死）。
//   2) 会话按 cwd 匹配工作区（复用 wsKeyOf 的归一化），匹配不到就退化为不门控。
//   3) 这是 DSH 的内部 RPC 形状，不是稳定公开 API：所有异常都必须被吞掉并降级。
let dshSessCache = { at: 0, items: null };

/** 会话的可读标签（2026-09-21 用户实测："8c7a3897 这个名字和乱码没啥区别"）。
 *  QQ 消息里不能再甩十六进制前缀——用 DSH 侧栏里用户认识的那个**会话标题**。
 *  走 dshSessCache（巡检每轮刷新的全局缓存，同步零成本）；查不到时退回短 ID。 */
function sessionLabel(sid) {
  const short = String(sid || '').slice(8, 16);
  try {
    const items = dshSessCache.items;
    if (Array.isArray(items)) {
      const s = items.find((x) => String(x.sessionId) === String(sid));
      const t = String(s?.projections?.values?.title || '').trim();
      if (t) return `「${t.slice(0, 24)}」`;
    }
  } catch {}
  return short ? `${short}…` : '(未知会话)';
}

/** 刷新会话列表缓存（只由巡检与非请求路径调用）。 */
async function refreshDshSessions() {
  try {
    // dsh-client 与 worker 会话处一致用动态 import（只在真要连 DSH 时才加载）
    const { NodeApiClient } = await import('./lib/dsh-client-v2.mjs');
    // 2026-10-09 修（dsh:null 全天 + 自动收单瘫痪根因）：会话总数涨到 3483 后，
    // sessions.list 响应跨过 8s 线——探测天天超时。8s→30s（桥同款 20s 都活着，留足余量）。
    // 2026-12-01 再修：会话涨到近万个，实测 list 要 35s，30s 又被跨过（失败上报 46% 丢失的根因）。
    // 30s→120s，并让所有调用方共用这一份快照（listSessionsCached），别各拉各的。
    const api = new NodeApiClient(CFG.dshBaseUrl, 120000, { token: CFG.dshToken || undefined, tokenLog: CFG.dshTokenLog || undefined });
    const resp = await api.sessions.list({});
    const items = resp?.result?.value?.items ?? [];
    dshSessCache = { at: Date.now(), items: Array.isArray(items) ? items : [] };
  } catch (e) {
    dshSessCache = { at: Date.now(), items: null }; // 失败也记时间，避免每个巡检周期都重试轰炸
    log('会话探测失败（按"不知道"处理）:', e?.message);
  }
  return dshSessCache.items;
}

/** 共享的会话列表快照（2026-12-01）：maxAgeMs 内有快照直接用；否则发起一次刷新，并发调用方共用同一个在途请求。
 *  返回 items 数组；拉取失败返回 null（refreshDshSessions 失败时 items 置 null）。 */
let dshListInflight = null;
async function listSessionsCached(maxAgeMs = 60000) {
  if (dshSessCache.items && Date.now() - dshSessCache.at < maxAgeMs) return dshSessCache.items;
  if (!dshListInflight) dshListInflight = refreshDshSessions().finally(() => { dshListInflight = null; });
  return dshListInflight;
}

// ── 工作区会话索引（2026-12-02）──────────────────────────────────────────────────────
// DSH 按项目目录分目录存会话，目录名可由工作区路径算出（规则与核对记录见 lib/session-index.mjs）：
// "本工作区有哪些会话、谁最新"读一个目录就有（最大的工作区约 300 ms），不必等全量 session/list（35 秒起，随会话数线性变慢）。
// 仍需走 session/list 的只剩：running 状态、标题、父子关系（dshActivity / sweepSpawns / sessionLabel）。
const dshIndex = createSessionIndex({ dshHome: () => CFG.dshHome, wsKeyOf, log });

/** 兜底收件人：本工作区最新一个"能收消息的"会话——排除 quest 自建会话与 DSH 原生子代理。只读会话目录。 */
function pickFallbackSession(wsKey, spawned) {
  const skip = spawned || questSpawnedSids(wsKey);
  const cand = dshIndex.sessions(wsKey).filter((x) => !x.sub && x.sessionId.startsWith('session-') && !skip.has(x.sessionId));
  return cand.length ? String(cand[0].sessionId) : '';
}

const wsListRecheck = new Map();   // wsKey -> 上次"快照里也没有本工作区会话、于是强制刷新"的时间

/** 索引为空时的复核：取 DSH 全量列表里属于本工作区的会话。
 *  快照（巡检每轮刷）最多旧一个巡检周期，不能无条件当真：
 *   - 要核对具体会话（mustContain：派发者 / 主对话的 id）时，快照里没有它们就强制刷新一次——否则会误以为
 *     "派发者不在本工作区"，退而投给最新会话（沙盒回归里就这样把上报投错过人）；
 *   - 不核对具体会话时，快照里一个本工作区会话都没有也强制刷新一次（服务刚启动时刷的快照可能是空的），
 *     同一工作区 5 分钟内不重复——免得没有会话的工作区每失败一次就让 DSH 算一遍全量列表。
 *  返回 null = 列表不可用。 */
async function listSessionsForWsKey(wsKey, mustContain = []) {
  const byWs = (x) => { try { return wsKeyOf(String(x.cwd ?? '')) === wsKey; } catch { return false; } };
  const now = Date.now();
  const snap = dshSessCache.items && now - dshSessCache.at < 10 * 60 * 1000 ? dshSessCache.items.filter(byWs) : null;
  const want = mustContain.map(String).filter(Boolean);
  const snapOk = !!snap && (want.length
    ? want.some((id) => snap.some((x) => String(x.sessionId) === id))
    : snap.length > 0 || now - (wsListRecheck.get(wsKey) || 0) < 5 * 60 * 1000);
  if (snapOk) return snap;
  wsListRecheck.set(wsKey, now);
  const items = await listSessionsCached(0);
  return items ? items.filter(byWs) : null;
}

/** 同上的异步版：索引里这个工作区一个会话都没有时，用全量列表快照复核（10 分钟内的现成快照，通常不等）——
 *  与失败上报的口径一致：可能是真没有会话，也可能是索引不认识 DSH 的会话根。 */
async function pickFallbackSessionAsync(wsKey, spawned) {
  const sync = pickFallbackSession(wsKey, spawned);
  if (sync || dshIndex.sessions(wsKey).length) return sync;
  const mine = await listSessionsForWsKey(wsKey);
  if (!mine) return '';
  const skip = spawned || questSpawnedSids(wsKey);
  const cand = mine.filter((x) => !skip.has(String(x.sessionId)) && !isSubagentId(x.sessionId));
  return cand.length ? String(cand.reduce((p, q) => (Number(q.updatedAt || 0) >= Number(p.updatedAt || 0) ? q : p), cand[0]).sessionId) : '';
}

/** 某工作区路径下的全部会话（最新在前）：读会话目录索引；索引里一个都没有时用全量列表快照复核
 *  （可能是真没有，也可能是索引不认识 DSH 的会话根——复核通常不等，巡检每轮都刷快照）。 */
async function pickWorkspaceSessions(wsPath) {
  const key = wsKeyOf(wsPath);
  const indexed = dshIndex.sessions(key);
  if (indexed.length) return indexed;
  return ((await listSessionsForWsKey(key)) || [])
    .map((it) => ({ sessionId: String(it.sessionId), updatedAt: Number(it.updatedAt || 0), sizeBytes: 0, dshDir: '', sub: !String(it.sessionId).startsWith('session-') }))
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

/** quest 自建的"一次性"会话：节点收尾、收尾总结、修复会话——不含 quest_spawn 的子对话（那是真对话）。导出旧会话时跳过它们。 */
function questEphemeralSids(wsKey) {
  const out = new Set();
  try {
    for (const ev of readLedgerEvents(wsKey)) {
      if (!ev?.sessionId) continue;
      if (ev.t === 'notify.converge.worker' || ev.t === 'worker.session' || String(ev.t).startsWith('fix.')) out.add(String(ev.sessionId));
      if (ev.t === 'spawn.created') out.delete(String(ev.sessionId));
    }
  } catch {}
  return out;
}

/** 读缓存并折算成某工作区的会话活跃度（同步、零 IO）。 */
function dshActivity(wsDir) {
  const items = dshSessCache.items;
  if (!items || !wsDir) return null;
  let key;
  try { key = wsKeyOf(wsDir); } catch { return null; }
  // 2026-09-16 父会话归因：DSH 子代理常带临时 cwd（不在工作区目录）——只按 cwd 匹配会漏数，
  // 导致收敛误报。归因规则：cwd 匹配，或**任一祖先**（沿 parentSessionId 上溯）的 cwd 匹配。
  const byId = new Map(items.map((s) => [s.sessionId, s]));
  const rootedHere = (s) => {
    let cur = s, hops = 0;
    while (cur && hops < 10) {
      if (cur.cwd) { try { if (wsKeyOf(String(cur.cwd)) === key) return true; } catch { return false; } }
      cur = cur.parentSessionId ? byId.get(cur.parentSessionId) : null;
      hops++;
    }
    return false;
  };
  const mine = items.filter((s) => s?.sessionId && rootedHere(s));
  if (!mine.length) return { total: 0, running: 0, idleMinutes: null, ageSeconds: Math.round((Date.now() - dshSessCache.at) / 1000) };
  const running = mine.filter((s) => s.running === true);
  const newest = mine.reduce((a, b) => (Number(b.updatedAt || 0) > Number(a.updatedAt || 0) ? b : a), mine[0]);
  const idleMs = newest?.updatedAt ? Math.max(0, Date.now() - Number(newest.updatedAt)) : null;
  return {
    total: mine.length,
    running: running.length,
    idleMinutes: idleMs == null ? null : Math.round((idleMs / 60000) * 100) / 100,
    ageSeconds: Math.round((Date.now() - dshSessCache.at) / 1000),
  };
}
const WS_SKIP_DIRS = new Set(['.git', 'node_modules', 'archive', '__pycache__', 'logs', 'out', 'runs']);
// 2026-09-23 补：line-summary*.md 是收敛会话每轮写的、quest-status-full.txt 是 status 渲染落盘的——
// 都算"活动"就会自激（收敛→写文件→工作区活跃→再收敛）。
const WS_SKIP_FILES = new Set(['progress.md', 'research-state.md', 'plan.md', 'quest-status-full.txt']);

/**
 * 工作区活跃度：最近有没有文件被改动（回答"子对话是不是在改代码"）。
 * 被动观测——agent、人、别的工具改代码都会写文件，不需要任何配合。
 * 排除 quest 自己的台账（progress.md/research-state.md/plan.md）与常见产物目录，只看"源码/脚本"类改动。
 */
function workspaceActivity(wsDir, minutes) {
  if (!wsDir) return null;
  try { if (!fs.statSync(wsDir).isDirectory()) return null; } catch { return null; }
  const win = Number(minutes ?? CFG.wsActivityMinutes ?? 15) || 15;
  const found = [];
  const walk = (dir, depth) => {
    let list;
    try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of list) {
      if (found.length > 3000) return;
      if (e.isDirectory()) {
        if (depth > 0 && !WS_SKIP_DIRS.has(e.name) && !e.name.startsWith('.')) walk(path.join(dir, e.name), depth - 1);
        continue;
      }
      if (!e.isFile() || WS_SKIP_FILES.has(e.name) || /^line-summary.*\.md$/i.test(e.name) || /^line-summary.*\.bak/i.test(e.name)) continue;
      try { found.push({ name: e.name, mtimeMs: fs.statSync(path.join(dir, e.name)).mtimeMs }); } catch {}
    }
  };
  walk(wsDir, 2);
  if (!found.length) return { dir: wsDir, windowMinutes: win, recent: 0, lastMs: 0, latest: null };
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const cutoff = Date.now() - win * 60000;
  const recent = found.filter((f) => f.mtimeMs > cutoff);
  return {
    dir: wsDir, windowMinutes: win, recent: recent.length, lastMs: found[0].mtimeMs,
    latest: { name: found[0].name, minutes: Math.round((Date.now() - found[0].mtimeMs) / 60000) },
  };
}

function lineActivity(state) {
  const plan0 = state.plan ? parsePlan(state.plan) : { nodes: [], meta: {} };
  const nodes = mergedPlanNodes(plan0, state).nodes;
  const stOf = (id) => state.nodes[id]?.status ?? 'pending';
  const active = nodes.filter((n) => !TERMINAL_STATUS.includes(stOf(n.id)));
  const lastAct = Math.max(
    tsOf(state.lastLineEventAt),
    ...Object.values(state.nodes || {}).map((n) => tsOf(n.lastEventAt)),
    0,
  );
  const idleMs = lastAct ? Math.max(0, Date.now() - lastAct) : null;
  const idleMinutes = idleMs == null ? null : Math.round((idleMs / 60000) * 100) / 100;
  const counts = {};
  for (const n of nodes) counts[stOf(n.id)] = (counts[stOf(n.id)] ?? 0) + 1;
  const quietMinutes = Number(CFG.quietMinutes ?? 10) || 10;
  // 工作区活跃度：账本安静 ≠ 没人干活（agent 可能正在改代码还没派发）。两个都静才算"真静默"。
  // 门控只看静默窗口（quietMinutes）；ws.recent 是给人/AI 看的显示窗口（wsActivityMinutes）。
  // 两个窗口用途不同——拿显示窗口当门控会比静默窗口还宽，永远不收敛（实测踩到过）。
  const ws = workspaceActivity(plan0.meta?.workspace || '');
  const wsIdleMs = ws && ws.lastMs ? Date.now() - ws.lastMs : null;
  const wsQuiet = ws ? (wsIdleMs == null || wsIdleMs >= quietMinutes * 60000) : true;
  // 会话活跃度：agent 正在这个工作区里跑会话（在思考/写代码/读文件）→ 不算收敛。
  // 探测不可用时 dsh=null → 不门控（宁可不拦，也不能因为 DSH 抽风把信号憋死）。
  const dsh = dshActivity(plan0.meta?.workspace || '');
  const dshQuiet = !dsh || dsh.running === 0;
  return {
    nodes, active, lastAct, idleMs, idleMinutes, counts, quietMinutes, ws, wsQuiet, dsh, dshQuiet,
    // 静默判定只在这里算一次，别处直接用（用原始毫秒比，别用取整的分钟——亚分钟配置会算错）
    quiet: active.length === 0 && !!idleMs && idleMs >= quietMinutes * 60000 && wsQuiet && dshQuiet,
  };
}

/**
 * 巡检一个工作区：满足静默条件就推一条可解释的收敛信号（并记 line.quiet 供下次比对）。
 * 返回 null 表示"无需处理/不适用"，{quiet:false} 表示还在活跃期。
 */
/**
 * 收敛汇报（第 1 级通知，2026-09-16，默认关）：任务线收敛时唤醒一个**轻量收尾会话**做全局 AI 审
 * （机械验收 judge 与各 worker 自述之上加一道"看全景的人"），写收尾总结后停下——绝不自动开新实验。
 * 防炸三件套：逐工作区冷却（默认 30 分钟）+ 只唤醒轻量目标（新会话或指定 sessionId，绝不碰大上下文主对话）
 * + 提示词末尾带"复述+停"闸。
 * 配置（quest-config.json）：
 *   "notify": { "kind": "...", "converge": { "enabled": true, "cooldownMin": 30, "targetSessionId": "" } }
 * targetSessionId 缺省=新开一个 cwd=工作区的收尾会话。
 */
/**
 * 收尾自动开关（2026-09-16 用户定稿的"buff 式"语义）：
 *   · 自动收尾**默认开**；按钮/QQ 命令是开关（on/off），不是一次性触发；
 *   · 每天 reopenTimes（如 ["12:00","23:00"]）各重开一次——手动关了忘记开也没关系；
 *   · 在场守卫已删（2026-09-16 定稿：开关是唯一闸门，不再猜在不在场）；
 *   · 冷却（cooldownMin）防刷屏。状态按工作区持久化到 converge-state.json。
 */
const CONVERGE_STATE_FILE = () => path.join(HOMEOverride, 'converge-state.json');
/** 键规范化：折叠所有非 [\w-] 字符（逗号/引号/空格等手滑都会造出"近似键"）。 */
// 2026-11-13 终修（"中文工作区互抢主对话注册"根因）：JS 的 \w 不含中文——原 norm 把每个
// 汉字折叠成 '-'，两个同字数中文目录（如 E-项目甲乙 与 E-课题丙丁）norm 相同 = 被判"近似键"互相覆盖
// 注册（跨工作区注册污染，中文区反复"主对话偏移"实锤）。中文纳入规范字符，各归各。
function _wsKeyNorm(k) { return String(k).replace(/[^\w一-鿿-]/g, '-'); }
/** 键的"规范度"：越干净越优先当主键（无异常字符 > 异常字符少 > 字典序，保证确定性）。 */
function _wsKeyCleanliness(k) {
  const bad = (String(k).match(/[^\w-]/g) || []).length;
  return `${String(k).length - bad}`.padStart(4, '0') + String(k);   // 干净字符多者胜，平手字典序
}
function loadConvergeState() {
  let st;
  try { st = JSON.parse(fs.readFileSync(CONVERGE_STATE_FILE(), 'utf8')); } catch { return {}; }
  if (!st || typeof st !== 'object') return {};
  // 2026-10-24 脏键防御（"code_kl 回执投旧会话两天"事故）：AI 传 ws 手滑（如路径多逗号）
  // 会造出同工作区的第二个键，注册/查询各认各的 ⇒ 主对话注册分裂、回执投错届。
  // 规则：norm 相同的键组折叠为一个主键（干净键胜出），其余键变为主键数据的同引用别名；
  // 若发现别名内容已与主键分裂（分离写入过），以主键为准覆盖并写回 + 告警。
  try {
    const groups = new Map();
    for (const k of Object.keys(st)) {
      const n = _wsKeyNorm(k);
      if (!groups.has(n)) groups.set(n, []);
      groups.get(n).push(k);
    }
    let dirty = false;
    let dirtyMain = '';
    for (const [n, keys] of groups) {
      if (keys.length < 2) continue;
      const main = keys.slice().sort((a, b) => _wsKeyCleanliness(b).localeCompare(_wsKeyCleanliness(a)))[0];
      for (const k of keys) {
        if (k === main) continue;
        // 2026-11-13 修合并方向（学术前沿区反复"主对话偏移"根因）：原实现主键无条件覆盖别名，
        // 新会话注册若落在近似键上会被旧注册顶掉=每次折叠弹回旧主对话。换届语义=后来者接管：
        // 别名上的注册更新（mainAt 更新）时，先把它的 mainSessionId 合并进主键，再别名同引用。
        const newer = st[k]?.mainAt && (!st[main]?.mainAt || String(st[k].mainAt) > String(st[main].mainAt));
        if (newer) {
          st[main] = { ...st[main], mainSessionId: st[k].mainSessionId, mainAt: st[k].mainAt };
          log(`↻ 近似键折叠: "${k}" 的注册更新（${String(st[k].mainSessionId).slice(8, 16)}…），已按换届语义合并进主键 "${main}"`);
        }
        if (JSON.stringify(st[k]) !== JSON.stringify(st[main])) { dirty = true; dirtyMain = main; }
        st[k] = st[main];            // 别名 = 主键同引用：之后无论用哪个键读写都是同一份
        log(`⚠️ converge-state 近似键折叠: "${k}" → 主键 "${main}"（ws 传参曾带手滑字符）`);
      }
    }
    if (dirty) { saveConvergeState(st); qqPush(dirtyMain, `⚠️ quest：converge-state 检测到分裂的近似键已按主键合并（主键 ${dirtyMain}）——若主对话注册有变请重新 quest_register_main`).catch(() => {}); }
  } catch (e) { log('converge-state 键折叠失败(忽略):', e?.message); }
  return st;
}
function saveConvergeState(st) {
  try { fs.writeFileSync(CONVERGE_STATE_FILE(), JSON.stringify(st, null, 2)); } catch (e) { log('converge-state 写失败:', e?.message); }
}
function convergeAutoOn(wsKey) {
  const st = loadConvergeState()[wsKey] || {};
  return st.auto !== false;   // 缺省=开（buff 默认生效；只有显式 off 才关）
}
/** 工作区路径解析（2026-09-23，"收尾会话落在 qq-bridge"事故的根修）：
 *  quest 建的每个会话都必须有**明确的 cwd**——此前自动收尾在 plan 头缺 workspace 时兜底成 ''，
 *  sessions.create({cwd: undefined}) 落到 DSH 进程默认 cwd（当时是 qq-bridge）⇒ 收尾会话写
 *  line-summary 到真正的工作区 = "工作区之外" ⇒ 沙箱要人工审批，汇报卡死等人点。
 *  解析链：plan 头 workspace → 账本里最近一次派发的 cwd → 调用方兜底；仍为空返回 ''（调用方必须处理）。 */
function resolveWsPath(wsKey, fallback = '') {
  try {
    const w = parsePlan(buildState(wsKey).plan || '').meta?.workspace;
    if (w && String(w).trim()) return String(w).trim();
  } catch {}
  try {
    const raw = readLedgerEvents(wsKey);
    for (let i = raw.length - 1; i >= 0; i--) {
      let ev = raw[i]; if (!ev) continue;
      const c = ev.cwd || ev.workspace;
      if ((ev.t === 'quick.dispatched' || ev.t === 'node.dispatched' || ev.t === 'spawn.created') && c && String(c).trim()) return String(c).trim();
    }
  } catch {}
  return String(fallback || '').trim();
}

/** 每日定时重开：过了任一 reopenTime 且今天还没重开过 → 开（2 小时内巡检到都算，防错过）。 */
function checkReopenConverge(wsKey, nc) {  const times = Array.isArray(nc?.reopenTimes) ? nc.reopenTimes : [];
  if (!times.length) return false;
  const now = new Date();
  const cur = now.getHours() * 60 + now.getMinutes();
  for (const t of times) {
    const [h, m] = String(t).split(':').map(Number);
    if (!Number.isFinite(h)) continue;
    const tm = h * 60 + (m || 0);
    const dayKey = now.toISOString().slice(0, 10) + 'T' + t;
    if (cur >= tm && cur < tm + 120) {
      const all = loadConvergeState();
      const cur2 = all[wsKey] || (all[wsKey] = {});
      if (cur2.lastReopen === dayKey) return false;
      const wasOff = cur2.auto === false;
      cur2.lastReopen = dayKey;
      cur2.auto = true;
      saveConvergeState(all);
      if (wasOff) log(`converge ${wsKey}: 定时(${t})重开自动收尾（之前被手动关过）`);
      return true;
    }
  }
  return false;
}

/** 发送收尾汇报提示到目标会话（自动/手动共用；queue 语义：目标忙则排队，绝不打断）。 */
async function sendConvergePrompt(wsKey, wsPath, info, sid, { manual = false } = {}) {
  const { NodeApiClient } = await import('./lib/dsh-client-v2.mjs');
  const api = new NodeApiClient(CFG.dshBaseUrl, 30000, { token: CFG.dshToken || undefined, tokenLog: CFG.dshTokenLog || undefined });
  const stamp = new Date().toISOString().slice(0, 10);
  await api.sessions.prompt({
    sessionId: sid, mode: 'queue',
    content: [{ type: 'text', text: [
      `【收尾汇报${manual ? '·用户手动点名' : '·定时自动'}】对当前工作区的任务线做一次全局总结。只做四件事，然后停下：`,
      '1. 调 quest_status（brief）拿任务线全景。',
      '2. 若存在 research-state.md / progress.md，读它们对照既定目标。',
      '3. 写 ' + (wsPath ? wsPath + '/' : '') + `line-summary-${stamp}.md：各节点成败与关键数字、与目标的差距、明显异常（数字互相矛盾/缺产物）、建议下一步（≤40 行）。`,
      '4. 用 ≤8 行复述总结要点（会转给主对话，由它决定是否继续推进）。**只读与写总结，不要开新实验、不要派任务——推进由主对话负责。**',
      `背景：共 ${info.nodes.length} 个节点，${Object.entries(info.counts).map(([k, v]) => v + ' ' + k).join(' / ') || '无终态'}。`,
    ].join('\n') }],
  });
  return stamp;
}

/**
 * 两阶段收尾（2026-09-16 终版，用户定稿："子对话总结，通知主对话——而不是主对话总结"）：
 *   阶段1：轻量收尾会话干总结的活（读 quest_status → 写 line-summary-日期.md）——小上下文，便宜
 *   阶段2：总结写完后，主对话只收一条**短通知**（要点 + 文件指针），不做任何工具调用——大上下文只花一次重发
 * 防炸：阶段1 超时（默认 15 分钟）不阻塞——超时也发通知（仅文件指针，无要点）。
 * waitAsync=true（手动收尾用）：HTTP 只等"派发"（建会话+发提示词，秒级），等总结+通知主对话转后台——
 * 否则 /api/summarize 会挂起最长 15 分钟，浏览器/QQ/测试全断（2026-09-16 踩过）。
 */
async function runConvergeAndNotify(wsKey, wsPath, info, { manual = false, waitAsync = false } = {}) {
  const { NodeApiClient } = await import('./lib/dsh-client-v2.mjs');
  const api = new NodeApiClient(CFG.dshBaseUrl, 30000, { token: CFG.dshToken || undefined, tokenLog: CFG.dshTokenLog || undefined });
  const stamp = new Date().toISOString().slice(0, 10);

  // ── 阶段1：开轻量收尾会话干总结 ──
  const sr = await api.sessions.create({ cwd: winCwd(wsPath) || undefined });
  if (!sr.result.ok) throw new Error('create 收尾会话失败: ' + JSON.stringify(sr.result.error ?? {}).slice(0, 100));
  const workerSid = sr.result.value.sessionId;
  // 创建即登记（不等总结完成）：失败上报的"最新会话"回退与死信复活都要能认出 quest 自建会话
  appendEvent(wsKey, { t: 'notify.converge.worker', sessionId: workerSid, manual: manual || undefined });
  log(`converge ${wsKey}: 收尾会话 ${String(workerSid).slice(8, 16)} 开始总结`);
  await sendConvergePrompt(wsKey, wsPath, info, workerSid, { manual });

  // 阶段1.5+2：等总结写完 → 通知主对话。抽成 finish() 是为了让 waitAsync 路径能把它放后台。
  const finish = async () => {
  // ── 等总结写完（轮询文件 mtime，默认 15 分钟；超时不截断，照样通知）──
  const summaryFile = path.join(hostPathFor(wsPath) || wsPath || '', `line-summary-${stamp}.md`);
  const before = fs.existsSync(summaryFile) ? fs.statSync(summaryFile).mtimeMs : 0;
  const t0 = Date.now();
  // 默认 15 分钟（2026-09-16 用户定稿："不用截断"——超时不截断流程，照样通知主对话 + QQ 发超时警告知用户）
  const timeoutMs = Number(CFG.notify?.converge?.summaryTimeoutSec) > 0 ? Number(CFG.notify?.converge?.summaryTimeoutSec) * 1000 : 900000;
  let wrote = false;
  while (Date.now() - t0 < timeoutMs) {
    await new Promise((r) => setTimeout(r, 10000));
    try { if (fs.existsSync(summaryFile) && fs.statSync(summaryFile).mtimeMs > before) { wrote = true; break; } } catch {}
  }
  if (!wrote) {
    log(`converge ${wsKey}: 总结文件在 ${Math.round(timeoutMs / 60000)} 分钟内未更新（超时，仍将通知主对话）`);
    if (notifyKind(CFG) !== 'off' && CFG.notify?.converge?.qq !== false) {
      qqPush(wsKey, `[⚠️ 收尾超时] 收尾会话 ${sessionLabel(workerSid)} 在 ${Math.round(timeoutMs / 60000)} 分钟内没有写出 line-summary-${stamp}.md（可能卡住或上下文太重）。总结仍会以文件指针形式通知主对话。`.slice(0, 400)).catch(() => {});
    }
  }

  // ── 阶段2：通知主对话（只收通知，不干活）──
  // 主对话定向链：指定 > 翻页接班 > 最新（排除收敛自建）——同 maybeNotifyConverge 的定向
  const mainSid = (() => {
    const st = loadConvergeState()[wsKey] || {};
    if (st.mainSessionId) return st.mainSessionId;
    return null;   // 没指定就由 maybeNotifyConverge 的兜底逻辑处理（此函数只在有主对话定向时用）
  })();
  if (!mainSid) {
    log(`converge ${wsKey}: 无主对话指定，总结已写入 ${summaryFile}；QQ 已通知用户`);
    return { workerSid, wrote, mainNotified: false };
  }

  // 读总结前几行作为要点
  let headline = '';
  if (wrote) {
    try {
      const lines = fs.readFileSync(summaryFile, 'utf8').split('\n')
        .filter((l) => l.trim() && !l.startsWith('#')).slice(0, 5).join('\n');
      headline = lines.slice(0, 400);
    } catch {}
  }

  await api.sessions.prompt({
    sessionId: mainSid, mode: 'queue',
    content: [{ type: 'text', text: [
      `【全线收敛·总结已完成${manual ? '·手动' : ''}】任务线全部结束（${info.nodes.length} 节点：${Object.entries(info.counts).map(([k, v]) => v + ' ' + k).join(' / ')}）。`,
      wrote ? `全局总结已由收尾会话写入 line-summary-${stamp}.md。要点：\n${headline}` : `收尾会话可能超时，总结文件在 line-summary-${stamp}.md（自己去读）。`,
      '**接下来自动推进**：① 先把本轮做了什么追加进 research-state.md 的「任务总览」区（时间倒序、一行一条：`日期时刻 · 做了什么 · 结果/数字`，旧的往下排）——用户不在场时全靠它知道你干了什么。② 读待办清单——有下一项就直接写新 plan 派发（不用等用户）；全部完成或遇到需拍板的事项才用 quest_notify 点名用户（中间过程不用通知）。',
      roleTail(wsKey, mainSid),
    ].join('\n') }],
  });
  log(`converge ${wsKey}: 已通知主对话 ${String(mainSid).slice(8, 16)}（总结${wrote ? '✓' : '超时'}）`);
  return { workerSid, wrote, mainNotified: true, mainSid };
  };

  if (waitAsync) {
    // 手动收尾：回执先走，done/error 事件后台补写（QQ 超时警告知常）。
    finish().then((result) => {
      appendEvent(wsKey, { t: 'notify.converge', manual, sessionId: result.workerSid, mainSid: result.mainSid || undefined, mainNotified: result.mainNotified, wrote: result.wrote || undefined, counts: info.counts, phase: 'done' });
      log(`notify.converge ${wsKey}${manual ? '(手动)' : ''}: worker=${String(result.workerSid).slice(8, 16)} wrote=${result.wrote}`);
    }).catch((e) => {
      appendEvent(wsKey, { t: 'notify.converge', manual, error: String(e?.message || e).slice(0, 160), phase: 'error' });
      log('notify.converge 后台阶段失败:', e?.message);
    });
    return { workerSid, wrote: null, mainNotified: null, async: true };
  }
  return finish();
}

async function maybeNotifyConverge(wsKey, st, info, { immediate = false } = {}) {
  const nc = CFG.notify?.converge;
  if (nc && nc.enabled === false) return;   // 配置级总闸（缺省开）
  checkReopenConverge(wsKey, nc);           // 每日定时重开（12:00/23:00 这类；手动关了忘记开也没关系）
  if (!convergeAutoOn(wsKey)) return;       // 唯一闸门=开关（buff 式：默认开，手动关才关——2026-09-16 用户定稿）
  // 冷却只挡定时兜底路径（sweep），不挡即时路径（plan 最后一环落定→立刻通知，不等也不冷却——
  // 2026-09-16 用户定稿：多线并行时 A 线和 B 线各自结束都该立刻通知，冷却会把 B 线的总结吞掉）
  if (!immediate) {
    const cooldownMs = Math.max(5, Number(nc?.cooldownMin) || 30) * 60000;
    const lastConv = (st.lineEvents ?? []).filter((e) => e.t === 'notify.converge' && !e.error).pop();
    if (lastConv && Date.now() - tsOf(lastConv.at) < cooldownMs) return;   // 冷却内不重复唤醒
  }
  const wsPath = resolveWsPath(wsKey);   // 2026-09-23：不再兜底 ''（会把收尾会话建进 DSH 默认 cwd）
  if (!wsPath) { log(`converge ${wsKey}: 解析不到工作区路径，跳过本轮收尾（plan 头缺 workspace 且账本无派发记录）`); return { skipped: 'no-workspace-path' }; }
  // 事件立即写入（不等两阶段走完——阶段 2 含最长 15 分钟等总结文件，等它事件永远迟到）
  appendEvent(wsKey, { t: 'notify.converge', counts: info.counts, phase: 'started' });
  runConvergeAndNotify(wsKey, wsPath, info).then((result) => {
    appendEvent(wsKey, { t: 'notify.converge', sessionId: result.workerSid, mainSid: result.mainSid || undefined, mainNotified: result.mainNotified, wrote: result.wrote || undefined, counts: info.counts, phase: 'done' });
    // QQ 收尾汇报可关（2026-09-19：阶段汇总改由主对话统一发声，quest 不再直接打扰用户）
    if (notifyKind(CFG) !== 'off' && CFG.notify?.converge?.qq !== false) {
      qqPush(wsKey, `[🏁 收尾汇报] 任务线收敛（${info.nodes.length} 节点）。${result.wrote ? '总结已写入 line-summary-*.md' : '总结文件超时'}${result.mainNotified ? '，已通知主对话' : ''}。`.slice(0, 300)).catch(() => {});
    }
    log(`notify.converge ${wsKey}: worker=${String(result.workerSid).slice(8, 16)} main=${result.mainNotified ? String(result.mainSid).slice(8, 16) : '未通知'} wrote=${result.wrote}`);
  }).catch((e) => {
    appendEvent(wsKey, { t: 'notify.converge', error: String(e?.message || e).slice(0, 160), phase: 'error' });
    log('notify.converge 失败:', e?.message);
  });
}

function evaluateQuiet(wsKey) {
  try {
    const st = buildState(wsKey);
    if (!st.plan) return null;
    if (!parsePlan(st.plan).nodes.length && !Object.keys(st.nodes || {}).length) return null;
    const info = lineActivity(st);
    // 2026-09-23 根修（收敛通知 28 连发事故）：防重发守卫原来比 lastAct（含一切账本行级事件）vs lastQuiet——
    // 但收敛机制自己每轮写的 notify.converge 事件永远比上一轮 line.quiet 新 ⇒ "有新动作"永真 ⇒ 每轮巡检
    // 都再触发收敛（实测 1-3 分钟一轮、135 轮）。守卫必须只看**节点活动**：quest 的记账/通知类行级事件
    // （notify.*、line.*、probe.*）不代表任务有进展。
    const lastQuiet = tsOf((st.lineEvents ?? []).filter((e) => e.t === 'line.quiet').pop()?.at);
    const lastNodeAct = Math.max(0, ...Object.values(st.nodes || {}).map((n) => tsOf(n.lastEventAt)));
    if (lastNodeAct === 0 || lastNodeAct <= lastQuiet) {
      return { quiet: false, active: info.active.length, idleMinutes: info.idleMinutes };
    }
    // 注意：任务在跑、或还在静默窗口内、或工作区刚被改过 → 都不算收敛
    if (!info.quiet) {
      return { quiet: false, active: info.active.length, idleMinutes: info.idleMinutes, waiting: true, wsRecent: info.ws?.recent ?? null };
    }
    const need = info.nodes.filter((n) => ['failed', 'timeout', 'frozen'].includes(st.nodes[n.id]?.status))
      .slice(0, 4).map((n) => `${n.id.slice(0, 26)}（${st.nodes[n.id]?.verdict || st.nodes[n.id]?.status}）`);
    appendEvent(wsKey, { t: 'line.quiet', counts: info.counts, idleMinutes: info.idleMinutes, nodes: info.nodes.length });
    maybeNotifyConverge(wsKey, st, info).catch((e) => log('收敛汇报失败:', e?.message));   // 第1级：唤醒收尾会话（默认关）
    if (notifyKind(CFG) !== 'off') {
      const summary = Object.entries(info.counts).map(([k, v]) => `${v} ${k}`).join(' / ');
      const idleTxt = info.idleMinutes >= 1 ? Math.round(info.idleMinutes) + " 分钟前" : '不到 1 分钟前';
      const wsLine = info.ws ? (info.ws.recent ? `工作区：最近 ${info.ws.windowMinutes} 分钟有 ${info.ws.recent} 个文件被改（最新 ${info.ws.latest?.name}）` : `工作区：最近 ${info.ws.windowMinutes} 分钟无改动`) : '';
      const dshLine = info.dsh ? `子对话：无会话在跑（本工作区 ${info.dsh.total} 个）` : '';
      qqPush(wsKey, `[🏁 静默] 没有在跑的节点 · 最近动作 ${idleTxt} · 共 ${info.nodes.length} 个：${summary}${wsLine ? '\n' + wsLine : ''}${dshLine ? '\n' + dshLine : ''}${need.length ? '\n需留意：' + need.join('、') : ''}`.slice(0, 500)).catch(() => {});
    }
    pushInbox({ node: '(line)', verdict: 'quiet', detail: `无在跑节点，最近动作 ${info.idleMinutes} 分钟前；共 ${info.nodes.length} 个节点` });
    writeProgress(wsKey);
    log(`line.quiet ${wsKey}: idle=${info.idleMinutes}min nodes=${info.nodes.length}`);
    return { quiet: true, idleMinutes: info.idleMinutes, counts: info.counts };
  } catch (e) {
    log('静默判定失败:', e?.message);
    return null;
  }
}

/** 巡检：只扫"最近有活动"的工作区（账本 6 小时内动过），避免无谓 IO。 */
function sweepQuiet() {
  // 2026-12-02 修：会话列表的刷新单飞（上一轮没回来就不发新一轮），且最多只等它 2 秒——静默判定不再被列表拖住。
  // 此前先 await 全量 session/list 再扫工作区：列表耗时（近万会话 33 秒起）直接拖慢每一轮静默判定；
  // 列表比巡检间隔还长时请求会叠起来，静默信号就出不来（2026-12-01 放宽列表超时后 quiet-signal /
  // ws-activity 两个回归测试因此失败）。快照为空时按"不知道"处理、不门控——与列表失败同一口径。
  (async () => {
    // 先给列表刷新最多 2 秒：假 DSH / 列表很快时，本轮判定用的就是新快照；真 DSH 的全量列表要 33 秒，
    // 等不起就用上一轮的快照——判定最多晚一个巡检周期，但不会被列表拖住。
    await Promise.race([listSessionsCached(0).catch(() => {}), new Promise((r) => setTimeout(r, 2000))]);
    await sweepQuietDirs();
  })().catch((e) => log('sweepQuiet 异常:', e?.message));
}

/** 每日晨报（2026-09-20 用户定稿）：工作日固定时刻，quest 直接读账本拼报告→QQ，零 token、不唤醒任何会话。
 *  配置 notify.dailyReport: { times:["08:05"], workingDaysOnly:true(默认，跳过周六日), enabled:true }。
 *  与 reopenTimes 同款"2 小时窗口 + 当日去重"防错过/防重发。
 *  2026-09-21 修复（用户实测"又给我发了一遍晨报"）：去重状态原来存内存变量，quest 重启即清空 →
 *  同一天第二次触发（本地 08:05 发过，09:08 重启 quest，09:09 巡检又发）。改为**持久化到文件**，
 *  并把日期键从 UTC 改成**本地日期**（原来 now.toISOString() 在 UTC±8 跨日边界会算错天）。 */
function dailyReportStateFile() { return path.join(HOMEOverride, 'daily-report-state.json'); }
function loadDailyReportState() {
  try { return JSON.parse(fs.readFileSync(dailyReportStateFile(), 'utf8')) || {}; } catch { return {}; }
}
function saveDailyReportState(s) {
  try { fs.writeFileSync(dailyReportStateFile(), JSON.stringify(s)); } catch {}
}

// ── 版本更新通知（2026-09-30 用户需求:"更新这么频繁,更新时通知一下"）───────────
// 与 pocket 面板提示同效,但 quest 是常驻服务:检查 GitHub 最新 release,
// 发现新版 ①QQ 推一次(每版本只推一次,状态文件去重) ②inbox+status 暴露给 AI。
// 测试沙箱(notify off)与 updateCheck:false 时完全静默,不发网络请求之外的副作用。
// 版本号取自 package.json（2026-12-04：此前硬编码 '0.8.5'——/api/ping 与 /api/status 自报的版本一直不对，
// 更新检查也会把已经装上的新版当成"有更新"再提醒一次）。mcp-server.mjs 同样处理。
function pkgVersion() {
  try { return JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'package.json'), 'utf-8')).version || '0'; }
  catch { return '0'; }
}
const QUEST_VERSION = pkgVersion();
const QUEST_REPO = 'yunlong-wang11111/dsh-quest';
let updateInfo = null; // {current, latest, notified} 挂到 /api/status
function updateCheckStateFile() { return path.join(HOMEOverride, 'update-check-state.json'); }
/** latest 是不是比 current 新：逐段比数字。本地领先于 GitHub 最新 Release 时（比如刚发版、Release 还没建）不算有更新。 */
function newerVersion(latest, current) {
  const a = String(latest).split('.').map(Number), b = String(current).split('.').map(Number);
  for (let i = 0; i < 3; i++) { if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0); }
  return false;
}
async function checkQuestUpdate() {
  if (CFG.updateCheck === false || notifyKind(CFG) === 'off') return;
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 10000);
    const r = await fetch(`https://api.github.com/repos/${QUEST_REPO}/releases/latest`, {
      headers: { 'user-agent': 'dsh-quest', accept: 'application/vnd.github+json' },
      signal: ctl.signal,
    });
    clearTimeout(t);
    if (!r.ok) return;
    const tag = ((await r.json()) || {}).tag_name || '';
    const latest = String(tag).replace(/^v/i, '');
    if (!/^\d+\.\d+\.\d+/.test(latest) || !newerVersion(latest, QUEST_VERSION)) { updateInfo = null; return; }
    let st = {}; try { st = JSON.parse(fs.readFileSync(updateCheckStateFile(), 'utf8')) || {}; } catch {}
    updateInfo = { current: QUEST_VERSION, latest, notified: st.notified === latest };
    if (st.notified === latest) return; // 该版本已推过
    st.notified = latest; st.at = new Date().toISOString();
    try { fs.writeFileSync(updateCheckStateFile(), JSON.stringify(st)); } catch {}
    updateInfo.notified = true;
    pushInbox({ node: 'quest-update', verdict: 'update', summary: `quest 新版本 v${latest}(当前 v${QUEST_VERSION})` });
    sendText(CFG, `📦 汇报:quest 有新版本 v${latest}(当前 v${QUEST_VERSION})。\nGitHub Releases 可查变更;升级由基础设施侧(工位机)执行即可,其他机器装了本插件的按仓库 README 更新。`, { fs, timeoutMs: 8000 }).catch((e) => log('更新通知推送失败:', e?.message));
    log(`发现新版本 v${latest}(当前 v${QUEST_VERSION}),已通知`);
  } catch (e) { /* 网络失败静默——更新检查是锦上添花,绝不影响主流程 */ }
}
/** 复核结果回流（2026-10-09 用户需求："GLM 回信能自动唤醒 DSH 吗"）：
 *  巡检扫各工作区 review-queue 下各包的 verdict.json，新 verdict（2 小时内落盘且未通知过）
 *  → 摘要投给该工作区主对话（复用晨报同款唤醒管道）；FAIL 额外推 owner QQ。
 *  去重靠账本 review.notified 事件（按 包名+verdict mtime）。 */
async function sweepReviewVerdicts() {
  let wl;
  try { wl = await questWorkspacesList(); } catch { return; }
  for (const w of (wl?.workspaces || []).filter((x) => !x.junk)) {
    try {
      if (!w.workspace) continue;
      const wsRq = path.join(String(w.workspace), 'review-queue');
      if (!fs.existsSync(wsRq)) continue;
      const noted = new Set();
      try {
        const raw = readLedgerEvents(w.wsKey);
        for (let i = raw.length - 1; i >= 0; i--) {
          let ev = raw[i]; if (!ev) continue;
          if (ev.t === 'review.notified') { noted.add(ev.pkg + '@' + ev.mtime); }
          if (noted.size > 50) break;
        }
      } catch {}
      for (const ent of fs.readdirSync(wsRq, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const vp = path.join(wsRq, ent.name, 'verdict.json');
        if (!fs.existsSync(vp)) continue;
        const st = fs.statSync(vp);
        const mkey = ent.name + '@' + Math.floor(st.mtimeMs / 1000);
        if (noted.has(mkey)) continue;
        if (Date.now() - st.mtimeMs > 2 * 3600 * 1000) {   // 只回流新鲜 verdict;老的(如首批)静默补记
          appendEvent(w.wsKey, { t: 'review.notified', pkg: ent.name, mtime: Math.floor(st.mtimeMs / 1000), skip: 'stale' });
          continue;
        }
        let v = {}; try { v = JSON.parse(fs.readFileSync(vp, 'utf8')); } catch { continue; }
        const isFail = String(v.verdict || '').toUpperCase() === 'FAIL';
        const digest = [
          `📋【复核结果回流】${ent.name}`,
          `verdict: ${v.verdict || '?'} · method: ${v.method || '?'}${isFail ? '  ⚠️ FAIL——按约定需修正后重审' : ''}`,
          String(v.method_detail || '').split('\n')[0].slice(0, 120),
          `详情: review-queue/${ent.name}/verdict.json`,
        ].join('\n');
        const mainSid = loadConvergeState()[w.wsKey]?.mainSessionId || '';
        if (mainSid) {
          try {
            const { NodeApiClient } = await import('./lib/dsh-client-v2.mjs');
            const api = new NodeApiClient(CFG.dshBaseUrl, 30000, { token: CFG.dshToken || undefined, tokenLog: CFG.dshTokenLog || undefined });
            await api.sessions.prompt({ sessionId: mainSid, mode: 'queue', content: [{ type: 'text', text: digest + roleTail(w.wsKey, mainSid) }] });
          } catch (e) { log('review 回流投递失败:', e?.message); }
        }
        if (isFail) qqPush(w.wsKey, digest.slice(0, 500)).catch(() => {});
        appendEvent(w.wsKey, { t: 'review.notified', pkg: ent.name, mtime: Math.floor(st.mtimeMs / 1000), verdict: v.verdict || '?', to: mainSid || undefined });
        log(`review.notified ${w.wsKey}: ${ent.name} (${v.verdict})`);
      }
    } catch {}
  }
}

function maybeDailyReport() {
  const cfgD = CFG.notify?.dailyReport;
  if (!cfgD || cfgD.enabled === false) return;
  const times = Array.isArray(cfgD.times) && cfgD.times.length ? cfgD.times : ['08:05'];
  const now = new Date();
  const day = now.getDay();
  if ((cfgD.workingDaysOnly !== false) && (day === 0 || day === 6)) return;   // 周六日不发
  const cur = now.getHours() * 60 + now.getMinutes();
  const localDay = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  for (const t of times) {
    const [h, m] = String(t).split(':').map(Number);
    if (!Number.isFinite(h)) continue;
    const tm = h * 60 + (m || 0);
    if (cur < tm || cur >= tm + 120) continue;
    const key = localDay + 'T' + t;
    if (loadDailyReportState().last === key) return;
    saveDailyReportState({ last: key, at: now.toISOString() });
    buildAndPushDailyReport(t).catch((e) => log('晨报推送失败:', e?.message));
    return;
  }
}

async function buildAndPushDailyReport(stamp) {
  const parts = [`☀️ 晨报 ${stamp}（工作日自动·零 token）`];
  try {
    const wl = await questWorkspacesList();
    const list = (wl?.workspaces || []).filter((w) => !w.junk);
    for (const w of list) {
      try {
        const st = buildState(w.wsKey);
        const nodes = Object.values(st.nodes || {});
        const running = nodes.filter((n) => n.status === 'running').length;
        const total = nodes.length;
        const yh = new Date(Date.now() - 12 * 3600e3).toISOString();
        const raw = readLedgerEvents(w.wsKey);
        let ok12 = 0, bad12 = 0; const badNames = [];
        for (let i = raw.length - 1; i >= 0; i--) {
          let ev = raw[i]; if (!ev) continue;
          if (ev.at && ev.at < yh) break;
          if (ev.t === 'node.completed') ok12++;
          else if (ev.t === 'node.failed') { bad12++; if (!badNames.length && ev.node) { const j = (st.nodes[ev.node]?.events || []).length; } badNames.push(ev.node); }
        }
        const lineAct = lineActivity(st);
        const statusTxt = running > 0 ? `▶ ${running} 节点在跑` : lineAct?.quiet ? '🌙 静默' : '· 空闲';
        const conv = loadConvergeState()[w.wsKey];
        parts.push(`${running > 0 ? '🔥' : '🌙'} ${w.title || w.wsKey.slice(-22)}：${statusTxt}（${total} 节点）｜12h 完成 ${ok12} / 失败 ${bad12}${bad12 ? '（' + [...new Set(badNames)].slice(0, 3).map((x) => x.slice(0, 24)).join('、') + (badNames.length > 3 ? '…' : '') + '）' : ''}｜收尾${conv?.auto === false ? '关❌' : '开✅'}`);
      } catch (e) { parts.push(`❓ ${w.wsKey.slice(-22)}：读取失败 ${String(e?.message || e).slice(0, 40)}`); }
    }
  } catch (e) { parts.push('（工作区列表读取失败：' + String(e?.message || e).slice(0, 60) + '）'); }
  const text = parts.join('\n').slice(0, 1500);
  if (notifyKind(CFG) !== 'off') await qqPushDirect(text);
  log(`daily-report ${stamp} 已发送（${parts.length - 1} 个工作区）`);
}

/** 工作区列表（晨报用；与 /api/workspaces 同源但不需要 req）。 */
async function questWorkspacesList() {
  const base = path.join(HOMEOverride);
  let dirs = [];
  try { dirs = fs.readdirSync(base, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch { return { workspaces: [] }; }
  const list = [];
  for (const d of dirs) {
    try {
      const f = path.join(base, d, 'plan.md');
      if (!fs.existsSync(f)) continue;
      const head = fs.readFileSync(f, 'utf8').split('\n').slice(0, 3).join('\n');
      const wm = head.match(/^#\s*任务线[：:](.+)$/m);
      const wsm = head.match(/^workspace:\s*(.+)$/m);
      if (!wsm) continue;
      const junk = /^_orphaned/.test(d) || /^-mnt-/.test(d) || d === 'logs';
      list.push({ wsKey: d, title: wm ? wm[1].trim().slice(0, 30) : '', workspace: wsm[1].trim(), junk });
    } catch {}
  }
  list.sort((a, b) => Number(a.junk) - Number(b.junk) || b.wsKey.localeCompare(a.wsKey));
  return { workspaces: list };
}

function sweepQuietDirs() {
  let dirs = [];
  try {
    dirs = fs.readdirSync(HOMEOverride, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch { return; }
  const cutoff = Date.now() - 6 * 3600 * 1000;
  for (const d of dirs) {
    try {
      const f = path.join(HOMEOverride, d, 'ledger.jsonl');
      // 死信复活放在静默判定的 mtime 门槛之前：死信按定义就是"账本已 6h+ 没动静"的工作区
      // （最后一条事件往往就是那条没人读的 escalate），不能被下面的 cutoff 跳过。
      reviveStaleEscalations(d).catch((e) => log('escalate-revive 异常:', e?.message));
      // 定时重开也挪到巡检（2026-09-18 修复：此前挂在 maybeNotifyConverge 里——自动收尾关着
      // 且线安静时收敛检查不会跑，12:00 的重开永远轮不到检查。用户实测上午关掉、中午没开回来）。
      try {
        if (checkReopenConverge(d, CFG.notify?.converge)) log(`converge ${d}: 巡检定时重开自动收尾`);
      } catch {}
      if (fs.statSync(f).mtimeMs < cutoff) continue;
      evaluateQuiet(d);
    } catch { /* 单个工作区出错不影响其它 */ }
  }
}

async function orchestrate(wsKey) {
  const state = buildState(wsKey);
  if (!state.plan) return;
  const plan = parsePlan(state.plan);
  if (!plan.nodes.length) return;
  const stOf = (id) => state.nodes[id]?.status ?? 'pending';
  const evOf = (id) => state.nodes[id]?.events ?? [];

  // ②c 冻结策略：默认 any-fail（上游任意异常都冻结下游，保守，与旧版一致）。
  // 声明 freeze_on: hard-fail-only 的节点只认"真失败"（崩溃/启动失败/超时/取消/预检失败）；
  // suspect 只是"判定器没找到完成证据"，可能是坏、也可能是没写关键词——交给探针查证，
  // 脚本不替 AI 做这个判断：不冻结、放行下游，同时推一条带探针指令的提醒。
  const SOFT_VERDICTS = new Set(['suspect']);
  const freezePolicy = new Map(plan.nodes.map((x) => [x.id, x.freezeOn || 'any-fail']));
  for (const n of plan.nodes) {
    if (stOf(n.id) !== 'pending' || !n.after?.length) continue;
    const badAll = n.after.filter((d) => ['failed', 'timeout', 'frozen', 'cancelled', 'skipped'].includes(stOf(d)));
    if (!badAll.length) continue;
    // 声明归属是双向的：写在下游（"别因为疑似上游冻我"）或写在上游（"我的疑似别拖累全链"）
    // 都生效；plan 头写一次则整条线兜底。任一处声明即按宽松口径处理，避免"字面写了却不生效"。
    const lenient = n.freezeOn === 'hard-fail-only' || badAll.some((d) => freezePolicy.get(d) === 'hard-fail-only');
    const soft = lenient
      ? badAll.filter((d) => SOFT_VERDICTS.has(String(state.nodes[d]?.verdict || '')))
      : [];
    const bad = badAll.find((d) => !soft.includes(d));
    if (!bad && soft.length && !evOf(n.id).includes('node.soft-pass')) {
      const desc = soft.map((d) => `${d}(${state.nodes[d]?.verdict || '?'}/${state.nodes[d]?.via || '?'})`).join('、');
      appendEvent(wsKey, { t: 'node.soft-pass', node: n.id, upstream: soft, verdicts: soft.map((d) => state.nodes[d]?.verdict), reason: `freeze_on=hard-fail-only：上游 ${desc} 仅疑似，不冻结` });
      pushInbox({ node: n.id, verdict: '上游疑似但已放行', detail: `${desc}；如需复核用 quest_probe 看上游日志与产物，确认是坏的则 /q取消 ${n.id}` });
      if (!n.quiet) {
        qqPush(wsKey, `[⚠️ 疑似但放行] ${n.id}\n上游 ${desc} 判定为"疑似"（没找到完成证据，不等于失败）——本节点按 freeze_on: hard-fail-only 直接开跑。\n让 AI 用 quest_probe 查证上游；确认确实没跑完就 /q取消 ${n.id}`).catch(() => {});
      }
    }
    if (bad && !evOf(n.id).includes('node.frozen')) {
      appendEvent(wsKey, { t: 'node.frozen', node: n.id, reason: `上游 ${bad} ${stOf(bad)}` });
      state.nodes[n.id] = state.nodes[n.id] ?? { status: 'pending', events: [] };
      state.nodes[n.id].status = 'frozen';
      state.nodes[n.id].detail = `上游 ${bad} ${stOf(bad)}`;
    }
  }

  // P1-2：when 条件门控。上游全部到终态后：when 成立 → 派发；不成立 → skipped（终态，下游冻结）。
  // 注意逐个处理且每轮 orchestrate 只推进一个 dispatch（break），skipped 可一次标记多个。
  for (const n of plan.nodes) {
    if (stOf(n.id) !== 'pending' || !n.after?.length) continue;
    if (!n.after.every((d) => ['completed', 'failed', 'timeout', 'cancelled'].includes(stOf(d)))) continue;
    if (n.when) {
      const pass = evalWhen(n.when, state);
      if (!pass) {
        if (!evOf(n.id).includes('node.skipped')) {
          appendEvent(wsKey, { t: 'node.skipped', node: n.id, reason: `when 不成立：${n.when}` });
          state.nodes[n.id] = state.nodes[n.id] ?? { status: 'pending', events: [] };
          state.nodes[n.id].status = 'skipped';
        }
        continue;
      }
    }
    if (n.manual) {
      if (!evOf(n.id).includes('node.ready')) {
        appendEvent(wsKey, { t: 'node.ready', node: n.id });
        pushInbox({ node: n.id, verdict: 'ready（等人工派发）' });
      }
      continue;
    }
    log('auto-dispatch:', n.id, '(after', n.after.join(','), n.when ? `, when: ${n.when}` : '', ')');
    dispatchJob(wsKey, n).catch(() => {});
    break;
  }

  // 2026-09-13 修：收尾判定用 plan ∪ 账本（mergedPlanNodes）。只看 plan.nodes 会让只用
  // quest_run 快速单发的工作区永远等不到收尾信号（真实事故：某工作区 4 个 plan 节点 9/8
  // 就全终态，之后 29 个 quick 任务跑完都没有任何汇总）。用户侧的可重复信号由 sweepQuiet 推。
  const lineNodes = mergedPlanNodes(plan, state).nodes;
  const allStopped = lineNodes.every((n) => TERMINAL_STATUS.includes(stOf(n.id)));
  // 防重发：只检查**当前 plan** 之后有没有 line.concluded（不是历史有没有——一旦第一条线
  // concluded 过，后来所有新 plan 都不会再触发了。2026-09-16 用户发现的：9/14 多线并行，
  // A线concluded后B线永远不响。正确语义：每次 plan.reloaded 重置"已concluded"标记）
  const lastPlanAt = tsOf((state.lineEvents ?? []).filter((e) => e.t === 'plan.created' || e.t === 'plan.reloaded').pop()?.at) || 0;
  const concludedAfterThisPlan = (state.lineEvents ?? []).some((e) => e.t === 'line.concluded' && tsOf(e.at) > lastPlanAt);
  if (allStopped && !concludedAfterThisPlan) {
    const counts = {};
    for (const n of lineNodes) counts[stOf(n.id)] = (counts[stOf(n.id)] ?? 0) + 1;
    const bad = plan.nodes.filter((n) => ['failed', 'timeout', 'frozen'].includes(stOf(n.id)));
    const parts = bad.map((n) => `${stOf(n.id) === 'frozen' ? '⛔' : stOf(n.id) === 'timeout' ? '⏹' : '❌'} ${n.id}（${state.nodes[n.id]?.verdict ? state.nodes[n.id].verdict + '/' : ''}${stOf(n.id)}）`);
    appendEvent(wsKey, { t: 'line.concluded', counts });
    // 立即触发收敛通知（2026-09-16 用户定稿：plan 最后一环落定→不等 10 分钟静默窗→直接通知主对话）。
    // immediate=true ⇒ 不走冷却（多线并行各自结束都立刻通知），line.concluded 守卫已改为按 plan 周期防重。
    maybeNotifyConverge(wsKey, state, lineActivity(state), { immediate: true }).catch((e) => log('立即收敛通知失败:', e?.message));
    // P2：研究状态文件自动追加——主对话"下次开口时已知一切"的共享内存
    try {
      const wsDir = plan.meta.workspace || '';
      if (wsDir) {
        const stateFile = path.join(wsDir, 'research-state.md');
        const ts = new Date().toLocaleString('zh-CN');
        const lines = [``, `## ${ts} · ${plan.meta.title || wsKey}`, ``];
        for (const n of plan.nodes) {
          const st = state.nodes[n.id] ?? {};
          const m = st.metrics ? ` loss_last=${st.metrics.loss_last ?? '?'} slope10=${st.metrics.loss_slope_10ep ?? '?'} plateau=${st.metrics.loss_plateau_epochs ?? '?'}` : '';
          lines.push(`- **${n.id}**: ${stOf(n.id)}${st.verdict && stOf(n.id) !== 'completed' ? `（${st.verdict}）` : ''}${m}${st.detail ? ` — ${st.detail}` : ''}`);
          if (st.summary) lines.push(`  > ${String(st.summary).split('\n')[0].slice(0, 150)}`);
        }
        fs.appendFileSync(stateFile, lines.join('\n') + '\n', 'utf8');
        log('research-state.md 已追加:', stateFile);
      }
    } catch (e) { log('research-state 追加失败:', e?.message); }
    // 用户侧的收尾铃交给 line.quiet（可重复、含 quick 节点、带最近动作时间的依据）；
    // 这里保留 line.concluded 作为内部事件 + research-state.md 落盘（翻篇种子，一次即可）。
    pushInbox({ node: '(line)', verdict: 'concluded', summary: JSON.stringify(counts) });
  }
}

const formatDur = (s) => (s < 60 ? `${s}秒` : s < 3600 ? `${Math.floor(s / 60)}分${s % 60}秒` : `${Math.floor(s / 3600)}小时${Math.floor((s % 3600) / 60)}分`);

// ── QQ 推送（P3：直打 bridge console，零 bridge 改动）──────────────────
/** 通知前缀：[实验标题或工作区名]。多实验并行时用户能分辨是哪条任务线在说话。 */
/** QQ 消息前缀（2026-09-21 用户定稿版式）：**对话名在前、任务名在括号里**——
 *  用户关心"这是哪个对话在说话"（他交流的对象），任务线名是次要上下文。
 *  格式：[<会话标题>（<任务线标题>）] ；过长各自截断并加省略号；会话未知时退回只用任务名。 */
function qqTag(wsKey, fromSid) {
  try {
    const st = buildState(wsKey);
    const p = st.plan ? parsePlan(st.plan) : null;
    const rawTask = String(p?.meta?.title || path.basename(String(p?.meta?.workspace || wsKey))).split('\n')[0].trim();
    const task = rawTask.slice(0, 16).replace(/[（(【\[、，,：:；;\-—\s]+$/, '') + (rawTask.length > 16 ? '…' : '');
    const sid = String(fromSid || loadConvergeState()[wsKey]?.mainSessionId || '');
    const conv = sid ? sessionLabel(sid).replace(/^「|」$/g, '').slice(0, 14) : '';
    return conv ? `[${conv}（${task}）] ` : `[${task}] `;
  } catch { return `[${wsKey}] `; }
}

// QQ 推送（2026-09-11 加重试）：bridge 重启窗口内的推送会失败，之前静默丢弃。
// 现在：3 次指数退避重试 + 失败落盘队列（bridge 恢复后由 flushQQQueue 补发）。
const QQ_QUEUE_FILE = path.join(HOMEOverride, 'qq-pending.json');
async function qqPushDirect(message) {
  // provider 无关：bridge / webhook / off（见 notify.mjs）；超长会按 notify.maxChars 截断
  const r = await sendText(CFG, message, { fs, timeoutMs: 8000 });
  if (!r.ok && r.error !== 'off') log('通知发送失败:', r.error, r.status ?? '');
  return r;
}
function queueQQ(message) {
  try {
    const arr = fs.existsSync(QQ_QUEUE_FILE) ? JSON.parse(fs.readFileSync(QQ_QUEUE_FILE, 'utf8')) : [];
    arr.push({ ts: Date.now(), message });
    fs.writeFileSync(QQ_QUEUE_FILE, JSON.stringify(arr.slice(-60), null, 1));
  } catch {}
}
async function qqPush(wsKey, message, fromSid) {
  if (notifyKind(CFG) === 'off') return;
  const full = `${qqTag(wsKey, fromSid)}${message}`;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const r = await qqPushDirect(full);
    if (r.ok) return;
    // 4xx = 通知端明确拒绝（超长/未授权/策略拦截）：重试无益，记一笔就放弃
    if (!isRetryable(r)) {
      try { appendEvent(lastActiveWs, { t: 'qq.push-rejected', msg: String(r.error || '').slice(0, 80) }); } catch {}
      log('通知被拒且不重试:', r.error);
      return;
    }
    if (attempt < 3) await new Promise((res) => setTimeout(res, attempt * 2000));
  }
  queueQQ(full); // 三次网络类失败：落盘，等通知端恢复后补发
  log('qqPush 失败已入队（bridge 恢复后补发）');
  try { appendEvent(lastActiveWs, { t: 'qq.push-failed', msg: full.slice(0, 150) }); } catch {}
}
// 补发队列：每 2 分钟试一次，成功即清空
setInterval(async () => {
  let arr;
  try { arr = JSON.parse(fs.readFileSync(QQ_QUEUE_FILE, 'utf8')); } catch { return; }
  if (!Array.isArray(arr) || !arr.length) return;
  const remain = [];
  let dropped = 0;
  for (const item of arr) {
    const r = await qqPushDirect(item.message);
    if (r.ok) continue;
    if (!isRetryable(r)) { dropped++; continue; } // 4xx：丢弃，别无限重试
    remain.push(item);
  }
  try { fs.writeFileSync(QQ_QUEUE_FILE, JSON.stringify(remain, null, 1)); } catch {}
  if (remain.length < arr.length) log(`QQ 补发成功 ${arr.length - remain.length} 条，剩余 ${remain.length}`);
}, 2 * 60 * 1000);

// 静默巡检（quietMinutes/sweepSeconds 可配；测试用小值）
// 启动时立刻刷一次会话缓存（2026-09-21）：QQ 通知要把会话显示成"标题"（sessionLabel），
// 靠巡检的 60s 周期太晚——首条通知会退回十六进制短 ID（用户实测："和乱码没啥区别"）。
listSessionsCached(0).catch(() => {});   // 2026-12-02：走单飞入口，和巡检共用同一个在途请求
setInterval(() => { try { sweepQuiet(); } catch (e) { log('sweepQuiet 异常:', e?.message); } try { maybeDailyReport(); } catch (e) { log('daily-report 检查异常:', e?.message); } try { sweepSpawns().catch((e) => log('sweepSpawns 异常:', e?.message)); } catch (e) { log('sweepSpawns 异常:', e?.message); } try { sweepReviewVerdicts().catch((e) => log('sweepReviewVerdicts 异常:', e?.message)); } catch (e) { log('sweepReviewVerdicts 异常:', e?.message); } }, Math.max(5, Number(CFG.sweepSeconds ?? 60)) * 1000);

// 版本更新检查:启动 3 分钟后首查,之后每 24h 一次(错峰避开启动风暴)
setTimeout(() => { checkQuestUpdate().catch(() => {}); }, 3 * 60 * 1000);
setInterval(() => { checkQuestUpdate().catch(() => {}); }, 24 * 3600 * 1000);

/** 产物图直推：把节点刚产出的 png/jpg 发 owner QQ（bridge /api/send/private-image，base64 image 段）。 */
async function qqPushImage(wsKey, imagePath, caption) {
  // F4（2026-09-24）：图片与文字同款 3 次退避重试——此前图片一次性(2026-09-22 kl 发频谱图 502 丢图)。
  // 不落盘排队(图片文件可能被后续运行覆盖,补发旧路径会推错图),三次失败只留日志。
  const full = `${qqTag(wsKey)}${caption}`;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const r = await sendImage(CFG, imagePath, full, { fs, timeoutMs: 20000 });
    if (r.ok) return true;
    if (r.error === 'off') return false;
    if (attempt < 3) { await new Promise((res) => setTimeout(res, attempt * 3000)); continue; }
    log(`图片直推失败(3 次重试后放弃): ${r.error}`);
  }
  return false;
}

// ── worker 子会话（P2：复用 dsh-client-v2）──────────────────────────────
let workerClient = null;
let workerMuxTask = null;
const workerCollectors = new Map(); // sessionId -> {collector, resolve}
const activeWorkers = new Set();

async function getClient() {
  if (workerClient) return workerClient;
  const { NodeApiClient } = await import('./lib/dsh-client-v2.mjs');
  workerClient = new NodeApiClient(CFG.dshBaseUrl, 30000, {
    token: CFG.dshToken || undefined,
    tokenLog: CFG.dshTokenLog || undefined,
  });
  // 事件流常驻：按会话路由到各 worker 的 collector
  const { createTurnCollector } = await import('./lib/dsh-client-v2.mjs');
  workerMuxTask = (async () => {
    for (;;) {
      try {
        for await (const env of workerClient.events.mux({})) {
          const f = env.payload;
          if (f?.type !== 'session/event') continue;
          const w = workerCollectors.get(f.sessionId);
          if (!w) continue;
          const ended = w.collector.push(f.event);
          if (ended) { workerCollectors.delete(f.sessionId); w.resolve(ended); }
        }
      } catch { await new Promise((r) => setTimeout(r, 3000)); }
    }
  })();
  return workerClient;
}

/** 一次性 worker：建会话 → 开工交接 →（判定后）总结 → 归档。返回总结文本。 */
async function runWorker(wsKey, node, j, runSec) {
  // 可插拔后端（v0.5）：非 dsh 时由 backends.mjs 处理（openai / cli / off）
  const _wAlt = await workerViaBackend(wsKey, node, j, runSec, { cfg: CFG, completeText, readTail, formatDur, log });
  if (_wAlt !== null) return _wAlt;
  const api = await getClient();
  const { createTurnCollector } = await import('./lib/dsh-client-v2.mjs');
  if (activeWorkers.size >= 2) return '（worker 并发上限，跳过总结）';
  let sessionId = null;
  try {
    const created = await api.sessions.create({ cwd: winCwd(node.cwd || os.homedir()), agentPreset: CFG.workerPreset || 'quest-worker' });
    if (!created.result.ok) throw new Error(JSON.stringify(created.result.error).slice(0, 120));
    sessionId = created.result.value.sessionId;
    activeWorkers.add(sessionId);
    try { appendEvent(wsKey, { t: 'worker.session', node: node.id, sessionId }); } catch {}  // 2026-10-17 出生登记（越权派单告警用）

    // 开工交接（第 1 prompt：让 worker 知道在监控什么；纯文本确认即可）
    const collector = createTurnCollector();
    let turnDone;
    const turnP = new Promise((r) => { turnDone = r; });
    workerCollectors.set(sessionId, { collector, resolve: turnDone });

    const handoff = (node.handoff || '（无交接上下文）').trim();
    await api.sessions.prompt({
      sessionId, mode: 'queue',
      content: [{ type: 'text', text: `【任务交接】${node.id}\n命令：${node.command}\n\n${handoff}\n\n请回复"已了解，待命"三个字以外的任何内容都不需要。` }],
    });
    await Promise.race([turnP, new Promise((r) => setTimeout(r, 60000))]); // 交接 ack 等 1 分钟

    // 判定结果 → 总结（第 2 prompt）
    const logTail = (() => {
      if (!j.logFile) return '';
      // 二进制产物（.pt/.npz 等）不当文本读
      if (/\.(pt|npz|pth|ckpt|png|jpg|h5|npy|bin)$/i.test(j.logFile)) return `（产物文件：${j.logFile}）`;
      return readTail(j.logFile, 4096);
    })();
    const verdictLine = j.verdict === 'ok' ? '✅ 判定：正常完成'
      : j.verdict === 'timeout' ? '⏹ 判定：超时被杀'
      : j.verdict === 'startup-failed' ? '❌ 判定：启动即失败（多半是环境/参数/语法问题）'
      : j.verdict === 'crashed' ? '❌ 判定：运行中崩溃'
      : '⚠️ 判定：疑似未正常结束';
    const collector2 = createTurnCollector();
    let done2;
    const turnP2 = new Promise((r) => { done2 = r; });
    workerCollectors.set(sessionId, { collector: collector2, resolve: done2 });
    await api.sessions.prompt({
      sessionId, mode: 'queue',
      content: [{ type: 'text', text: `${verdictLine}（${j.via}）。运行 ${formatDur(runSec)}。\n\n命令：${node.command}\n\n输出日志尾部：\n${logTail}\n\n请用不超过 10 行总结：做了什么、结果如何、若有异常指出最可能的原因和建议的下一步。不要客套。` }],
    });
    const ended2 = await Promise.race([turnP2, new Promise((_, rej) => setTimeout(() => rej(new Error('worker 总结超时（5min）')), 300000))]);
    const summary = (ended2?.text || '').trim().slice(0, 1500);
    appendEvent(wsKey, { t: 'worker.reported', node: node.id, summary });
    return summary;
  } finally {
    if (sessionId) {
      activeWorkers.delete(sessionId);
      workerCollectors.delete(sessionId);
      try { await api.workspace.archiveSession({ sessionId }); } catch {}
    }
  }
}

// ── HTTP API ────────────────────────────────────────────────────────────
// ── quest_run 门禁（v0.3）：白名单直通 / 白天 QQ 确认 / 夜间自批 ──────────
// 设计边界：门挡的是误操作和不可审计执行，不是恶意（恶意由 DSH 沙箱权限层管）。
// 白名单 = 常规解释器跑工作区内脚本；其余白天挂起等 QQ 确认（超时作废），
// 夜间窗口内 AI 可自批但必须给 reason、每条推送留痕、每晚额度上限。
// runGate.enabled=false 可整体关闭（回到 v0.2 行为）。

const RUN_GATE_FILE = path.join(HOMEOverride, 'run-gate.json');

// 主对话接管请求（2026-09-21）：AI 请求换主对话时的待确认队列（用户 QQ /q确认 <id> 放行）。
const ROLE_GATE_FILE = path.join(HOMEOverride, 'role-gate.json');
let roleGate = { pending: [] };
try { roleGate = JSON.parse(fs.readFileSync(ROLE_GATE_FILE, 'utf8')) || { pending: [] }; } catch {}
function saveRoleGate() { try { fs.writeFileSync(ROLE_GATE_FILE, JSON.stringify(roleGate)); } catch {} }
const runGateCfg = Object.assign(
  { enabled: true, nightStartHour: 23, nightEndHour: 8, nightQuota: 3, dayTimeoutMinutes: 30 },
  CFG.runGate || {}
);
let runGate = { pending: [], day: { date: '', nightUsed: 0 } };
try { runGate = Object.assign(runGate, JSON.parse(fs.readFileSync(RUN_GATE_FILE, 'utf8'))); } catch {}
function saveRunGate() {
  if (runGate.pending.length > 50) runGate.pending = runGate.pending.slice(-50);
  try { fs.writeFileSync(RUN_GATE_FILE, JSON.stringify(runGate, null, 2)); } catch {}
}
function isNightNow() {
  const h = new Date().getHours();
  const { nightStartHour: s, nightEndHour: e } = runGateCfg;
  return s > e ? (h >= s || h < e) : (h >= s && h < e); // 跨零点（23-8）与同日窗口都支持
}
function nightQuotaLeft() {
  const today = new Date().toISOString().slice(0, 10);
  if (runGate.day.date !== today) { runGate.day = { date: today, nightUsed: 0 }; saveRunGate(); }
  return Math.max(0, Number(runGateCfg.nightQuota) - runGate.day.nightUsed);
}

const INTERPRETER_RE = /^(python|python3|pypy|py|node|deno|bun|rscript|matlab|julia)(\.exe|\.cmd|\.bat)?$/i;

/** 命令分级：ok=白名单直通；confirm=需人工确认或夜间自批。 */
function classifyRunCommand(command, cwd) {
  const cmd = String(command || '').trim();
  if (/\b(del|erase|rd|rmdir|rm|format|diskpart|reg|regedit|shutdown|taskkill|net\s+user|sc|mklink|icacls|takeown|cipher|vssadmin)\b/i.test(cmd))
    return { level: 'confirm', why: '含删除/系统类命令词' };
  if (/\b(curl|wget|invoke-webrequest|invoke-restmethod|iwr|certutil\s+-urlcache)\b/i.test(cmd))
    return { level: 'confirm', why: '含网络下载类命令' };
  const first = cmd.split(/\s+/)[0].replace(/^"|"$/g, '');
  const base = first.split(/[\\\/]/).pop();
  if (INTERPRETER_RE.test(base)) {
    if (/(^|\s)-c(\s|$)/.test(cmd)) return { level: 'confirm', why: '解释器 -c 内联代码不可静态审查' };
    // 引用了工作区外的绝对路径（解释器本体除外）→ 提级确认
    const norm = (p) => String(p).replace(/\\/g, '/').toLowerCase().replace(/\/+$/, '');
    const wsNorm = norm(cwd);
    // 2026-10-09 修（COMSOL/ABAQUS 探针连环确认）：runGate.trustedOutsideDirs 配置的
    // 工作区外目录视为可信（本机 scratch 区:D:\comsol_work / D:\temp\abaqus_batch——
    // 手册规定的产物根，脚本在那儿是常态而非越权）。
    const trustedOut = (CFG.runGate?.trustedOutsideDirs || []).map(norm);
    const outside = (cmd.match(/[a-z]:[\\\/][^\s"]+/ig) || []).filter((p) => !INTERPRETER_RE.test(p.split(/[\\\/]/).pop()) && !norm(p).startsWith(wsNorm) && !trustedOut.some((t) => norm(p).startsWith(t)));
    if (outside.length) return { level: 'confirm', why: `引用工作区外路径：${outside[0]}` };
    return { level: 'ok' };
  }
  return { level: 'confirm', why: '非白名单解释器命令' };
}

/** 快速单发统一入口：写 plan 头 + 账本 + 派发（白名单/自批/人工放行共用）。 */
async function launchQuickRun(wsKey, node, extra = {}) {
  try {
    const dir2 = dirOf(wsKey);
    if (!fs.existsSync(path.join(dir2, 'plan.md'))) {
      fs.writeFileSync(path.join(dir2, 'plan.md'), `# 任务线：快速单发-${String(extra.title || path.basename(String(node.cwd))).slice(0, 30)}\nworkspace: ${node.cwd}\n`, 'utf8');
    }
  } catch {}
  appendEvent(wsKey, { t: 'plan.created', nodes: [node.id] });
  acquireScriptLock(wsKey, node.id, node.command);   // 三件套之三：真正起跑才占锁（/api/run 已预检冲突）
  // 记下真正执行的命令：quick 节点不在 plan.md 里，账本若只留 id，事后无法审计或复现
  // （2026-09-14「假崩溃」事故里，第一件想确认的就是"我们到底把什么命令发出去了"）
  appendEvent(wsKey, {
    t: 'quick.dispatched', node: node.id,
    command: String(node.command || '').slice(0, 4000), cwd: node.cwd, shell: node.shell || 'windows',
    success: String(node.success || ''), expectMinutes: node.expectMinutes ?? null,
    dispatchedBy: extra.dispatchedBy || undefined,   // 派发者会话（失败上报点名回它，不猜"最新"）
  });
  return dispatchJob(wsKey, node);
}

function submitRunForConfirm(wsKey, node, b, cls) {
  const rec = {
    id: `rg-${Date.now().toString(36)}`, wsKey, command: node.command, cwd: node.cwd,
    title: b.title || '', reason: String(b.reason || '').slice(0, 300), why: cls.why,
    createdAt: Date.now(), status: 'pending', node,
  };
  runGate.pending.push(rec); saveRunGate();
  appendEvent(wsKey, { t: 'gate.pending', node: node.id, gateId: rec.id, why: cls.why });
  pushInbox({ node: node.id, verdict: 'gate-pending', gateId: rec.id });
  qqPush(wsKey, `[⏳ 等确认] ${node.id}\n命令：${node.command.slice(0, 200)}\nAI 理由：${rec.reason || '（未给）'}\n分级理由：${cls.why}\n回复 /q确认 ${rec.id} 执行；/q拒绝 ${rec.id} 作废；${runGateCfg.dayTimeoutMinutes} 分钟不回自动作废`.slice(0, 600)).catch(() => {});
  return rec;
}

/** 夜间自批：必须给 reason 且当晚额度未烧完。返回 {approved} 或 {blocked} 或 null（白天）。 */
function tryNightSelfApprove(wsKey, node, b) {
  if (!isNightNow()) return null;
  const reason = String(b.reason || '').trim();
  if (!reason) return { blocked: '夜间自批必须给 reason（quest_run 时带上为什么要跑这条命令），已改为挂起等人工确认' };
  if (nightQuotaLeft() <= 0) return { blocked: `今晚夜间自批额度已用完（${runGateCfg.nightQuota} 条），已挂起等人工确认` };
  runGate.day.nightUsed++; saveRunGate();
  appendEvent(wsKey, { t: 'gate.night-self-approved', node: node.id, reason: reason.slice(0, 200), used: `${runGate.day.nightUsed}/${runGateCfg.nightQuota}` });
  qqPush(wsKey, `[🌙 夜间自批 ${runGate.day.nightUsed}/${runGateCfg.nightQuota}] ${node.id}\n命令：${node.command.slice(0, 200)}\nAI 理由：${reason.slice(0, 200)}\n（已直接执行，早上可复盘，账本留痕）`.slice(0, 600)).catch(() => {});
  return { approved: true };
}

// 过期巡检：白天确认门超时作废（命令从头到尾没执行过，零副作用）
setInterval(() => {
  const now = Date.now();
  let dirty = false;
  for (const r of runGate.pending) {
    if (r.status === 'pending' && now - r.createdAt > runGateCfg.dayTimeoutMinutes * 60000) {
      r.status = 'expired'; r.decidedAt = now; dirty = true;
      appendEvent(r.wsKey, { t: 'gate.expired', node: r.node.id, gateId: r.id });
      pushInbox({ node: r.node.id, verdict: 'gate-expired', gateId: r.id });
      qqPush(r.wsKey, `[⌛ 过期作废] ${r.node.id}（${r.id}）\n${runGateCfg.dayTimeoutMinutes} 分钟未确认，命令未执行`.slice(0, 400)).catch(() => {});
    }
  }
  if (dirty) saveRunGate();
}, 60 * 1000);

const server = http.createServer(async (req, res) => {
  const json = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'access-control-allow-origin': '*' }); res.end(JSON.stringify(obj)); };
  try {
    const u = new URL(req.url, 'http://localhost');
    // 仪表盘页面本体免头认证（页面自己管 token：URL 参数/localStorage/弹窗）——所有数据 API 仍需 token
    // v2 控制台（并列试验页，/dashboard 不动）：写操作按钮 + 事件驱动实时 + 日志/loss 曲线
    if (req.method === 'GET' && (u.pathname === '/dashboard-v2' || u.pathname === '/dashboard-v2/')) {
      const html2 = fs.readFileSync(path.join(import.meta.dirname, 'dashboard-v2.html'));
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(html2);
      return;
    }
    if (req.method === 'GET' && (u.pathname === '/dashboard' || u.pathname === '/dashboard/')) {
      const html = fs.readFileSync(path.join(import.meta.dirname, 'dashboard.html'));
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(html);
      return;
    }
    if (req.headers['x-quest-token'] !== QUEST_TOKEN) return json(401, { error: 'unauthorized' });
    const ws = u.searchParams.get('ws') || lastActiveWs || '';
    const wsKey = wsKeyOf(ws);

    // 2026-11-30：MCP 桥的探活专用——只证明"进程活着、事件循环能应答、令牌对"，不做任何账本计算。
    // 此前桥拿 /api/status 当探活（限 1.5 秒），而大工作区的 status 要算几秒，于是每次工具调用
    // 都被自己的探活挡住，报"服务正忙"（DSH 那边的指令投不出去）。
    if (req.method === 'GET' && u.pathname === '/api/ping') {
      return json(200, { ok: true, uptimeSec: Math.round(process.uptime()), questVersion: QUEST_VERSION });
    }
    // 2026-12-02 诊断端点：某工作区的会话索引（只读会话目录）长什么样——排查"上报没送到 / 翻页没归档到"时先看这里
    if (req.method === 'GET' && u.pathname === '/api/session-index') {
      const t0 = Date.now();
      const items = dshIndex.sessions(wsKey);
      const spawned = questSpawnedSids(wsKey);
      return json(200, {
        ok: true, ws, wsKey, usable: dshIndex.usable(), root: dshIndex.root(), dirs: dshIndex.dirs(wsKey),
        count: items.length, sub: items.filter((x) => x.sub).length, questCreated: items.filter((x) => spawned.has(x.sessionId)).length,
        bytesMB: Math.round(items.reduce((a, x) => a + (x.sizeBytes || 0), 0) / 1048576),
        ms: Date.now() - t0,
        sample: items.slice(0, 8).map((x) => ({ sessionId: x.sessionId, updatedAt: new Date(x.updatedAt).toISOString(), sizeKB: Math.round((x.sizeBytes || 0) / 1024), sub: !!x.sub, quest: spawned.has(x.sessionId) })),
      });
    }
    if (req.method === 'GET' && u.pathname === '/api/status') {
      const state = buildState(wsKey);
      const plan0 = state.plan ? parsePlan(state.plan) : { nodes: [] };
      const plan = mergedPlanNodes(plan0, state); // 并入账本独有节点（快速单发）
      // 展示排序与 progress.md 一致：已完成（时间正序）→运行中→异常→待办（声明序）
      // 带上 plan 侧的元数据（after/manual/success/shell）——控制台要靠 after 画任务链路线图；
      // inPlan 区分"plan.md 声明的节点"与"账本里的快速单发节点"（后者没有 after）。
      const nodes = nodeDisplayOrder(plan, state).map(({ n }) => ({
        id: n.id, ...(state.nodes[n.id] || { status: n.draft ? 'draft' : 'pending' }),
        intent: n.draft ? n.intent : undefined,
        quiet: n.quiet, expectMinutes: n.expectMinutes,
        inPlan: Array.isArray(n.after),
        after: Array.isArray(n.after) ? n.after : [],
        manual: !!n.manual, shell: n.shell || 'windows', success: n.success || '',
      }));
      // 2026-10-29：按工作区取未读（防跨工作区串台）
      const _mine = [], _keep = [];
      for (const m of inbox) (m.wsKey === wsKey || !m.wsKey ? _mine : _keep).push(m);
      inbox.length = 0; inbox.push(..._keep);
      const unread = _mine; // 取走即清
      writeProgress(wsKey, state); // 查询即刷新：progress.md 不再等下一个节点事件（排序/状态实时保鲜）
      // spawned：quest_spawn 派的子对话（2026-09-22 L3）——AI 与人都要能看见"谁在替我干活"。
      const spawned = buildSpawns(wsKey).slice(-20).reverse().map((s) => ({
        spawnId: s.spawnId, title: s.title, status: s.status,
        sessionId: s.sessionId, by: s.by || '',
        at: s.at, reportedAt: s.reportedAt || null,
      }));
      // external（2026-10-10）：ZCode/GLM 等外部 harness 登记的在跑任务——全景画布的一部分。
      const external = buildExternalTasks(wsKey).filter((t) => t.status === 'running').slice(-20).reverse().map((t) => ({
        taskId: t.taskId, source: t.source, title: t.title, note: t.note || '',
        at: t.at, updatedAt: t.updatedAt || t.at, stale: !!t.stale,
      }));
      // workspace 优先取 plan.md 里声明的绝对路径（权威），入参只做缺省——/q翻页 等下游要拿真路径去匹配 DSH 会话
      const act = lineActivity(state);
      // 2026-09-23（kl P3）：failed 大数不再一锅端——拆四类让人一眼分清"实验真崩"与"记账 suspect"。
      //   ok=正常完成 | suspect=判据未命中/产物存疑（记账层） | crash=startup-failed/crashed（脚本层）
      //   infra=timeout/cancelled（执行环境/人工层）。failed 原字段保留兼容旧消费方。
      const verdictBuckets = { ok: 0, suspect: 0, crash: 0, infra: 0 };
      for (const n of nodes) {
        if (n.status === 'completed') verdictBuckets.ok++;
        else if (n.status === 'failed') {
          if (n.verdict === 'suspect') verdictBuckets.suspect++;
          else if (['startup-failed', 'crashed', 'preflight-failed'].includes(n.verdict)) verdictBuckets.crash++;
          else verdictBuckets.infra++;   // timeout / cancelled / 未知
        } else if (n.status === 'timeout' || n.status === 'cancelled') verdictBuckets.infra++;
      }
      // 2026-10-17 治理：节点挂派发者（一次遍历账本建映射，前端/消费方一眼看清是谁派的）
      try {
        const byMap = new Map();
        for (const line2 of readLedgerEvents(wsKey)) {
          let ev = line2; if (!ev) continue;
          if ((ev.t === 'node.dispatched' || ev.t === 'quick.dispatched') && ev.node && ev.dispatchedBy) byMap.set(ev.node, String(ev.dispatchedBy));
        }
        for (const n of nodes) n.by = byMap.get(n.id) || '';
      } catch {}
      return json(200, {
        asOf: new Date().toISOString(),   // 2026-09-23（kl P2）：快照时刻——汇总与实况赛跑时,消费方能自判新鲜度
        plan: { workspace: plan.meta?.workspace || ws, title: plan.meta?.title || '', nodes, closedAt: state.closedAt || null, closedReason: state.closedReason || '' },
        line: {
          active: act.active.length, nodes: act.nodes.length, counts: act.counts, verdictBuckets,
          idleMinutes: act.idleMinutes, quietMinutes: act.quietMinutes,
          quiet: act.quiet, wsQuiet: act.wsQuiet, dshQuiet: act.dshQuiet, dsh: act.dsh,
          workspace: act.ws ? { recent: act.ws.recent, windowMinutes: act.ws.windowMinutes, latest: act.ws.latest } : null,
        },
        unread, questVersion: QUEST_VERSION, updateAvailable: updateInfo, convergeAuto: convergeAutoOn(wsKey), spawned, external,
        // 2026-09-21 用户提议的"职位注册制"：任何会话传 ?sessionId= 即可自查身份，
        // 不用每条消息都背角色提醒（省 token，且是主动查询、比被动提醒更可靠）。
        role: (() => {
          const caller = String(u.searchParams.get('sessionId') || '').trim();
          const main = String(loadConvergeState()[wsKey]?.mainSessionId || '');
          if (!caller) return 'unknown';
          if (main && caller === main) return 'main';
          return 'subagent';
        })(),
        mainSessionId: loadConvergeState()[wsKey]?.mainSessionId || null,
      });
    }
    // 历史计划列表（2026-09-14）：控制台用下拉栏调出以前那些短流程 plan。
    // 每条都带自己的节点与依赖（after），状态从账本取（节点 id 跨 plan 稳定）。
    // current 那条就是现在的 plan.md，live 表示它还有没终结的节点 = "当下正在走的短流程"。
    if (req.method === 'GET' && u.pathname === '/api/plans') {
      const state = buildState(wsKey);
      const dir = dirOf(wsKey);
      const nodesOfPlan = (parsed) => parsed.nodes.map((n) => {
        const st = state.nodes[n.id] || {};
        return {
          id: n.id, after: Array.isArray(n.after) ? n.after : [], status: st.status || 'pending',
          verdict: st.verdict || null, shell: n.shell || 'windows', command: n.command || '',
          success: n.success || '', manual: !!n.manual, expectMinutes: n.expectMinutes ?? 0,
          startedAt: st.startedAt || null, endedAt: st.endedAt || null, runSeconds: st.runSeconds ?? null,
          rejudgedAt: st.rejudgedAt || null, metrics: st.metrics || null, inPlan: true,
        };
      });
      const count = (nodes) => nodes.reduce((a, n) => { a[n.status] = (a[n.status] || 0) + 1; return a; }, {});
      const live = (nodes) => nodes.some((n) => !TERMINAL_STATUS.includes(n.status));
      const plans = [];
      const curFile = path.join(dir, 'plan.md');
      if (fs.existsSync(curFile)) {
        const parsed = parsePlan(fs.readFileSync(curFile, 'utf8'));
        if (parsed.nodes.length) {
          const nodes = nodesOfPlan(parsed);
          plans.push({
            file: '(当前)', current: true, live: live(nodes),
            at: fs.statSync(curFile).mtime.toISOString(),
            title: parsed.meta?.title || '', workspace: parsed.meta?.workspace || ws,
            nodes, counts: count(nodes),
          });
        }
      }
      const pd = path.join(dir, 'plans');
      if (fs.existsSync(pd)) {
        for (const f of fs.readdirSync(pd).filter((x) => x.endsWith('.md')).sort().reverse()) {
          try {
            const full = path.join(pd, f);
            const parsed = parsePlan(fs.readFileSync(full, 'utf8'));
            const nodes = nodesOfPlan(parsed);
            plans.push({
              file: f, current: false, live: live(nodes),
              at: fs.statSync(full).mtime.toISOString(),
              title: parsed.meta?.title || '', workspace: parsed.meta?.workspace || ws,
              nodes, counts: count(nodes),
            });
          } catch (e) { log('读存档 plan 失败:', f, e?.message); }
        }
      }
      return json(200, { ok: true, plans });
    }
    // ── F3（2026-09-24）配置热加载：改 quest-config.json 后不必等重启窗口 ──────────
    // 教训：2026-09-23 关收敛链时,配置改了但内存态没换,23:00 定时器照旧翻案,只能干等几小时空窗重启。
    // 语义边界：notify/converge/worker/fixer/sweep/qu gate 等**运行时读 CFG 的**全部即时生效；
    // 端口/DSH baseUrl/令牌等**启动期消费的**要重启才换（返回体里会标出来）。防呆：JSON 损坏拒收不动现状。
    if (req.method === 'POST' && u.pathname === '/api/config/reload') {
      let fresh;
      try { fresh = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch (e) {
        return json(200, { ok: false, error: `配置文件解析失败,已拒收(内存态未动): ${String(e?.message || e).slice(0, 120)}` });
      }
      const before = JSON.stringify(CFG);
      for (const k of Object.keys(CFG)) delete CFG[k];
      Object.assign(CFG, fresh);
      const beforeObj = JSON.parse(before);
      const changed = Object.keys(fresh).filter((k) => JSON.stringify(fresh[k]) !== JSON.stringify(beforeObj[k] ?? null));
      log('config.reload: 生效键 [' + changed.join(', ') + ']（启动期键 port/dshBaseUrl 等需重启）');
      appendEvent(lastActiveWs, { t: 'config.reloaded', changed });
      return json(200, { ok: true, changed, note: '运行时语义已即时生效;port/dshBaseUrl/token 等启动期键需重启' });
    }
    if (req.method === 'POST' && u.pathname === '/api/plan') {
      const body = await readBody(req);
      const parsed = parsePlan(body.markdown || '');
      if (parsed.errors.length) return json(400, { ok: false, errors: parsed.errors });
      // 写入时预检（2026-09-22 用户内测提议）：command 里的 .py 脚本存在性 + py_compile，
      // **只警告不拦**——当天实测"plan 三个脚本都不存在，建好了却派不了"，写入时提醒比派发时
      // 才发现省一整轮。并行跑、总预算 ~20s（复用派发预检 preflight()，含车道判断）。
      const warnings = [];
      // 2026-10-08 修（"计划已写入(3节点)"实为 0 节点事故）：解析出 0 节点时大声警告——
      // 散文式 Markdown(### 标题 + 列表项)解析不出任何节点，写入只落了元信息，派发无从下手。
      if (!parsed.nodes.length && String(body.markdown || '').length > 100) {
        warnings.push('⚠️ 解析出 0 个节点！节点必须以字面行 ---node: 节点id--- 开头，字段用行首裸 key（command: / cwd: / success: / after: / handoff: |），不要 Markdown 标题或列表符号。当前写入只有背景文字、没有任何可派发节点——请按此格式重写再提交。');
      }
      try {
        const pyNodes = parsed.nodes.filter((n) => /\b[\w./\\:-]+\.py\b/.test(n.command)).slice(0, 6);
        if (pyNodes.length) {
          const results = await Promise.all(pyNodes.map(async (n) => {
            const script = (n.command.match(/\b([\w./\\:-]+\.py)\b/) || [])[1] || '';
            const base = path.resolve(n.cwd || '.', script);
            if (!fs.existsSync(base)) return `${n.id}: 脚本不存在 ${script}（cwd=${n.cwd || '(未写)'}）——先建文件再派发，否则预检必挂`;
            const pf = await preflight(n);
            return pf?.error ? `${n.id}: ${String(pf.error).slice(0, 160)}` : '';
          }));
          for (const w of results) if (w) warnings.push(w);
        }
      } catch {}
      const dir = dirOf(wsKey);
      // ⑦ 覆盖保护：plan.md 是"任务线的唯一真相"，被整体替换时旧 plan 里还没干净收尾的节点
      // 会连状态一起蒸发（历史上发生过：AI 重写 plan 顺手删掉待办/失败节点，人再看不见）。
      // 只认 completed 为"可以静默丢弃"；其余（含 skipped/cancelled）都要求显式 force 确认。
      const planFile = path.join(dir, 'plan.md');
      if (fs.existsSync(planFile) && body.force !== true) {
        let oldNodes = [];
        try { oldNodes = parsePlan(fs.readFileSync(planFile, 'utf8')).nodes; } catch { oldNodes = []; }
        const keep = new Set(parsed.nodes.map((n) => n.id));
        const st = buildState(wsKey);
        const dropped = oldNodes
          .filter((n) => !keep.has(n.id))
          .map((n) => ({ id: n.id, status: st.nodes[n.id]?.status || 'pending', verdict: st.nodes[n.id]?.verdict || null }))
          .filter((d) => d.status !== 'completed');
        if (dropped.length) {
          const desc = dropped.map((d) => `${d.id}(${d.status}${d.verdict ? '/' + d.verdict : ''})`).join('、');
          return json(409, {
            ok: false,
            error: `新 plan 会丢掉 ${dropped.length} 个未完成节点：${desc}`,
            dropped,
            hint: '确认要丢弃就把这些节点写回新 plan，或重新提交时带 force:true（quest_plan 的 force 参数 / POST body {"force":true}）。已完成的节点不会拦。',
          });
        }
      }
      const archived = archivePlanIfNeeded(wsKey);   // 覆盖前先存档旧 plan（历史计划要能回看）
      // 2026-10-09 修（巡检全灭事故根因）：plan 头缺 workspace: 字段 ⇒ questWorkspacesList 不认
      // 这个工作区 ⇒ 自动收单/超期催单/dsh 视野全灭（spawn 僵尸 80 分钟无人收就是它）。
      // 写入前自动注入（能解析到工作区路径就补在标题行后；解析不到给警告）。
      let mdOut = String(body.markdown || '');
      if (!parsed.meta.workspace) {
        const wsPathInj = resolveWsPath(wsKey, ws);
        if (wsPathInj) {
          const wsLine = `workspace: ${wsPathInj.replace(/\\/g, '/')}\n`;
          mdOut = /^#[^\n]*\n/.test(mdOut) ? mdOut.replace(/^([^\n]*\n)/, '$1' + wsLine) : wsLine + mdOut;
          warnings.push('已自动在 plan 头注入 workspace: ' + wsPathInj + '（缺它本工作区不被巡检认领）');
        } else {
          warnings.push('⚠️ plan 头缺 workspace: 且无法自动解析——本工作区将不被巡检认领（自动收单/催单失效）。请在头部加一行 workspace: <绝对路径>');
        }
      }
      fs.writeFileSync(planFile, mdOut, 'utf8');
      if (archived) appendEvent(wsKey, { t: 'plan.archived', file: path.basename(archived) });
      appendEvent(wsKey, { t: fs.existsSync(path.join(dir, 'ledger.jsonl')) ? 'plan.reloaded' : 'plan.created', nodes: parsed.nodes.map((n) => n.id), ...(body.force === true ? { forced: true } : {}) });
      return json(200, { ok: true, nodes: parsed.nodes.map((n) => n.id), workspace: ws, ...(warnings.length ? { warnings } : {}), ...(archived ? { archived: path.basename(archived) } : {}) });
    }
    // P4：进程树查询
    if (req.method === 'GET' && u.pathname === '/api/runs') {
      const dir = runsDirOf(wsKey);
      const runs = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort().reverse().slice(0, 10).map((f) => {
        try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { return null; }
      }).filter(Boolean);
      return json(200, { runs });
    }
    // ② quest_run：快速单发——不写 plan 直接派一个临时节点（全套判定+worker+QQ）
    // v0.3 门禁：白名单直通 / 白天挂起 QQ 确认 / 夜间自批（reason+额度）
    if (req.method === 'POST' && u.pathname === '/api/run') {
      const b = await readBody(req);
      if (!b.command || !b.cwd) return json(400, { ok: false, error: '缺少 command/cwd' });
      if (String(b.command).length > CMD_MAX_CHARS) {
        return json(200, {
          ok: false,
          error: `命令 ${String(b.command).length} 字符超过上限 ${CMD_MAX_CHARS}：请把多段流水写进工作区脚本（python / bash）再一次派发，或拆成多次 quest_run。长链式命令既容易出错，判定器/修复器也处理不了。`,
        });
      }
      const node = {
        id: `quick-${String(b.title || b.command).slice(0, 40).replace(/[^\w一-龥-]/g, '_')}-${Date.now().toString(36)}`,
        command: String(b.command), cwd: b.cwd,
        expectMinutes: Number(b.expectMinutes) || 30, quiet: b.quiet === true,
        autoFix: b.autoFix === true, fixBudget: 2,
        progressMinutes: Number(b.progressMinutes) || 0,   // F1：进度推送（分钟，0=关）
        handoff: String(b.handoff || '快速单发任务').slice(0, 2000),
        success: String(b.success || '').slice(0, 300),
        after: [], when: '', watchRules: [],
        shell: b.shell === 'wsl' ? 'wsl' : 'windows',
      };
      const wsKey2 = wsKeyOf(b.cwd);
      // 2026-10-08 三件套之三：同脚本并发预检——同一脚本已在跑就拒单
      // （§5.18 事故：两会话并发同脚本，"先删后写"空窗互踩产物 + 重复回执）。
      const lockHit = checkScriptLock(wsKey2, node.command, node.id);
      if (lockHit) {
        return json(200, {
          ok: false,
          error: `同脚本已在跑：${lockHit.held.node}（${lockHit.key}，起于 ${new Date(lockHit.held.startedAt).toTimeString().slice(0, 5)}）。已拒绝并发派发——等它完成（quest_status 看 running），或给本任务换产物文件名/加区分参数后重试。`,
        });
      }
      // 2026-10-08 M3：连败熔断——同前缀 quick 在窗口内连续 startup/preflight 失败 ≥ 阈值即拒单，
      // 提示派发端先探针复现、排查命令写法（车道/中文路径被预检截断/-c 内联不可静态审查）。
      const strike = startupStrike(wsKey2, node);
      if (strike) {
        return json(200, {
          ok: false,
          error: `连败熔断：同前缀节点最近 ${CFG.judge?.startupStrikeMin ?? 30} 分钟已连续 ${strike.n} 次 startup/preflight 失败（最近一次：${strike.why || 'startup-failed'}）。继续盲试只会产出同样的秒败回执——请先用 quest_probe 复现命令排查写法（车道 shell 与路径匹配、路径含中文会被预检截断、-c 内联不可静态审查），确认能跑通再派。阈值可调：quest-config.json 的 judge.startupStrike / startupStrikeMin。`,
        });
      }
      const cls = runGateCfg.enabled === false ? { level: 'ok' } : classifyRunCommand(node.command, node.cwd);
      if (cls.level !== 'ok') {
        const night = tryNightSelfApprove(wsKey2, node, b);
        if (night?.approved) {
          const rN = await launchQuickRun(wsKey2, node, b);
          if (rN && rN.ok === false) return json(200, { ok: false, error: rN.error });
          return json(200, { ok: true, nodeId: node.id, gate: 'night-self-approved' });
        }
        const rec = submitRunForConfirm(wsKey2, node, b, cls);
        return json(200, {
          ok: true, nodeId: node.id, gate: 'pending-confirm', gateId: rec.id,
          note: night?.blocked || `命令不在白名单（${cls.why}），已推送 owner QQ 等确认，${runGateCfg.dayTimeoutMinutes} 分钟不确认自动作废。改写成白名单形式（解释器跑工作区内脚本）可直接跑。`,
        });
      }
      const rW = await launchQuickRun(wsKey2, node, b);
      if (rW && rW.ok === false) return json(200, { ok: false, error: rW.error });
      return json(200, { ok: true, nodeId: node.id, gate: 'whitelist' });
    }
    // v0.3 门禁裁决：/q确认 /q拒绝 的后端
    if (req.method === 'POST' && u.pathname === '/api/gate/decide') {
      const b = await readBody(req);
      // 分支：主对话接管请求（gate.role-request）——与 runGate 共用 /q确认 /q拒绝 入口
      const rr = (roleGate.pending || []).find((r) => r.id === String(b.id || '') && r.status === 'pending');
      if (rr) {
        rr.decidedAt = Date.now();
        if (b.approve) {
          rr.status = 'approved'; saveRoleGate();
          const all2 = loadConvergeState();
          all2[rr.wsKey] = { ...(all2[rr.wsKey] || {}), mainSessionId: rr.sessionId };
          saveConvergeState(all2);
          appendEvent(rr.wsKey, { t: 'converge.main', sessionId: rr.sessionId, via: 'user-confirmed' });
          qqPush(rr.wsKey, `[✅ 已放行] 主对话接管：${sessionLabel(rr.sessionId)} 成为本工作区主对话（原 ${sessionLabel(rr.prev)} 退位）。`.slice(0, 400), rr.sessionId).catch(() => {});
          return json(200, { ok: true, action: 'role-takeover', mainSessionId: rr.sessionId });
        }
        rr.status = 'rejected'; saveRoleGate();
        appendEvent(rr.wsKey, { t: 'gate.role-rejected', sessionId: rr.sessionId, gateId: rr.id });
        qqPush(rr.wsKey, `[🚫 已作废] 主对话接管请求（来自 ${sessionLabel(rr.sessionId)}）——在位主对话不变。`.slice(0, 400), rr.sessionId).catch(() => {});
        return json(200, { ok: true, action: 'role-rejected' });
      }
      const rec = runGate.pending.find((r) => r.id === String(b.id || '') && r.status === 'pending');
      if (!rec) return json(404, { ok: false, error: `没有待确认的 ${b.id}` });
      rec.decidedAt = Date.now();
      if (b.approve) {
        rec.status = 'approved'; saveRunGate();
        appendEvent(rec.wsKey, { t: 'gate.approved', node: rec.node.id, gateId: rec.id });
        pushInbox({ node: rec.node.id, verdict: 'gate-approved', gateId: rec.id });
        qqPush(rec.wsKey, `[✅ 已放行] ${rec.node.id}（${rec.id}）\n命令：${rec.command.slice(0, 200)}\n开始执行，照常走判定/总结/通知`.slice(0, 500)).catch(() => {});
        const rA = await launchQuickRun(rec.wsKey, rec.node, { title: rec.title });
        if (rA && rA.ok === false) return json(200, { ok: false, action: 'preflight-failed', error: rA.error });
        return json(200, { ok: true, action: 'dispatched', nodeId: rec.node.id });
      }
      rec.status = 'rejected'; saveRunGate();
      appendEvent(rec.wsKey, { t: 'gate.rejected', node: rec.node.id, gateId: rec.id });
      pushInbox({ node: rec.node.id, verdict: 'gate-rejected', gateId: rec.id });
      qqPush(rec.wsKey, `[🚫 已作废] ${rec.node.id}（${rec.id}）\n命令从未执行`.slice(0, 400)).catch(() => {});
      return json(200, { ok: true, action: 'rejected' });
    }
    // ── v0.4 仪表盘配套：工作区列表 + 文件浏览（token 认证，本机/局域网）──────────
    if (req.method === 'GET' && u.pathname === '/api/workspaces') {
      const list = [];
      try {
        for (const d of fs.readdirSync(HOMEOverride, { withFileTypes: true })) {
          if (!d.isDirectory()) continue;
          let title = '';
          let wsPath = '';
          let running = 0;
          let nodes = 0;
          try {
            const st = buildState(d.name);
            if (st.plan) {
              const meta = parsePlan(st.plan).meta || {};
              title = meta.title || '';
              wsPath = meta.workspace || '';   // 下拉栏按"工作区路径"显示（像 DSH 的工作区切换器）
            }
            running = Object.values(st.nodes).filter((n) => n.status === 'running').length;
            nodes = Object.keys(st.nodes).length;
          } catch {}
          // 残留工作区（孤立键 / 老版 /mnt 键残留 / logs 目录）排到最后：
          // 页面在地址没带 ?ws= 时会落在这个列表的第一项 —— 2026-09-14 用户刷新后
          // "全部节点明细只剩 2 个节点"，就是因为第一项是 _orphaned-… 那个残留键。
          const junk = /^_orphaned/.test(d.name) || /^-mnt-/.test(d.name) || d.name === 'logs';
          list.push({ wsKey: d.name, title, workspace: wsPath, running, nodes, junk });
        }
      } catch {}
      list.sort((a, b) => b.running - a.running || Number(a.junk) - Number(b.junk) || b.nodes - a.nodes || a.wsKey.localeCompare(b.wsKey));
      return json(200, { workspaces: list });
    }
    // ── quest_spawn：派一个真子对话（2026-09-22 L3）─────────────────────────
    // 给 AI "派子对话"的动词：建 DSH 会话 + 种子提示（身份/纪律/简报契约）。
    // handoff 复用 plan 节点那套写法（用户定稿："一套写作技能、两种执行形态：
    // 节点里跑脚本、子对话里跑判断/写码"）。可见性（用户硬约束①）：spawned 进
    // /api/status 的 spawned 区与 progress.md；有界返回（硬约束②）：干完必须
    // 交结构化简报（经 quest_notify 的简报通道回派发者），超期 sweep 催报。
    // ── quest_tell：向 spawn 出的子对话发消息（2026-09-23，kl P4）──────────────
    // 背景DSH 的 send_message 有父子会话限制（"belongs to another parent session"），
    // 派发者对 spawn 子对话"能停不能引导"。服务端没有这个限制（sessions.prompt 对任意会话可投），
    // 所以引导消息走 quest 中转：找到 spawn 登记 → queue 模式投递 → 账本留痕。
    if (req.method === 'POST' && u.pathname === '/api/tell') {
      const b = await readBody(req);
      const target = String(b.spawnId || b.sessionId || '').trim();
      const text = String(b.message || '').trim().slice(0, 4000);
      if (!target || !text) return json(400, { ok: false, error: '缺少 spawnId（或 sessionId）/message' });
      const spawns = buildSpawns(wsKey);
      const sp = spawns.find((s) => s.spawnId === target || s.sessionId === target || s.spawnId.startsWith(target) || target.startsWith(s.spawnId));
      if (!sp) return json(200, { ok: false, error: `没找到子对话「${target.slice(0, 40)}」——quest_status 的 spawned 区可查 spawnId。` });
      const { NodeApiClient } = await import('./lib/dsh-client-v2.mjs');
      const api = new NodeApiClient(CFG.dshBaseUrl, 20000, { token: CFG.dshToken || undefined, tokenLog: CFG.dshTokenLog || undefined });
      try {
        await api.sessions.prompt({
          sessionId: sp.sessionId, mode: 'queue',
          content: [{ type: 'text', text: `【派发者引导】${text}` }],
        });
        appendEvent(wsKey, { t: 'spawn.told', spawnId: sp.spawnId, sessionId: sp.sessionId, len: text.length });
        return json(200, { ok: true, spawnId: sp.spawnId, title: sp.title, note: sp.status === 'running' ? '已投递（queue：它忙则排队）' : `注意：该子对话状态是 ${sp.status}（可能已交简报收工）` });
      } catch (e) {
        return json(200, { ok: false, error: `投递失败：${String(e?.message || e).slice(0, 140)}` });
      }
    }
    // ── 实验登记簿（2026-09-29 #1/#2）────────────────────────────────────────
    if (req.method === 'POST' && u.pathname === '/api/exp/log') {
      const b = await readBody(req);
      const nodeRef = String(b.node || '').trim();
      const cut = (v, n) => { const s = String(v ?? '').trim(); return s ? s.slice(0, n) : ''; };
      const note = {
        kind: 'note', at: new Date().toISOString(), by: String(b.dispatchedBy || '').trim(),
        hypothesis: cut(b.hypothesis, 800), config: cut(b.config, 800),
        conclusion: cut(b.conclusion, 800), direction: cut(b.direction, 80),
      };
      if (b.metrics !== undefined) {
        if (typeof b.metrics !== 'object' || Array.isArray(b.metrics) || b.metrics === null) return json(400, { ok: false, error: 'metrics 必须是对象（如 {"val_loss": 0.123, "acc": 0.91}）' });
        const flat = {};
        for (const [k, v] of Object.entries(b.metrics).slice(0, 20)) flat[String(k).slice(0, 40)] = typeof v === 'number' ? v : String(v).slice(0, 80);
        note.metrics = flat;
      }
      if (!note.hypothesis && !note.conclusion && !note.config && !note.metrics) {
        return json(400, { ok: false, error: '至少要有一条：hypothesis（跑之前想验证什么）/ metrics（数值结果对象）/ conclusion（一句话结论）。只写 config 也算，但尽量补齐假设与结论——没登记的实验翻页后等于白跑。' });
      }
      let exp = '';
      if (nodeRef) {
        // 挂到该节点最新一条 auto 骨架上（重跑同节点会产生多条骨架，note 挂最近一条）
        const autos = readExps(wsKey).filter((r) => r.kind === 'auto' && r.node === nodeRef);
        const latest = autos[autos.length - 1];
        if (!latest) return json(200, { ok: false, error: `没找到节点 ${nodeRef} 的自动登记（该节点没跑过命令？）——去掉 node 参数可登记一条独立实验。` });
        exp = latest.exp;
      } else {
        exp = `e${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
        appendExp(wsKey, { kind: 'manual', exp, at: note.at, node: '', title: cut(b.title, 80), command: '', shell: '', cwd: '', verdict: '', runSec: null, env: {}, artifacts: [] });
      }
      appendExp(wsKey, { ...note, exp });
      return json(200, { ok: true, exp, attachedToNode: !!nodeRef });
    }
    if (req.method === 'GET' && u.pathname === '/api/exp/query') {
      const q = String(u.searchParams.get('q') || '').toLowerCase().trim();
      const direction = String(u.searchParams.get('direction') || '').toLowerCase().trim();
      const limit = Math.min(50, Math.max(1, Number(u.searchParams.get('limit')) || 10));
      let exps = foldExps(readExps(wsKey));
      if (direction) exps = exps.filter((e) => (e.direction || '').toLowerCase().includes(direction));
      if (q) exps = exps.filter((e) => [e.title, e.command, e.hypothesis, e.conclusion, e.direction, e.node, String(e.metrics ? JSON.stringify(e.metrics) : '')].join(' ').toLowerCase().includes(q));
      exps.sort((a, b2) => String(b2.at).localeCompare(String(a.at)));
      return json(200, { ok: true, total: exps.length, experiments: exps.slice(0, limit).map((e) => ({ ...e, env: { interpreter: e.env.interpreter || '', version: e.env.version || '', git: e.env.git ?? null } })) });
    }
    // ── 研究时间轴（2026-10-01 用户需求："大时间轴进 quest 控制台"）─────────────
    // 合并三源：实验登记簿(experiments.jsonl) + 账本节点终态 + spawn 记录，
    // 按时间升序给 dashboard-v2 的时间轴 tab 渲染。任务总揽的正式继任者。
    if (req.method === 'GET' && u.pathname === '/api/timeline') {
      const since = Number(u.searchParams.get('since')) || 0; // ms 纪元，0=全部
      const events = [];
      // ① 实验登记簿（fold 后的视图：骨架+note 折叠）
      try {
        for (const e of foldExps(readExps(wsKey))) {
          const ts = Date.parse(e.at);
          if (!Number.isFinite(ts) || ts < since) continue;
          events.push({ kind: 'exp', at: e.at, ts, exp: e.exp, title: e.title || e.node || '', direction: e.direction || '',
            hypothesis: e.hypothesis || '', conclusion: e.conclusion || '', metrics: e.metrics || null,
            command: e.command || '', verdict: e.verdict || '', noteCount: e.noteCount || 0 });
        }
      } catch {}
      // ② 账本节点终态（完成/失败/超时——每根一个时间点）
      try {
        const raw = readLedgerEvents(wsKey).filter(Boolean);
        for (const line of raw) {
          let ev = line; if (!ev) continue;
          if (!['node.completed', 'node.failed', 'node.timeout'].includes(ev.t)) continue;
          const ts = Date.parse(ev.at);
          if (!Number.isFinite(ts) || ts < since) continue;
          events.push({ kind: 'node', at: ev.at, ts, node: ev.node, verdict: ev.verdict || ev.t.split('.')[1] });
        }
      } catch {}
      // ③ spawn 记录（子对话上任）
      try {
        for (const sp of buildSpawns(wsKey)) {
          const ts = Date.parse(sp.startedAt || sp.at || '');
          if (!Number.isFinite(ts) || ts < since) continue;
          events.push({ kind: 'spawn', at: sp.startedAt || sp.at, ts, title: sp.title, spawnId: sp.spawnId });
        }
      } catch {}
      events.sort((a, b2) => a.ts - b2.ts);
      return json(200, { ok: true, total: events.length, events: events.slice(-800) }); // 上限800防大账本撑爆
    }
    // ── 全盘技术栈交叉图谱（2026-12-03：替代原时间轴页默认视图，带 120s 缓存）──
    if (req.method === 'GET' && u.pathname === '/api/tech-radar') {
      try {
        const refresh = u.searchParams.get('refresh') === '1';
        const data = buildTechRadar(HOMEOverride, { refresh });
        return json(200, data);
      } catch (e) {
        return json(500, { ok: false, error: String(e?.message || e) });
      }
    }
    if (req.method === 'POST' && u.pathname === '/api/spawn') {
      const b = await readBody(req);
      const title = String(b.title || '').trim().slice(0, 60);
      const handoff = String(b.handoff || '').trim().slice(0, 6000);
      let by = String(b.dispatchedBy || '').trim();
      if (!title || !handoff) return json(400, { ok: false, error: '缺少 title/handoff（handoff 复用 plan 节点写法：角色/验证什么/指标与健康范围/产物在哪/已知的坑）' });
      // 2026-10-09 修（"缺派发者身份"连环失败）：MCP 通道不带会话身份，旧笔记教的
      // $env:DSH_SESSION_ID 在 0.2.0 不存在。兜底：缺省取本工作区登记主对话（spawn
      // 本就只该由主对话发起）。"插件层会自动带上"是 0.1.x 原生插件时代的话，已失效。
      if (!by) {
        by = String(loadConvergeState()[wsKey]?.mainSessionId || '').trim();
        if (by) log(`spawn.dispatchedBy 缺省 → 主对话 ${by.slice(8, 16)}… (${wsKey})`);
      }
      if (!by) return json(400, { ok: false, error: '缺少派发者身份（dispatchedBy），且本工作区无登记主对话可兜底——先让该工作区主对话收敛（或经 QQ /q派发）' });
      // 2026-10-14 冷启动免考古：能派子对话的必是主对话——本工作区尚无登记时直接把派发者
      // 登记为主对话（省掉新会话考古 /api/converge 的端点/鉴权/自己 sessionId 的全过程）。
      try {
        const stateAll = loadConvergeState();
        if (!stateAll[wsKey]?.mainSessionId) {
          stateAll[wsKey] = { ...(stateAll[wsKey] || {}), mainSessionId: by, auto: stateAll[wsKey]?.auto };
          saveConvergeState(stateAll);
          log(`converge 自动登记（spawn 首派）: ${wsKey} main=${by.slice(8, 16)}…`);
        }
      } catch {}
      const state = buildState(wsKey);
      // 2026-09-23：spawn 的 cwd 必须解析成功——建在错误 cwd 的子对话写工作区文件会撞沙箱审批
      const wsPath = resolveWsPath(wsKey, ws);
      if (!wsPath) return json(400, { ok: false, error: '解析不到工作区路径（plan 头缺 workspace、账本无派发记录、也未传 ws）——子对话必须建在明确的工作区里' });
      const deadlineMin = Math.min(1440, Math.max(5, Number(b.deadlineMinutes) || 240));
      const spawnId = `spawn-${title.replace(/[^\w一-龥-]/g, '_').slice(0, 40)}-${Date.now().toString(36)}`;
      const { NodeApiClient } = await import('./lib/dsh-client-v2.mjs');
      const api = new NodeApiClient(CFG.dshBaseUrl, 30000, { token: CFG.dshToken || undefined, tokenLog: CFG.dshTokenLog || undefined });
      try {
        const created = await api.sessions.create({ cwd: winCwd(hostPathFor(wsPath) || wsPath), agentPreset: 'quest-worker' });
        if (!created.result.ok) throw new Error(JSON.stringify(created.result.error).slice(0, 160));
        const sid = created.result.value.sessionId;
        // 种子提示：身份 + 交接 + 纪律 + 简报契约（有界返回）。写作口径与 PLAN-TEMPLATE 一致。
        const seed = [
          `【子对话上任】你是工作区「${wsPath}」的子对话「${title}」，由 ${by.slice(8, 16)}… 派出，独立推进下面这个阶段。`,
          ``,
          `── 交接（派发者写）──`,
          handoff,
          ``,
          `── 运行纪律 ──`,
          `1. 预计超 1 分钟的命令一律 quest_run（后台+判定+回执）；秒级看中间量用 quest_probe。禁止本地终端跑长命令/轮询。`,
          `   ★ 你调 quest_run / quest_dispatch 时**必传 by: "${sid}"**（你的会话 id）——回执会精确投给你；`,
          `   不传则回执兜底投给主对话，烧它的上下文还要它转告你，两头浪费。`,
          `2. 会产出需要追踪结果的步骤，写成 plan 节点或 quest_run（追溯留痕）；你修自己的失败节点。`,
          `3. 你**不能再派子对话**（只有一层）；需要并行检索用你自己的会话内子代理。`,
          `4. 全局纪律见 ~/.dsh/AGENTS.md（身份自查：quest_status 的 role 字段）。`,
          `5. 写产物前先建父目录：os.makedirs(目录, exist_ok=True)——交接里给的产物目录默认不存在，直接写会崩（2026-11-03 独立复算教训）。`,
          ``,
          `── 简报契约（有界返回，完成即终态）──`,
          `干完（或确定干不下去）时，调 quest_notify 发简报，首行必须是：`,
          `【子对话简报·${spawnId}】`,
          `正文 ≤15 行，结构：做了什么｜产物路径（绝对路径）｜关键读数/结论｜阻塞与不确定项｜建议下一步。`,
          `发完简报你的任务就结束了——不要再派新任务、不要再发消息（等派发者或用户来找你）。`,
        ].join('\n');
        await api.sessions.prompt({ sessionId: sid, mode: 'queue', content: [{ type: 'text', text: seed }] });
        appendEvent(wsKey, {
          t: 'spawn.created', spawnId, sessionId: sid, title, by,
          deadlineAt: Date.now() + deadlineMin * 60000,
        });
        writeProgress(wsKey);
        log(`spawn.created ${wsKey}: ${spawnId} → ${sid.slice(8, 16)}…（by ${by.slice(8, 16)}…，时限 ${deadlineMin}min）`);
        return json(200, { ok: true, spawnId, sessionId: sid, deadlineMinutes: deadlineMin });
      } catch (e) {
        appendEvent(wsKey, { t: 'spawn.failed', title, error: String(e?.message || e).slice(0, 200) });
        return json(200, { ok: false, error: `子对话创建失败：${String(e?.message || e).slice(0, 160)}` });
      }
    }
    if (req.method === 'POST' && u.pathname === '/api/notify') {
      // AI 点名用户（2026-09-18 用户定稿："中间不用通知我；需要我的时候再通知"）。
      // 2026-09-19 收权：QQ 点名**仅主对话可用**——阶段汇总与决策请求由主对话统一发声，
      // 子对话把结果报给主对话（署名回执制），不再各自打扰用户。
      const b = await readBody(req);
      // 2026-09-20 修（用户实测痛点）"99% 需要我决定的对话看不见要决定啥"：
      // 原来这里 slice(0,800) 是**硬切**——决策消息常 1000+ 字，切点正好吃掉"要你决定什么"。
      // 现在对齐 notify.mjs 的 clampMessage（4000 字、头尾保留），再长由桥 splitForQQ 拆条（4000/段）。
      const rawMsg = String(b.message || '').trim();
      const msg = rawMsg.length > 4000
        ? rawMsg.slice(0, 2400) + '\n…（中段省略）…\n' + rawMsg.slice(-1580)
        : rawMsg;
      if (!msg) return json(400, { ok: false, error: '缺少 message' });
      // 2026-09-20 三次修订（用户纠正架构）：恢复"**仅登记主对话可点名**"。
      // 用户的心智模型是对的：一个工作区一个主对话，其余都是它派出的子对话；
      // 子对话结果走**署名回执**回到各自派发者，再由主对话筛选后决定是否打扰用户。
      // 此前实测的"子对话越级想发 QQ"，根因是 **署名链断裂**（任务 dispatchedBy 为空 →
      // 回执回不到派发者 → 子对话以为自己要汇报用户），不是闸门太严。署名已修（插件 quest_run
      // 漏传 + /api/dispatch 丢弃），闸门随之收紧；被拒时引导它把结果交给主对话。
      let caller = String(b.sessionId || '').trim();
      // 2026-10-10 修（T2 简报断链事故）：MCP 通道（mcp-server.mjs 的 quest_notify）只传 message
      // 不传 sessionId，caller 恒为空 ⇒ 下面三条通道全部失配：简报定向投递（spawn.reported 全账本
      // 0 条为证）与兜底转投（要求 caller 非空）都进不去，子对话简报全部漏进"QQ 直达用户 + 10 分钟
      // 冷却"——用户每 10 分钟收一条、主对话一条收不到，被迫人肉转发。种子契约本就要求简报首行
      // = 【子对话简报·<spawnId>】，据此反查账本补全身份（running ⇒ 定向投派发者；已收单 ⇒ 兜底转主对话）。
      if (!caller) {
        const sm = rawMsg.match(/【子对话简报·(spawn-[^\s】]+)】/);
        if (sm) {
          const known = buildSpawns(wsKey).find((s) => s.spawnId === sm[1]);
          if (known) caller = known.sessionId;
        }
      }
      // ── 子对话简报通道（2026-09-22 quest_spawn 配套）─────────────────────
      // 活跃 spawned 子对话调 quest_notify = 交简报（种子提示里约定的契约），不算越级点名：
      // 全文定向回**派发者**（不是 QQ 用户——要不要打扰用户由派发者/主对话决定），账本记终态。
      const sp = activeSpawnOf(wsKey, caller);
      if (sp) {
        const full = `📋【子对话简报】${sp.title}（${sp.spawnId}）\n${msg}`;
        let routed = false;
        if (sp.by) {
          try {
            const { NodeApiClient } = await import('./lib/dsh-client-v2.mjs');
            const api = new NodeApiClient(CFG.dshBaseUrl, 20000, { token: CFG.dshToken || undefined, tokenLog: CFG.dshTokenLog || undefined });
            try {
              await api.sessions.prompt({ sessionId: sp.by, mode: 'queue', content: [{ type: 'text', text: full }] });
              routed = true;
            } catch (e1) {
              // 2026-11-23 治"简报进坟场"：派发者会话死了/被归档后 prompt 失败，简报只留账本
              // （用户看不到）。降级改投当前登记主对话——翻页换代/手动换主后，旧派发者的
              // 在途子对话不再把简报送进坟场。
              log('spawn 简报投递失败（降级转主对话）:', e1?.message);
              const ms = loadConvergeState()[wsKey]?.mainSessionId || '';
              if (ms && ms !== sp.by) {
                await api.sessions.prompt({ sessionId: ms, mode: 'queue', content: [{ type: 'text', text: `📋【子对话简报·派发者已失效转交】（原派发者 ${String(sp.by).slice(8, 16)} 不可达）\n${msg}` }] });
                routed = true;
              }
            }
          } catch (e) { log('spawn 简报投递失败:', e?.message); }
        }
        appendEvent(wsKey, { t: 'spawn.reported', spawnId: sp.spawnId, sessionId: sp.sessionId, by: sp.by || undefined, routed });
        writeProgress(wsKey);
        log(`spawn.reported ${wsKey}: ${sp.spawnId}${routed ? '' : '（未能投递派发者，仅留痕）'}`);
        return json(200, { ok: routed, note: routed ? '简报已交回派发者。你的任务到此为止——停在这里，等派发者/用户来找。' : '简报已入账本，但派发者会话不可达；你的任务到此为止。' });
      }
      // 2026-10-06 防漏：caller 不在活跃 spawn 列表且不等于 mainSid 时，不能直达用户。
      // 2026-10-09 v2（边界层简报被弹回、用户被迫人肉转发事故）：原为硬拒——但 spawn 被自动收单后
      // （长求解>30min 空闲≠死亡），子对话的简报就永远交不回。改为**兜底转投主对话**：
      // 越级直达用户依然被防住，简报永远有去处。
      const mainSid = loadConvergeState()[wsKey]?.mainSessionId || '';
      // 2026-11-23 治"空caller越级直达用户"（3天14条实锤）：MCP通道notify不带sessionId（caller空），
      // 原条件要求 caller 非空才走兜底 ⇒ 空caller绕过简报与兜底、直落"点名用户"通道。
      // 改为：只要本区有登记主对话且 caller 不是主对话，一律兜底转投主对话（更正/撤回类除外——
      // 晚到的撤回直达用户比转投更安全）。主对话自身（caller==mainSid）仍走点名通道。
      const isRetractEarly = /^\s*(retract:|更正[:：]|撤回[:：]|作废[:：])/i.test(rawMsg);
      if (mainSid && caller !== mainSid && !isRetractEarly) {
        let routed = false;
        try {
          const { NodeApiClient } = await import('./lib/dsh-client-v2.mjs');
          const api = new NodeApiClient(CFG.dshBaseUrl, 30000, { token: CFG.dshToken || undefined, tokenLog: CFG.dshTokenLog || undefined });
          await api.sessions.prompt({ sessionId: mainSid, mode: 'queue', content: [{ type: 'text', text: `📋【子对话简报·兜底转交】（${caller ? 'spawn 已被自动收单或未登记' : '来源会话未标识（MCP通道无sessionId）'}，按兜底规则交主对话）\n${msg}` + roleTail(wsKey, mainSid) }] });
          routed = true;
        } catch (e) { log('notify 兜底转投主对话失败:', e?.message); }
        appendEvent(wsKey, { t: 'notify.relayed-to-main', sessionId: caller, routed });
        return json(200, { ok: routed, note: routed ? '你的简报已转交主对话（spawn 记录已收单，走兜底通道）。任务到此为止。' : '简报未能送达主对话，已留痕。可改写进工作区文件并在收尾消息说明。' });
      }
      const cdMs = Math.max(5, Number(CFG.notify?.userPingCooldownSec) || 600) * 1000;   // 默认 10 分钟/工作区
      // 2026-09-23（kl P8）：更正/撤回类消息绕过冷却——冷却挡住"16× 作废"那类更正 10 分钟，
      // 晚到的撤回比不发更糟。首行 retract:/更正/撤回 即视为更正通道（滥用由主对话自律约束）。
      const isRetract = /^\s*(retract:|更正[:：]|撤回[:：]|作废[:：])/i.test(rawMsg);
      let lastPing = 0;
      try {
        const raw = readLedgerEvents(wsKey);
        for (let i = raw.length - 1; i >= 0; i--) { let ev = raw[i]; if (!ev) continue; if (ev.t === 'notify.user-ping') { lastPing = tsOf(ev.at); break; } }
      } catch {}
      if (!isRetract && lastPing && Date.now() - lastPing < cdMs) return json(200, { ok: false, error: `冷却中（${Math.round((cdMs - (Date.now() - lastPing)) / 1000)}s 后可再发）——每工作区默认 10 分钟一条；更正/撤回类消息首行写"更正："可立即发。` });
      appendEvent(wsKey, { t: 'notify.user-ping', from: caller || undefined });
      try {
        if (notifyKind(CFG) === 'off') return json(200, { ok: false, error: '通知出口为 off（配 notify.kind）' });
        await qqPush(wsKey, `[🔔 AI 点名·需要你] ${msg}`);
        log(`notify.user-ping ${wsKey}: ${msg.slice(0, 60)}`);
        return json(200, { ok: true });
      } catch (e) { return json(200, { ok: false, error: String(e?.message || e).slice(0, 120) }); }
    }
    if (req.method === 'POST' && u.pathname === '/api/track') {
      // 外部 harness 任务登记（2026-10-10）：ZCode/GLM 等不进 quest 执行车道的会话，
      // 用这个端点把长活（后台命令/子代理/大块分析）登记进账本，quest_status 与 dashboard 全景可见。
      // 同 taskId 重复调用 = 更新（status: running/done/failed；note: 纯备注）。
      const b = await readBody(req);
      const title = String(b.title || '').trim().slice(0, 120);
      if (!title) return json(400, { ok: false, error: '缺少 title' });
      const taskId = String(b.taskId || '').trim().slice(0, 64) || 'ext-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
      const status = ['running', 'done', 'failed', 'note'].includes(b.status) ? String(b.status) : 'running';
      const source = String(b.source || 'external').trim().slice(0, 24) || 'external';
      appendEvent(wsKey, { t: 'external.tracked', taskId, source, status, title, note: String(b.note || '').trim().slice(0, 300) || undefined });
      writeProgress(wsKey);
      log(`external.tracked ${wsKey}: [${source}] ${taskId} ${status} ${title.slice(0, 50)}`);
      return json(200, { ok: true, taskId, status });
    }
    if (req.method === 'POST' && u.pathname === '/api/specify') {
      // 2026-10-10 意图节点施工回填：把写好的命令（可带 success 判据）回填进 plan.md 的指定节点块。
      // 施工方可以是子对话（主对话只写 intent+handoff，代码下放）——回填后节点从 draft 变 pending 可派发。
      const b = await readBody(req);
      const nodeId = String(b.node || '').trim();
      const command = String(b.command || '').trim();
      if (!nodeId || !command) return json(400, { ok: false, error: '缺少 node/command' });
      const dir2 = dirOf(wsKey);
      const planPath = path.join(dir2, 'plan.md');
      let md;
      try { md = fs.readFileSync(planPath, 'utf8'); } catch { return json(200, { ok: false, error: '本工作区没有 plan.md' }); }
      const parsed = parsePlan(md);
      const nd = parsed.nodes.find((x) => x.id === nodeId);
      if (!nd) return json(200, { ok: false, error: `plan 里没有节点 ${nodeId}` });
      const lines = md.split(/\r?\n/);
      // 定位节点块：从 ---node: id--- 行到下一个 ---node: 或文件尾
      let start = -1, end = lines.length;
      for (let i = 0; i < lines.length; i++) {
        const m = lines[i].match(/^---node:\s*(\S+)---\s*$/);
        if (m && m[1] === nodeId) { start = i; break; }
      }
      if (start < 0) return json(200, { ok: false, error: `plan.md 里定位不到节点块 ${nodeId}` });
      for (let i = start + 1; i < lines.length; i++) {
        if (/^---node:\s*\S+---\s*$/.test(lines[i])) { end = i; break; }
      }
      let cmdReplaced = false, succReplaced = !b.success;
      for (let i = start + 1; i < end; i++) {
        if (/^command:\s*/.test(lines[i])) { lines[i] = 'command: ' + command; cmdReplaced = true; }
        if (b.success && /^success:\s*/.test(lines[i])) { lines[i] = 'success: ' + String(b.success).trim(); succReplaced = true; }
        if (cmdReplaced && succReplaced) break;
      }
      // 块内没有 command/success 行 → 插在节点头行之后（cwd 等字段前后无所谓，解析按 key 不按序）
      const ins = [];
      if (!cmdReplaced) ins.push('command: ' + command);
      if (!succReplaced) ins.push('success: ' + String(b.success).trim());
      if (ins.length) lines.splice(start + 1, 0, ...ins);
      const newMd = lines.join('\n');
      const recheck = parsePlan(newMd);
      const nd2 = recheck.nodes.find((x) => x.id === nodeId);
      if (!nd2 || nd2.draft || !nd2.command) {
        return json(200, { ok: false, error: '回填后复检未通过（节点仍无 command）——请检查 plan 格式' });
      }
      fs.writeFileSync(planPath, newMd, 'utf8');
      appendEvent(wsKey, { t: 'node.specified', node: nodeId, command: command.slice(0, 300), success: b.success ? String(b.success).slice(0, 120) : undefined, by: String(b.by || '').trim() || undefined });
      writeProgress(wsKey);
      log(`node.specified ${wsKey}: ${nodeId}${b.by ? `（施工方 ${String(b.by).slice(0, 24)}）` : ''}`);
      return json(200, { ok: true, node: nodeId, status: 'pending', note: '命令已回填，节点可派发（quest_dispatch / after 链自动拉起）。' });
    }
    if (req.method === 'GET' && u.pathname === '/api/lit') {
      // 文献检索（2026-09-17）：arxiv/crossref/openalex 三源一次调用——替代调研子代理几十轮 web_search/fetch 手爬。
      // 不入账本（只读外部 API，与任务线无关）；限 limit≤25、abstract≤700 字符，返回体天然紧凑。
      try {
        const { litSearch } = await import('./lib/lit.mjs');
        const items = await litSearch({
          query: u.searchParams.get('q') || '',
          source: u.searchParams.get('source') || 'arxiv',
          limit: u.searchParams.get('limit') || 10,
        });
        return json(200, { ok: true, source: u.searchParams.get('source') || 'arxiv', count: items.length, items });
      } catch (e) {
        return json(200, { ok: false, error: String(e?.message || e).slice(0, 200) });
      }
    }
    if (req.method === 'GET' && u.pathname === '/api/files') {
      // mode=list 列目录（绝对路径，Windows 或 \\wsl$ UNC 均可）；mode=read 读文本（>512KB 截尾）；
      // mode=img 返回 base64 dataURL（图片预览，≤10MB）。token 认证的 owner 本机服务，路径不设白名单。
      const mode = u.searchParams.get('mode') || 'list';
      const p = u.searchParams.get('path') || '';
      if (!p) return json(400, { error: '缺少 path' });
      try {
        if (mode === 'list') {
          const entries = fs.readdirSync(p, { withFileTypes: true }).map((e) => {
            let st = null;
            try { st = fs.statSync(path.join(p, e.name)); } catch {}
            return { name: e.name, dir: e.isDirectory(), size: st?.size ?? 0, mtime: st?.mtimeMs ?? 0 };
          });
          entries.sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name));
          return json(200, { path: p, entries });
        }
        if (mode === 'stat') {
          const st = fs.statSync(p);
          return json(200, { stat: { size: st.size, mtimeMs: st.mtimeMs, dir: st.isDirectory(), file: st.isFile() } });
        }
        if (mode === 'img') {
          const st = fs.statSync(p);
          if (st.size > 10 * 1024 * 1024) return json(413, { error: '图片超 10MB' });
          const b64 = fs.readFileSync(p).toString('base64');
          const ext = path.extname(p).toLowerCase();
          const mime = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' }[ext] || 'image/png';
          return json(200, { dataUrl: `data:${mime};base64,${b64}` });
        }
        // mode=read：文本读，大文件截尾
        const st = fs.statSync(p);
        if (st.size > 512 * 1024) {
          return json(200, { truncated: true, size: st.size, text: readTail(p, 256 * 1024) });
        }
        return json(200, { truncated: false, size: st.size, text: fs.readFileSync(p, 'utf8') });
      } catch (e) {
        return json(404, { error: `读不到：${String(e?.message || e).slice(0, 120)}` });
      }
    }
    if (req.method === 'GET' && u.pathname === '/api/gate/list') {
      return json(200, {
        pending: runGate.pending.filter((r) => r.status === 'pending').map((r) => ({ id: r.id, command: r.command, cwd: r.cwd, reason: r.reason, why: r.why, createdAt: r.createdAt })),
        night: { active: isNightNow(), quotaLeft: nightQuotaLeft(), quota: runGateCfg.nightQuota },
      });
    }

    // P4：翻篇（flip）——归档当前会话 + 开新会话 + 种子消息（读 research-state.md 恢复上下文）
    // 流程：AI 先写好 research-state.md → 调本端点 → 本端点做会话切换
    if (req.method === 'POST' && u.pathname === '/api/flip') {
      const b = await readBody(req);
      // ★ 翻页闸（2026-10-09 事故：工作区主对话自己调 quest_flip 翻了自己，未问用户）。
      // 翻页是"动全部会话"的操作，铁律是用户点头。现在只认 QQ 通道：桥的 /q翻页
      // 处理器带 via:'qq' 标记；MCP 工具(quest_flip)的参数面没有这个字段，直调必拒。
      if (b.via !== 'qq') {
        return json(200, {
          ok: false,
          error: '翻页已被限制为用户专属操作（2026-10-09 AI 自翻页事故后加闸）。AI 会话不得调用 quest_flip；需要翻页时请用 quest_notify 请示用户，由用户在 QQ 发「/q翻页」执行。',
        });
      }
      // ws 双通道兜底（2026-09-16 事故）：桥放 body.ws，插件放 URL query —— 以前只读 body，
      // 插件不显式传 ws 且 wsOf(exec) 取不到 cwd 时 b.ws=undefined ⇒ matched=0、create 进默认目录
      // （AI 两次翻页各建出一个游离会话、一个会话都没归档，就是它）。现在 query/body 谁有听谁的。
      b.ws = b.ws || u.searchParams.get('ws') || '';
      const { NodeApiClient } = await import('./lib/dsh-client-v2.mjs');
      const api = new NodeApiClient(CFG.dshBaseUrl, 30000, { token: CFG.dshToken || undefined, tokenLog: CFG.dshTokenLog || undefined });
      const results = { archived: [], created: null, errors: [], exported: null, handoff: null };

      // ── 0) 交接（2026-09-15）：归档前让老会话把 research-state.md 写新鲜 ──────────
      // 模板模仿 Claude Code /compact 的 9 节与 Codex 的 checkpoint 4 节，融合并适配科研流：
      // 目标/决策/进度/产物/坑/在跑/待办/用户口径/下一步。种子提示让新会话读的正是这份文件，
      // 以前从没人负责写它 ⇒ 恢复质量全凭运气。
      const HANDOFF_TMPL = [
        '# 研究状态交接（research-state）',
        '（翻页前由老会话写入；新会话靠它恢复上下文，写详细不写客气话）',
        '',
        '## 1. 目标与意图',
        '这条线在验证什么假设；用户明确要的产出（论文表/图/结论句）。',
        '',
        '## 2. 已定决策（别再讨论）',
        '每个决策一行：定了什么 + 一句理由。含参数基线、方法选型、命名约定。',
        '',
        '## 3. 当前进度',
        '进行到哪一步；刚完成什么（带关键数字）；与目标的差距。',
        '',
        '## 4. 产物与文件清单',
        '路径 → 干嘛的 → 关键数字/结论。只列这条线的核心产物，注明可信度（已验/待验）。',
        '',
        '## 5. 错误与坑（别再踩）',
        '试过不行的路、踩过的坑、临时绕过。写"什么不行、为什么"，防止新会话重蹈。',
        '',
        '## 6. 正在跑 / 等待中',
        'quest 节点 id、外部任务、等用户拍板的事项。',
        '',
        '## 7. 待办',
        '按优先级列，带验收标准（怎样算完成）。',
        '',
        '## 8. 用户口径与红线',
        '用户明确说过的偏好、口径、禁做的事（尽量原话）。',
        '',
        '## 9. 建议下一步',
        '一两句：接着干什么、先查什么。',
      ].join('\n');
      // 匹配一律用 wsKeyOf 归一（2026-09-15 事故教训）：裸字符串比对吃不下 /mnt/c 与 C:\ 两种
      // 形态、正反斜杠、以及**尾斜杠**（实测见过 "C:\...\piml_fingertip\" 这种 cwd）——
      // 历史上 4 次翻页 archived 全是 0（9-11 三次 code_kl + 今晚 piml），根子就在这里。
      const sameWs = (cwd) => { try { return wsKeyOf(String(cwd ?? '')) === wsKeyOf(String(b.ws ?? '')); } catch { return false; } };
      const flipKey = wsKeyOf(String(b.ws ?? ''));
      const wsItems = await pickWorkspaceSessions(String(b.ws ?? ''));   // 最新在前
      if (b.handoff !== false) {
        try {
          // 2026-12-02：该工作区的会话改从会话目录索引取（读目录，毫秒级；DSH 按项目目录分目录存会话，
          //             目录名可由工作区路径算出）——交接/导出/归档三步共用同一份（wsItems，见上）。
          // 交接稿必须由"能写文件的主对话"来写：登记的主对话 > 最新的非 quest 自建、非子代理会话。
          // （此前取"最新会话"，而节点不断收尾时最新的往往是收尾用的只读总结代理——它写不了 research-state.md。）
          const registeredMain = String(loadConvergeState()[flipKey]?.mainSessionId || '');
          const spawnedNow = questSpawnedSids(flipKey);
          const live = wsItems.filter((it) => !it.sub && it.sessionId.startsWith('session-') && !spawnedNow.has(it.sessionId));
          const handoffTarget = String((live.find((it) => it.sessionId === registeredMain) || live[0] || {}).sessionId || '');
          if (!handoffTarget) {
            results.handoff = { prompted: 0, matched: wsItems.length, note: '该工作区没有能写交接稿的会话（共 ' + wsItems.length + ' 个，均为 quest 自建或子代理）——翻错工作区了？回执会标明目标' };
          } else {
            const rsFile = path.join(hostPathFor(String(b.ws ?? '')) || String(b.ws ?? ''), 'research-state.md');
            const before = fs.existsSync(rsFile) ? fs.statSync(rsFile).mtimeMs : 0;
            await api.sessions.prompt({
              sessionId: handoffTarget, mode: 'queue',
              content: [{ type: 'text', text: [
                '【翻页前交接】本会话即将被归档翻篇。请把工作区的 research-state.md **整个重写**为一份交接文档（覆盖旧内容，中文），严格按下面的模板逐节填写；没有的节写"无"；第 4/5 节要具体到文件路径和数字。除写这一个文件外不要做任何别的事，写完只回复"交接已写入"。',
                '',
                HANDOFF_TMPL,
              ].join('\n') }],
            });
            // 等它写完（轮询 mtime；超时则如实记录并继续翻页——翻页本身不能被卡死的会话绑架）
            const tmo = Math.min(600, Math.max(30, Number(b.handoffTimeoutSec) || 150)) * 1000;
            const t0 = Date.now();
            let wrote = false;
            while (Date.now() - t0 < tmo) {
              await new Promise((r) => setTimeout(r, 5000));
              try { if (fs.existsSync(rsFile) && fs.statSync(rsFile).mtimeMs > before) { wrote = true; break; } } catch {}
            }
            results.handoff = { prompted: 1, sessionId: handoffTarget, wrote, waitedSec: Math.round((Date.now() - t0) / 1000), note: wrote ? '老会话已把 research-state.md 写新鲜' : '等待超时（老会话可能卡死/繁忙），新会话将读旧版 research-state.md；旧对话全文在 archive/ 里可 grep' };
          }
        } catch (e) { results.handoff = { prompted: 0, note: '交接步骤出错：' + e.message }; }
      }

      // 1) 导出旧会话为可搜索的 markdown（AI 的冷存储——翻页后仍可 grep 查旧细节）
      try {
        // 2026-12-02：后台导出。大工作区（上千个会话、几百 MB 日志）全量导出要几分钟，而桥等翻页接口最多 240 秒——
        // 不能让导出卡住翻页（归档/开新会话/注入恢复提示照常进行），导出完成或失败在服务日志各留一行。
        const expSkip = questEphemeralSids(flipKey);
        results.exported = { status: 'running', file: path.join(hostPathFor(String(b.ws ?? '')) || String(b.ws ?? ''), 'archive', `flip-${new Date().toISOString().slice(0, 10)}.md`), total: wsItems.length, skippedQuest: expSkip.size };
        exportSessionArchive(b.ws, wsItems, {
          wsKeyOf, sessionsRoot: dshIndex.root(), skip: expSkip,
          maxMB: Number(CFG.flip?.exportMaxMB ?? 0), maxMs: Number(CFG.flip?.exportMaxSec ?? 1800) * 1000,
          onProgress: ({ done, total, elapsedMs }) => { if (done % 500 === 0) log(`flip export ${flipKey}: ${done}/${total}，${Math.round(elapsedMs / 1000)} 秒`); },
        }).then((r) => {
          log(`flip export ${flipKey}: 完成 ${r.sessions}/${r.total} 个会话 ${r.messages} 条消息，${r.sizeMB} MB，${r.elapsedSec} 秒${r.truncated ? '（有截断）' : ''} → ${r.file}`);
        }).catch((e) => {
          log(`flip export ${flipKey}: 失败`, e?.message);
        });
      } catch (e) { results.errors.push('export: ' + e.message); }
      // 1.5) 重建 API 连接（导出大文件耗时，旧连接可能已断——0.1.5 实测踩过）
      const api2 = new NodeApiClient(CFG.dshBaseUrl, 30000, { token: CFG.dshToken || undefined, tokenLog: CFG.dshTokenLog || undefined });
      // 2) 归档旧会话（该工作区下所有会话）——sameWs 归一匹配 + 假成功防线
      results.matched = 0;
      try {
        const items = wsItems;
        results.matched = items.length;
        for (const item of items) {
          {
            try {
              await api.workspace.archiveSession({ sessionId: item.sessionId });
              results.archived.push(item.sessionId);
            } catch (e) { results.errors.push(`archive ${item.sessionId}: ${e.message}`); }
          }
        }
        // 匹配到了却一个都没归档成 ⇒ 如实报错（历史教训：4 次翻页全是"归档 0 个"的假成功）
        if (results.matched > 0 && results.archived.length === 0) {
          results.errors.push(`匹配到 ${results.matched} 个会话但归档全部失败`);
        }
        if (results.matched === 0) {
          results.errors.push('该工作区 0 个会话匹配（要翻的可能不是这个目录）');
        }
      } catch (e) { results.errors.push(`list: ${e.message}`); }
      // 3) 开新会话（cwd 用 Windows 原生形态——/mnt/c 形态在 Windows 侧是无效路径）
      try {
        // 2026-09-23：flip 新会话的 cwd 也走统一解析链（b.ws 缺失时不再静默落 DSH 默认 cwd）
        const flipCwd = hostPathFor(String(b.ws ?? '')) || b.ws || resolveWsPath(wsKey);
        const created = await api.sessions.create({ cwd: winCwd(flipCwd) || undefined, agentPreset: b.preset || undefined });
        if (!created.result.ok) throw new Error(JSON.stringify(created.result.error).slice(0, 150));
        results.created = created.result.value.sessionId;
        if (!results.created) throw new Error('create 返回 ok 但没有 sessionId');
      } catch (e) { results.errors.push(`create: ${e.message}`); }
      // 4) 种子消息：装载交接文档 + 任务线全景，先复述确认再动手（防"上下文缺了变傻"——
      //    复述逼它把情报装载到位，用户当场能看出丢了什么）
      const wsHost = hostPathFor(String(b.ws ?? '')) || String(b.ws ?? '');   // research-state.md 的真实路径（/mnt 形态转原生盘符）
      if (results.created && b.seed !== false) {
        try {
          const rsOk = fs.existsSync(path.join(wsHost, 'research-state.md'));
          await api.sessions.prompt({
            sessionId: results.created, mode: 'queue',
            content: [{ type: 'text', text: [
              '【翻篇恢复】工作区刚完成一次翻篇归档。**你是本工作区的新任主对话**（旧主对话已归档退休——注意：你比它更"高"一层，子对话的回报到你为止，你要做的是汇总筛选后决定是否打扰用户，不是替谁跑腿）。按顺序做三件事，然后停下等用户：',
              `1. 读取 ${path.join(wsHost, 'research-state.md')} —— 这是老会话归档前写的交接文档${results.handoff?.wrote ? '（刚写新鲜的 ✓）' : rsOk ? '（注意：本次翻页老会话没来得及重写，内容可能是旧的，缺的部分去 archive/ 里 grep）' : '（文件不存在！先看第 3 步的任务线全景，并提醒用户补交接）'}。`,
              '2. 调用 quest_status（brief 模式）拿任务线全景：在跑的、最近失败的、计划状态。',
              '3. 用 5~8 行向用户复述你理解的现状：目标、已完成（带关键数字）、正在跑、坑（别再踩的）、建议下一步。**复述完就停，等用户确认后再动手**——宁可问，不要猜。',
              '历史对话全文在 archive/flip-*.md（工具输出已修剪），要查旧细节用 grep 搜这个文件，不要整读。',
            ].join('\n') }],
          });
        } catch (e) { results.errors.push(`seed: ${e.message}`); }
      }
      // 记账要记到**被翻的工作区**（2026-09-15 教训）：wsKey 来自 URL query（不带参=默认工作区），
      // 而 flip 操作的是 body.ws —— 9-11 翻 piml 的三次事件全记进了 code_kl 的账本，
      // 导致"piml 从没被翻过"的误判（实际 piml/archive/flip-2026-09-11.md 5.36MB 真实存在）。
      // 翻页成功 ⇒ 接班会话即新主对话（总结/收尾的定向目标自动跟着换，无需手动重新指定）
      if (results.created) {
        try {
          const fk = wsKeyOf(String(b.ws ?? '')) || wsKey;
          const all = loadConvergeState();
          all[fk] = { ...(all[fk] || {}), mainSessionId: results.created };
          saveConvergeState(all);
        } catch {}
        // 2026-09-21（用户实测）：quest 用 API 建的会话不会进 DSH 的 workspace 分组表 →
        // 侧栏显示在"未分组"（翻页新主对话就这样）。这里把新会话挂进对应工作区的 sessionIds。
        try { addSessionToWorkspaceGroup(String(b.ws ?? ''), results.created); } catch (e) { log('workspace 分组挂载失败（不影响翻页）:', e?.message); }
      }
      appendEvent(wsKeyOf(String(b.ws ?? '')) || wsKey, { t: 'flip.done', ws: b.ws, archived: results.archived.length, matched: results.matched ?? null, created: results.created });
      return json(200, { ok: results.errors.length === 0, ...results });
    }
    // v0.5 一键续跑：重派被中断的节点（dispatchJob 会自动注入 QUEST_RESUME_FROM 断点）
    if (req.method === 'POST' && u.pathname === '/api/resume') {
      const b = await readBody(req);
      const state = buildState(wsKey);
      const plan = state.plan ? parsePlan(state.plan) : null;
      if (!plan) return json(404, { ok: false, error: '该工作区没有 plan.md' });
      const targets = b.node
        ? plan.nodes.filter((x) => x.id === b.node)
        : plan.nodes.filter((x) => state.nodes[x.id]?.status === 'failed' && plan.nodes.find((y) => y.id === x.id)?.resumeOnBoot);
      if (!targets.length) return json(404, { ok: false, error: '没有可续跑的节点（需 resume_on_boot: true 且当前为失败态）' });
      const done = [];
      const failed = [];
      for (const node of targets) {
        try {
          markResumed(wsKey, node.id, appendEvent);
          appendEvent(wsKey, { t: 'node.unfrozen', node: node.id });
          const rr = await dispatchJob(wsKey, node);
          if (rr && rr.ok === false) { failed.push({ node: node.id, error: rr.error }); continue; }
          done.push(node.id);
        } catch (e) { log('续跑失败:', node.id, e?.message); }
      }
      appendEvent(wsKey, { t: 'resume.dispatched', nodes: done, failed });
      return json(200, { ok: failed.length === 0, resumed: done, ...(failed.length ? { failed } : {}) });
    }
    // 收线（2026-09-14）：把本线所有非终态节点冻结，让"被放弃的老线"彻底失去扳机。
    // 为什么需要：orchestrate 只由事件触发（写 plan / 节点退出 / 派发），所以遗留的 pending 节点
    // 是"休眠但挂着扳机"的——同一工作区里下一次任何动作都会顺带把它派出去：老线节点会和新的
    // quick 任务抢机器，而人/子对话早已不记得它为什么在那跑。
    // 可逆：重派某个节点 = 解冻该节点（见 /api/dispatch）；/api/resume 祖先会解冻它整条下游。
    if (req.method === 'POST' && u.pathname === '/api/close-line') {
      const b = await readBody(req);
      const state = buildState(wsKey);
      const plan = state.plan ? parsePlan(state.plan) : { nodes: [] };
      const inPlan = new Set(plan.nodes.map((n) => n.id));
      const ids = [...new Set([...Object.keys(state.nodes), ...plan.nodes.map((n) => n.id)])];
      const st = (id) => state.nodes[id]?.status ?? 'pending';
      // 只冻"还没开跑"的（pending/ready）：这些才是挂着扳机的。正在跑的**不动**——它跑完照常判定，
      // 否则会出现"状态写着 frozen、进程还在烧 CPU"的谎报；想连它一起停请用 /api/cancel。
      const freezable = ids.filter((id) => ['pending', 'ready'].includes(st(id))).map((id) => ({ id, status: st(id), inPlan: inPlan.has(id) }));
      const running = ids.filter((id) => st(id) === 'running').map((id) => ({ id, inPlan: inPlan.has(id) }));
      const reason = String(b.reason || '').slice(0, 200) || '收线：宣布本线结束，未派发的节点不再执行';
      if (b.apply !== true) {
        return json(200, {
          ok: true, dryRun: true, open: freezable, running,
          note: freezable.length
            ? `将冻结 ${freezable.length} 个未开跑的节点（${freezable.map((o) => o.id).join('、')}）；带 apply:true 生效`
            : (running.length ? `没有未开跑的节点可冻；${running.length} 个还在跑（收线不动它们，跑完照常判定）` : '本线已全部终结：收线是空操作，什么都不用做'),
        });
      }
      for (const o of freezable) appendEvent(wsKey, { t: 'node.frozen', node: o.id, reason });
      appendEvent(wsKey, { t: 'plan.closed', reason, nodes: freezable.map((o) => o.id), running: running.map((o) => o.id) });
      qqPush(wsKey, `[🔒 收线] ${freezable.length ? `已冻结 ${freezable.length} 个未开跑节点：${freezable.map((o) => o.id).join('、')}` : '没有未开跑的节点可冻'}${running.length ? `\n仍在跑（未动）：${running.map((o) => o.id).join('、')}` : ''}\n原因：${reason}\n复活办法：重派某个节点即可（或 resume 它的上游）。`).catch(() => {});
      return json(200, {
        ok: true, closed: freezable, running,
        note: freezable.length
          ? `已冻结 ${freezable.length} 个未开跑节点，这条线的扳机卸了；重派其中任何一个即可解冻`
          : '没有未开跑的节点可冻',
      });
    }
    // 收尾开关（2026-09-16 定稿"buff 式"）：默认开；按钮/QQ 是 on/off 开关而非一次性触发；
    // 每日 reopenTimes 定时重开（关了忘了开也没关系）。GET=status，POST={action:'on'|'off'|'toggle'}。
    if (u.pathname === '/api/converge') {
      const stateAll = loadConvergeState();
      const cur = stateAll[wsKey] || {};
      if (req.method === 'GET') {
        return json(200, { ok: true, auto: cur.auto !== false, mainSessionId: cur.mainSessionId || null, roles: cur.roles || {}, reopenTimes: CFG.notify?.converge?.reopenTimes ?? [] });
      }
      if (req.method === 'POST') {
        const b = await readBody(req);
        const action = String(b.action || 'toggle');
        // 2026-10-14 岗位登记（action='role'）：ZCode/DSH 任意会话可登记/查询本工作区岗位
          // （reviewer/main-assistant 等）——治"新会话读交接文件自封角色"（文件是知识不是授权）。
          // holder 用会话标识（DSH: session-…；ZCode: zcode:<会话标识>）。岗位表随 converge-state 持久化。
          if (action === 'role') {
            const role = String(b.role || '').trim().slice(0, 40);
            const holder = String(b.sessionId || '');
            if (!role) return json(200, { ok: false, error: '缺 role（如 reviewer）' });
            stateAll[wsKey] = stateAll[wsKey] || {};
            stateAll[wsKey].roles = stateAll[wsKey].roles || {};
            if (b.clear === true) delete stateAll[wsKey].roles[role];
            else stateAll[wsKey].roles[role] = { holder, at: new Date().toISOString() };
            saveConvergeState(stateAll);
            appendEvent(wsKey, { t: 'converge.role', role, holder: holder.slice(0, 40), clear: b.clear === true || undefined });
            return json(200, { ok: true, role, holder: b.clear === true ? null : holder, roles: stateAll[wsKey].roles });
          }

        if (action === 'main') {
          // 指定主对话（2026-09-16）：总结/收尾的定向目标。session/list 无 archived 标记，
          // 启发式必翻车（老主对话 2985M 还躺在列表里）⇒ 允许显式指定；翻页成功时自动更新为接班。
          // 2026-09-21 加防护（用户提出："主动注册主对话需要我的权限，不然子对话也可能抢权限"）：
          // 此前本端点无鉴权——任何会话（含子对话）都能改注册表，工具描述里的"只在用户要求时调用"
          // 只是君子协定。现在分三档：①无主对话（首次注册）直接生效；②已是本人（幂等）直接返回；
          // ③已有他人在位 ⇒ 生成待确认请求 + 推 QQ，用户 /q确认 <id> 才换人（30 分钟不确认自动作废）。
          // 用户直接经桥发 /q主对话 <前缀> 的路径（带 userAuthorized 标记）不受此限。
          const sid = String(b.sessionId || '');
          if (!sid) return json(200, { ok: false, error: '缺 sessionId' });
          // 2026-10-14 自动登记（冷启动免考古）：该工作区首次 spawn 时，派发者必是主对话
          // （只有主对话能派子对话）——spawn 处理器开头会带 userAuthorized 直接写注册表，
          // 这里保持原有三档防护不变。
          const already = !!(stateAll[wsKey] && stateAll[wsKey].mainSessionId);
          // 2026-09-21 跨工作区硬校验（用户问："不是那种全局 ceo 互相抢权限吧"）：
          // 主对话是**每工作区独立**的职位——但 AI 可以显式传 ws 参数指向别的工作区。
          // 这里核对"调用者会话的 cwd 是否就是目标工作区"，不匹配直接拒（用户亲手操作路径除外）。
          if (!b.userAuthorized) {
            try {
              // 2026-12-02：改查会话目录——这个会话存在哪个项目目录下（每个项目目录一次 stat，毫秒级），就是哪个工作区的会话。
              // 此前靠全量 session/list 核对，而它的耗时（35 秒）早已跨过超时，校验形同虚设。
              const sDir = dshIndex.dirOfSession(sid);
              if (sDir && !dshIndex.dirs(wsKey).includes(sDir)) {
                return json(200, { ok: false, error: `跨工作区操作被拒：你的会话目录属于 ${decodeDirName(sDir).slice(-28)}，而目标是 ${wsKey.slice(-28)}。主对话每工作区独立——你只能接管自己工作区。（若确需跨区，请用户经 QQ 亲手操作。）` });
              }
            } catch { /* 校验失败不阻断（DSH 不可达时按原逻辑走） */ }
          }
          const curMain = String(cur.mainSessionId || '');
          const userAuthorized = b.userAuthorized === true;   // 桥的 /q主对话 走这条（用户亲手操作）
          if (userAuthorized || !curMain || curMain === sid) {
            stateAll[wsKey] = { ...cur, mainSessionId: sid };
            saveConvergeState(stateAll);
            appendEvent(wsKey, { t: 'converge.main', sessionId: sid, via: userAuthorized ? 'user' : (!curMain ? 'first' : 'idempotent') });
            return json(200, { ok: true, mainSessionId: sid, note: !curMain ? '首次注册主对话（此前无人在位）' : (curMain === sid ? '你已在位（幂等）' : '主对话已指定（用户授权）') });
          }
          // 已有他人在位：需要用户确认
          const id = 'rg-' + Date.now().toString(36);
          roleGate.pending = (roleGate.pending || []).filter((r) => r.status !== 'pending' || Date.now() - r.at < 30 * 60000);
          roleGate.pending.push({ id, wsKey, sessionId: sid, prev: curMain, at: Date.now(), status: 'pending' });
          saveRoleGate();
          appendEvent(wsKey, { t: 'gate.role-request', sessionId: sid, prev: curMain, gateId: id });
          qqPush(wsKey, `[🔔 主对话接管请求] 会话来访：${sessionLabel(sid)} 请求接管本工作区主对话（当前在位：${sessionLabel(curMain)}）。\n放行：/q确认 ${id}\n作废：/q拒绝 ${id}（或 30 分钟内不回复，自动作废）`.slice(0, 400), sid).catch(() => {});
          return json(200, { ok: false, pending: true, id, error: `已有主对话在位于 ${curMain.slice(8, 16)}…——已向用户请求确认（${id}）。用户 QQ 回复 /q确认 ${id} 后你才接管；期间保持子对话职责。` });
        }
        const auto = action === 'on' ? true : action === 'off' ? false : !(cur.auto !== false);
        stateAll[wsKey] = { ...cur, auto };
        saveConvergeState(stateAll);
        appendEvent(wsKey, { t: 'converge.toggle', auto });
        return json(200, {
          ok: true, auto, mainSessionId: cur.mainSessionId || null,
          note: auto
            ? '自动收尾已开：全部节点终态 + 冷却后自动做全局总结（开关是唯一闸门，冷却内不重复；每日 ' + ((CFG.notify?.converge?.reopenTimes ?? []).join('/') || '—') + ' 定时重开）'
            : '自动收尾已关（一次性总结仍可用控制台收尾或 /q收尾 立即；' + ((CFG.notify?.converge?.reopenTimes ?? []).join('/') || '—') + ' 会自动帮你重开）',
        });
      }
    }
    // 手动收尾（一次性，不受开关影响）：给目标会话（缺省=本工作区最新的会话）排一条全局总结指令。
    // 给目标会话（缺省=本工作区最新的会话，通常是你正在用的那条；没有则新开）排一条全局总结指令。
    if (req.method === 'POST' && u.pathname === '/api/summarize') {
      const b = await readBody(req);
      if (!ws) return json(400, { ok: false, error: '缺少 ws 参数（工作区路径）' });   // 空 ws 会退化成无主收敛（2026-09-16 踩过：账本写进 quests 根目录）
      const state = buildState(wsKey);
      const info = lineActivity(state);
      const wsPath = resolveWsPath(wsKey, ws);   // 2026-09-23：统一解析链（plan 头→账本→入参），防 cwd 落 DSH 默认
      try {
        // 两阶段（与自动收尾同架构）：轻量会话干总结 → 主对话收通知。事件立即写，后续异步。
        // waitAsync：回执只等"派发"（建会话+发提示词），等总结（最长 15 分钟）转后台——
        // 同步等会把 HTTP 挂 15 分钟，浏览器/QQ/测试全断（2026-09-16 踩过）。
        appendEvent(wsKey, { t: 'notify.converge', manual: true, counts: info.counts, phase: 'started' });
        const result = await runConvergeAndNotify(wsKey, wsPath, info, { manual: true, waitAsync: true });
        return json(200, {
          ok: true, sessionId: result.workerSid,
          note: `收尾会话 ${String(result.workerSid).slice(0, 16)}… 已唤醒并派发总结（两阶段）；总结写完后自动通知主对话，本回执不等待。`,
        });
      } catch (e) {
        appendEvent(wsKey, { t: 'notify.converge', manual: true, error: String(e?.message || e).slice(0, 160) });
        return json(200, { ok: false, error: String(e?.message || e).slice(0, 200) });
      }
    }
    // P1-4：人工终止。杀树 + cancelled 独立终态（fixer 无视，绝不续杯），worker/总结全部静默。
    if (req.method === 'POST' && u.pathname === '/api/cancel') {
      const body = await readBody(req);
      // 2026-09-23（kl P7）：tag 批量收线——节点 id 前缀/片段匹配（大小写不敏感），
      // 在跑的逐个走正常杀树；非终态（pending/frozen/ready）的直接落 cancelled 终态。
      // 典型场景：一批被取代的 quick-xxx_*_* 分散节点，不用一个个挑。
      if (body.tag) {
        const tag = String(body.tag).toLowerCase();
        const st = buildState(wsKey);
        const matched = Object.values(st.nodes || {}).filter((n) => String(n.id ?? '').toLowerCase().includes(tag));
        const running = matched.filter((n) => n.status === 'running');
        const idle = matched.filter((n) => ['pending', 'frozen', 'ready'].includes(n.status));
        const results = [];
        for (const n of idle) {
          appendEvent(wsKey, { t: 'node.cancelled', node: n.id, reason: `tag 批量收线(${body.tag})` });
          results.push(`${n.id}: cancelled`);
        }
        for (const n of running) {
          const job = activeJobs.get(`${wsKey}|${n.id}`);
          if (job) {
            job.cancelledByHuman = `tag 批量收线: ${String(body.reason || body.tag).slice(0, 120)}`;
            killJobTree(job, job.child.pid);
            results.push(`${n.id}: 已发杀树`);
          } else { results.push(`${n.id}: 在跑但不在活动表（等对账）`); }
        }
        writeProgress(wsKey);
        return json(200, { ok: true, tag: body.tag, matched: matched.length, detail: results.slice(0, 30), note: `匹配 ${matched.length}（杀在跑 ${running.length}，收 idle ${idle.length}）；不匹配的已终态节点不动。` });
      }
      {
        // 先解析 id：短后缀/片段唯一就当成它；解析不到直接 404，不写账本（防幽灵节点）
        const st0 = buildState(wsKey);
        const plan0 = st0.plan ? parsePlan(st0.plan) : { nodes: [] };
        const known = [...new Set([...Object.keys(st0.nodes), ...plan0.nodes.map((n) => n.id)])];
        const r = resolveNodeId(known, body.node);
        if (r.error) return json(404, { ok: false, error: r.error, matches: r.matches });
        if (r.resolvedFrom) log(`cancel: 「${r.resolvedFrom}」→ ${r.id}`);
        body.node = r.id;
      }
      const job = activeJobs.get(`${wsKey}|${body.node}`);
      if (!job) {
        // 账本说它已终结，但进程可能还活着——例如重启后认领之前的窗口，
        // 或外层 wsl.exe 被杀而 systemd 单元仍在跑（判 timeout 后负载继续）。
        // 按账本记录的 logTs/pid 兜底杀一次，并如实说明是哪种情况。
        const st0 = buildState(wsKey);
        const rec = st0.nodes[body.node] || {};
        let killed = false;
        const unitGuess = rec.logTs
          ? `quest-${String(body.node).replace(/[^a-zA-Z0-9_.-]/g, '_')}-${rec.logTs}`.slice(0, 90)
          : null;
        if (unitGuess) {
          try {
            await new Promise((r) => execFile("wsl.exe",
              ["-d", WSL_DISTRO(), "-u", "root", "--exec", "systemctl", "kill", unitGuess, "--signal=SIGKILL", "--kill-whom=all"], () => r()));
            killed = true;
          } catch {}
        }
        if (rec.pid) { try { execFile("taskkill", ["/PID", String(rec.pid), "/T", "/F"], () => {}); killed = true; } catch {} }
        appendEvent(wsKey, { t: 'cancel.fallback', node: body.node, unit: unitGuess || undefined, pid: rec.pid });
        return json(200, {
          ok: true,
          node: body.node,
          note: killed
            ? '账本里该节点已终结（不在活动作业表），已按其单元名/PID 兜底发出杀树指令'
            : '账本里该节点已终结，且没有可用的 pid/单元名兜底；若仍见进程存活请手动清理',
        });
      }
      job.cancelledByHuman = String(body.reason || '人工终止').slice(0, 200);
      killJobTree(job, job.child.pid);
      return json(200, { ok: true, node: body.node, note: '已杀树，等待退出事件落账（cancelled 终态，不触发自动修复）' });
    }
    if (req.method === 'POST' && u.pathname === '/api/dispatch') {
      const body = await readBody(req);
      const state = buildState(wsKey);
      const plan = state.plan ? parsePlan(state.plan) : null;
      {
        const r = resolveNodeId((plan?.nodes || []).map((n) => n.id), body.node);
        if (r.error) return json(404, { ok: false, error: r.error, matches: r.matches });
        if (r.resolvedFrom) log(`dispatch: 「${r.resolvedFrom}」→ ${r.id}`);
        body.node = r.id;
      }
      const node = plan?.nodes.find((n) => n.id === body.node);
      if (!node) return json(404, { ok: false, error: `节点 ${body.node} 不在当前 plan.md 里` });
      const st = state.nodes[node.id]?.status;
      if (st === 'running') return json(409, { ok: false, error: '该节点已在运行' });
      // 2026-10-08 三件套之三：同脚本并发锁（plan 节点派发同受约束）
      const lockHit2 = checkScriptLock(wsKey, node.command, node.id);
      if (lockHit2) {
        return json(409, {
          ok: false,
          error: `同脚本已在跑：${lockHit2.held.node}（${lockHit2.key}）。已拒绝并发派发——等它完成或调整产物命名后重试。`,
        });
      }
      acquireScriptLock(wsKey, node.id, node.command);
      // 2026-09-09：显式派发冻结节点 = 人工解冻（重派上游后下游自动复活）。
      // 解冻自身 + 沿 after 边可达的所有冻结后代。
      if (st === 'frozen' || st === 'ready' || st === 'failed' || st === 'timeout') {
        const reach = new Set([node.id]);
        for (;;) {
          const add = plan.nodes.filter((n2) => (n2.after ?? []).some((a) => reach.has(a)) && !reach.has(n2.id)).map((n2) => n2.id);
          if (!add.length) break;
          for (const a of add) reach.add(a);
        }
        for (const id of reach) {
          if (['frozen', 'ready'].includes(state.nodes[id]?.status ?? '')) appendEvent(wsKey, { t: 'node.unfrozen', node: id });
        }
      }
      // dispatchedBy 必须透传（2026-09-20 补洞：此处只传 runId，插件/QQ 桥带来的署名被丢弃——
      // plan 节点是主流用法，丢了署名等于署名回执制对正式任务全线失效）。
      const r = await dispatchJob(wsKey, node, { runId: body.runId, dispatchedBy: body.dispatchedBy, explicit: true });
      return json(200, r);
    }
    if (req.method === 'GET' && u.pathname === '/api/log') {
      let node = u.searchParams.get('node') || '';
      const state = buildState(wsKey);
      // 与 cancel/dispatch 一致：支持唯一短后缀（AI 常用短 id 查日志）；解析不到 404，不猜
      {
        const plan0 = state.plan ? parsePlan(state.plan) : { nodes: [] };
        const known = [...new Set([...Object.keys(state.nodes), ...plan0.nodes.map((n) => n.id)])];
        const r = resolveNodeId(known, node);
        if (r.error) return json(404, { ok: false, error: r.error, matches: r.matches });
        node = r.id;
      }
      const n = state.nodes[node];
      if (!n?.logTs) return json(404, { error: '无日志' });
      const planN = state.plan ? parsePlan(state.plan).nodes.find((x) => x.id === node) : null;
      // 车道判定（2026-09-15 修）：以前只看 planN?.shell —— **快速单发不在 plan 里**，planN 恒为 null
      // ⇒ WSL 车道的 quick 节点会被当成 Windows 车道去 quests/<ws>/logs 找 ⇒ 永远 404"无日志"，
      // 而日志其实好好躺在 /home/<user>/quest-logs/ 里（实测：三方对拍节点的日志读不到，就是它）。
      // 正确来源：账本恢复的 n.shell（quick.dispatched 写入）优先，plan 声明兜底。
      const lane = n.shell || planN?.shell || 'windows';
      let files = [];
      let file = null;
      // 注意：同目录还有同前缀的 .unit（单元名）/ .pid，只认 .log——否则排序后
      // 会把 .unit 当成"最新文件"，读日志读到单元名（曾误导排查，以为 WSL 没抓到 stdout）
      if (lane === 'wsl') {
        const safe = wsKey.replace(/[^a-zA-Z0-9_-]/g, '_').slice(-40);
        const wdir = wslUnc(`/home/${WSL_USER()}/quest-logs/${safe}`);
        try { files = fs.readdirSync(wdir).filter((f) => f.startsWith(`${node}-`) && f.endsWith('.log')).sort(); } catch {}
        if (files.length) file = `${wdir}/${files[files.length - 1]}`;
      } else {
        const dir = dirOf(wsKey);
        try { files = fs.readdirSync(path.join(dir, 'logs')).filter((f) => f.startsWith(`${node}-`)).sort(); } catch {}
        if (files.length) file = path.join(dir, 'logs', files[files.length - 1]);
      }
      if (!file) return json(404, { error: '无日志' });
      const tail = Number(u.searchParams.get('tail')) || 4096;
      return json(200, { file, log: readTail(file, tail) });
    }
    // v0.3 探针：同步跑一条 ≤30s 的白名单诊断命令，尾部输出（≤8KB）直接返回。
    // 与 quest_run 的区别：run 是派发后走人（异步+判定+通知），探针是"现在就要答案"。
    // 安全四件套代替确认门（修复循环需要即时反馈，挂起等确认会把循环打断）：
    // 白名单分类器（探针额外放行 -c 内联——fixer 本就有工作区写权限，执行的边际风险由下面兜住）
    // + 30s 硬杀 + 危险词黑名单（分类器自带）+ 账本全量留痕。
    if (req.method === 'POST' && u.pathname === '/api/probe') {
      const b = await readBody(req);
      if (!b.command || !b.cwd) return json(400, { ok: false, error: '缺少 command/cwd' });
      if (String(b.command).length > CMD_MAX_CHARS) {
        return json(200, { ok: false, error: `探测命令 ${String(b.command).length} 字符超过上限 ${CMD_MAX_CHARS}` });
      }
      const command = String(b.command);
      const cwd = String(b.cwd);
      // 2026-09-23（kl P6）：探针没有 shell——顶层（引号外）的 |、&、;、换行 后面的段落会被静默丢弃
      // （实测：python -c 后跟一段 PowerShell，第二段无声蒸发）。直接拒绝并说明。
      // 引号感知：-c "import time; time.sleep(600)" 里的分号是 Python 语法，必须放行——
      // 只拦引号**外**的元字符（粗粒度引号追踪，够这个白名单场景用）。
      const topMeta = (() => {
        let q = null;
        for (let i = 0; i < command.length; i++) {
          const c = command[i];
          if (q) { if (c === q) q = null; else if (c === '\\') i++; continue; }
          if (c === '"' || c === "'") { q = c; continue; }
          if (c === '|' || c === '&' || c === ';' || c === '\n' || c === '\r') return c;
        }
        return null;
      })();
      if (topMeta) {
        const pretty = { '|': '|', '&': '&', ';': ';', '\n': '换行', '\r': '换行' }[topMeta];
        return json(200, { ok: false, error: `探针不支持 shell 语法（顶层检测到 ${pretty}，其后的命令会被静默丢弃）——拆成多次探针，或把逻辑写进 -c 的引号内代码里；真正的管道/串联命令用 quest_run。` });
      }
      const cls = classifyRunCommand(command, cwd);
      const allowC = cls.why === '解释器 -c 内联代码不可静态审查'; // 探针放行 -c（quest_run 依然要过门）
      if (cls.level !== 'ok' && !allowC) {
        return json(403, { ok: false, error: `探针拒绝（${cls.why}）：只接受解释器跑工作区内脚本或 -c 内联诊断；长任务请用 quest_run。` });
      }
      const logFile = path.join(dirOf(wsKey), 'logs', `probe-${Date.now().toString(36)}.log`);
      appendEvent(wsKey, { t: 'probe.run', command });
      const out = fs.openSync(logFile, 'a');
      // 直接 spawn 解释器（分词后），不经 cmd.exe：避开其嵌套双引号被剥的老毛病（python -c 是探针主场景）。
      // 代价：无 shell 特性（管道/重定向/&），需要时写进 -c 代码里——对诊断场景是合理限制。
      const argv = shellSplit(command);
      if (!argv.length) return json(400, { ok: false, error: '空命令' });
      // 车道判定（2026-09-14 修）：探针以前只有 Windows 一条路。WSL 工作区的探针命令首词是 Linux
      // 绝对路径（/home/…/bin/python），在 Windows 上 spawn 必然 ENOENT；而 'error' 事件没人监听
      // ⇒ await child.on('exit') 永不返回 ⇒ 这个 HTTP 请求永远悬着，客户端 35s 后 AbortError，
      // 看着像"quest 服务不可达"。账本证据：5 条 probe.run 没有配对的 probe.done，其中 4 条是 Linux 路径命令。
      // 修法照抄 run：经 wsl.exe 中继，硬上限交给 Linux 侧 timeout（默认连整个进程组一起杀）。
      const wslLane = argv[0].startsWith('/') || String(cwd).startsWith('/');
      const secs = wslLane ? 25 : 30;   // WSL 留出中继启动与 kill 的余量，保证早于插件侧 35s
      let spawnErr = null;
      let child;
      if (wslLane) {
        const linuxCwd = String(cwd).startsWith('/') ? String(cwd) : uncToLinux(cwd);
        const wrapped = `cd ${shq(linuxCwd)} 2>/dev/null || { echo 'cd 失败: ${linuxCwd}'; exit 111; }; exec timeout -k 5 ${secs} bash -c ${shq(command)}`;
        child = spawn('wsl.exe', ['-d', WSL_DISTRO(), '--exec', 'bash', '-c', wrapped],
          { cwd: hostPathFor(linuxCwd), windowsHide: true, stdio: ['ignore', out, out] });
      } else {
        child = spawn(argv[0], argv.slice(1), { cwd: String(cwd).startsWith('/') ? hostPathFor(cwd) : cwd, windowsHide: true, stdio: ['ignore', out, out] });
      }
      questPids.set(child.pid, Date.now() + 5 * 60 * 1000);
      const startedAt = Date.now();
      let killed = false;
      const killer = setTimeout(() => {   // Windows 侧兜底：WSL 车道留给 Linux 侧 timeout 先动手
        killed = true;
        try { execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], () => {}); } catch {}
      }, (secs + 15) * 1000);
      const code = await new Promise((resolve) => {
        child.on('exit', resolve);
        child.on('error', (e) => { spawnErr = e; resolve(null); });
      });
      clearTimeout(killer);
      try { fs.closeSync(out); } catch {}
      if (spawnErr) {
        const why = `探测命令没能启动（${spawnErr.code || spawnErr.message}）：${wslLane ? 'WSL' : 'Windows'} 车道的解释器「${argv[0]}」、cwd「${cwd}」——检查它们是否属于该车道（Linux 绝对路径 ↔ Windows 盘符/UNC）。`;
        appendEvent(wsKey, { t: 'probe.error', error: why });
        return json(200, { ok: false, secs, error: why });
      }
      const timedOut = wslLane ? (code === 124 || code === 137) : killed;
      appendEvent(wsKey, { t: 'probe.done', code, ms: Date.now() - startedAt, killed: timedOut || undefined });
      return json(200, { ok: true, code, killed: timedOut, secs, ms: Date.now() - startedAt, log: readTail(logFile, 8192), logFile });
    }
    // 重新判定：用当前判定器重算历史节点（修完判定器/扫描路径后用来纠正旧账）
    if (req.method === 'POST' && u.pathname === '/api/rejudge') {
      const b = await readBody(req);
      const state = buildState(wsKey);
      const plan = state.plan ? parsePlan(state.plan) : { nodes: [] };
      const planById = new Map(plan.nodes.map((n) => [n.id, n]));
      const only = b.node ? [String(b.node)] : null;
      const targets = Object.keys(state.nodes).filter((id) => (!only || only.includes(id)));
      const changed = [];
      const skipped = [];
      const downgrades = [];
      for (const id of targets) {
        const n = state.nodes[id];
        if (['running'].includes(n.status)) { skipped.push({ node: id, why: '在跑' }); continue; }
        if (!n.logTs && !n.verdict) { skipped.push({ node: id, why: '无日志/无判定' }); continue; }
        const pn = planById.get(id) ?? {};
        // 车道按「日志到底在哪」反推：老账本没记 shell（quick.dispatched 是 2026-09-14 才加的），
        // 只看账本车道会把 WSL 快速单发当成 Windows → 找不到日志 → 全部跳过，而那批正是 /mnt/c 盲区
        // 的受害者，永远纠正不了（预演实测：134 个跳过里全是它们）。
        const logsDir = path.join(dirOf(wsKey), 'logs');
        const winLog = path.join(logsDir, `${id}-${n.logTs}.log`);
        const wslLog = wslUnc(`/home/${WSL_USER()}/quest-logs/${wsKey.replace(/[^a-zA-Z0-9_-]/g, '_').slice(-40)}/${id}-${n.logTs}.log`);
        let logFile = null; let lane = n.shell === 'wsl' ? 'wsl' : 'windows';
        if (fs.existsSync(winLog)) logFile = winLog;
        else if (fs.existsSync(wslLog)) { logFile = wslLog; lane = 'wsl'; }
        if (!logFile) { skipped.push({ node: id, why: '日志文件不存在（Windows 与 WSL 两侧都找了）' }); continue; }
        // 原始 cwd 若是"猜"的（plan 已被替换、账本也没记），重算就会扫错目录 → 把本来 ok 的判成
        // 无产物（预演实测 23 个这样的误降级）。宁可不重算，也不能制造新的假失败。
        const cwdKnown = pn.cwd || n.cwd;
        if (!cwdKnown) { skipped.push({ node: id, why: '原始工作目录未知（plan 已替换/账本未记），不重算以免误判' }); continue; }
        const node = { ...pn, id, cwd: cwdKnown, shell: lane, success: pn.success || n.success || '', expectMinutes: pn.expectMinutes ?? n.expectMinutes ?? 30 };
        // 退出码优先用账本里记的真实值（node.exited），其次才是日志里的 EXIT_CODE；
        // 都没有才当 0——否则 Windows 车道真实 exit 126 的崩溃会被误判成成功。
        const recovered = n.exitCode != null ? Number(n.exitCode) : recoverExitCode(logFile);
        const runSec = Math.round(Number(n.runSeconds || 0)) || 1;
        const startedAt = n.startedAt ? Date.parse(n.startedAt) : Date.now() - runSec * 1000;
        let j;
        try { j = judge(node, recovered == null ? 0 : recovered, runSec, logFile, startedAt, startedAt + runSec * 1000); }
        catch (e) { skipped.push({ node: id, why: '判定抛错 ' + (e?.message || e) }); continue; }
        const before = { verdict: n.verdict || null, via: n.via || null };
        // 比较时抹掉 "重新判定：" 前缀，否则重复运行会把同一次改判反复当成"又变了"（幂等问题）
        const strip = (s) => String(s || '').replace(/^重新判定：/, '');
        if (before.verdict === j.verdict && strip(before.via).startsWith(strip(j.via).slice(0, 12))) {
          skipped.push({ node: id, why: '判定未变（' + j.verdict + '）' });
          continue;
        }
        // 铁律：重算只用来**纠正假失败**（非 ok → ok）。反方向（ok → 非 ok）一律不写，
        // 只列进 downgrades 供人看——历史退出/产物可能已被清理，降级判断不可靠。
        if (before.verdict === 'ok' && j.verdict !== 'ok') { downgrades.push({ node: id, to: j.verdict, via: j.via, why: '重算比原判定更差，未写入' }); continue; }
        if (b.apply !== true) { changed.push({ node: id, from: before.verdict, to: j.verdict, via: j.via }); continue; }
        appendEvent(wsKey, { t: 'node.rejudged', node: id, from: before.verdict, fromVia: before.via, to: j.verdict, toVia: j.via });
        appendEvent(wsKey, { t: 'node.judged', node: id, verdict: j.verdict, via: `重新判定：${j.via}`, ...(j.detail ? { detail: j.detail } : {}) });
        appendEvent(wsKey, { t: j.verdict === 'ok' ? 'node.completed' : 'node.failed', node: id, verdict: j.verdict });
        changed.push({ node: id, from: before.verdict, to: j.verdict, via: j.via });
      }
      if (b.apply === true && changed.length) { try { writeProgress(wsKey); } catch {} }
      return json(200, {
        ok: true, applied: b.apply === true, changed: changed.length, unchanged: skipped.length,
        detail: changed, skipped: skipped.slice(0, 20), downgrades: downgrades.slice(0, 20), downgradeCount: downgrades.length,
        note: b.apply === true ? '已按新判定追加事件（历史事件保留，可审计）' : '这是预演（未写入）；确认后带 {"apply": true} 再调',
      });
    }

    if (req.method === 'POST' && u.pathname === '/api/external-exit') {
      // 外部进程退出（python-manager 检测到的手动启动任务）：合成虚拟节点走同一条
      // finishNode 流水线（worker 总结 + QQ 推送 + 账本），不占用 plan.md
      const b = await readBody(req);
      if (isQuestPid(b.pid)) return json(200, { ok: true, skipped: 'quest-pid', node: null }); // 自己的作业已直接通知
      if (!b.cwd || !b.script) return json(400, { ok: false, error: '缺少 cwd/script' });
      const wsKey2 = wsKeyOf(b.cwd);
      const node = {
        id: `ext-${String(b.script).slice(0, 50)}`,
        cwd: b.cwd,
        command: String(b.cmd || b.script).slice(0, 300),
        quiet: false,
        handoff: '外部手动启动的任务（未经 quest 派发，无预写交接上下文）。结合日志尾部自行判断这是什么类型的任务。',
      };
      const verdictMap = { ok: 'ok', suspect: 'crashed', 'no-output': 'suspect' };
      const verdict = verdictMap[b.verdict] || 'suspect';
      appendEvent(wsKey2, { t: 'node.exited', node: node.id, code: b.exitCode ?? 0, runSec: b.runSeconds });
      appendEvent(wsKey2, { t: 'node.judged', node: node.id, verdict, via: `external/${b.via || b.verdict}`, file: b.file || undefined });
      finishNode(wsKey2, node, { verdict, via: `external/${b.via || b.verdict}`, logFile: b.file || '' }, b.exitCode ?? 0, b.runSeconds || 0).catch(() => {});
      return json(200, { ok: true, node: node.id });
    }
    if (req.method === 'GET' && u.pathname === '/api/events') {
      const since = u.searchParams.get('since');
      const wait = Math.min(30, Number(u.searchParams.get('wait')) || 0);
      const idx = since ? events.findIndex((e) => e.at > since) : 0;
      let out = idx >= 0 ? events.slice(idx) : [];
      if (!out.length && wait > 0) {
        await new Promise((r) => { eventWaiters.push(r); setTimeout(r, wait * 1000); });
        const idx2 = since ? events.findIndex((e) => e.at > since) : 0;
        out = idx2 >= 0 ? events.slice(idx2) : [];
      }
      return json(200, { events: out.slice(-100) });
    }
    json(404, { error: 'not found' });
  } catch (e) {
    json(500, { error: String(e?.message || e) });
  }
});

const readBody = (req) => new Promise((resolve, reject) => {
  let d = '';
  req.on('data', (c) => { d += c; if (d.length > 1024 * 1024) req.destroy(); });
  req.on('end', () => { try { resolve(d ? JSON.parse(d) : {}); } catch (e) { reject(e); } });
  req.on('error', reject);
});

// 2026-11-20 治僵尸实例：autostart 误拉重复实例时 EADDRINUSE 走全局 uncaughtException
// 被"已拦截，服务继续"——绑口失败的实例没有监听器却可能带着顶层定时器赖着不死。
// 绑口失败 = 本实例无意义，干净退出（真实例在别的进程里）。
server.on('error', (e) => {
  if (e?.code === 'EADDRINUSE') {
    log(`端口 ${CFG.port || 3110} 已被占用（已有实例在跑），本实例退出。`);
    process.exit(0);
  }
  log('server error（已拦截，服务继续）:', String(e?.stack || e).slice(0, 300));
});

server.listen(CFG.port || 3110, '127.0.0.1', () => {
  log(`quest 服务就绪 http://127.0.0.1:${CFG.port || 3110}（token: ${QUEST_TOKEN.slice(0, 6)}…）`);
  log(`worker 目标: ${CFG.dshBaseUrl}${CFG.workersEnabled === false ? '（worker 已禁用）' : ''}`);
  try { log('通知出口:', notifyKind(CFG)); } catch {}
  try { const _b = describeBackends(CFG); log(`后端: worker=${_b.workerBackend} fixer=${_b.fixerBackend}${_b.notes.length ? ' · ' + _b.notes.join('；') : ''}`); } catch {}
  // 启动对账（2026-09-09 改版）：running 节点 = quest 重启前的活作业。
  // 句柄直挂后子进程不再随 quest 死亡：PID 存活（且命令行指纹匹配）→ 再认领接管；
  // 已消失 → 按产物/关键词证据落终态。两者都比"一律标 cancelled"保数据。
  try {
    for (const dir of fs.readdirSync(HOMEOverride, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      const wsKey = dir.name;
      let state;
      try { state = buildState(wsKey); } catch { continue; }
      if (!state.plan) continue;
      const plan = parsePlan(state.plan);
      // 2026-09-10 修复：对账要覆盖「账本节点 ∪ plan 节点」——快速单发（quest_run）只进账本
      // 不写 plan.md 的 node 段，只遍历 plan.nodes 会漏掉它们 → quest 重启即成幽灵 running。
      const planById = new Map(plan.nodes.map((n) => [n.id, n]));
      const ids = new Set([...Object.keys(state.nodes), ...planById.keys()]);
      for (const id of ids) {
        const n = state.nodes[id];
        if (n?.status !== 'running') continue;
        // 2026-09-22 修（piml 幽灵 mu6akfu5 复盘）：无 pid 的 running 节点以前被 continue 跳过——
        // 派发记录不完整（只有 gate/plan.created 事件）或 pid 字段丢失时，节点会在账本里永久挂
        // running：对账不管它、/api/cancel 的 fallback 只留痕不翻终态、sweep 反复写 cancel.fallback
        // 也没用（4 天幽灵实测）。现在直接按幽灵安葬：标 cancelled + 写明依据，账本可审计。
        if (!n.pid) {
          appendEvent(wsKey, { t: 'node.cancelled', node: id, reason: '重启对账：running 但无 pid（派发记录不完整的幽灵），按无进程处理安葬' });
          log(`reconcile: 幽灵安葬 ${wsKey} ${id}（running 无 pid）`);
          continue;
        }
        const node = planById.get(id) ?? {
          // 账本独有的快速单发节点：**车道/命令/预期时长从账本恢复**（buildState 读 quick.dispatched）。
          // 以前这里硬编码 shell:'windows' —— WSL 车道的快速单发在重启后会被当 Windows 处理，
          // 去 Windows 侧找 pid 必然找不到 → 明明还在跑的 WSL 任务判成"进程已消失"（假失败）。
          id, command: n?.command || '', cwd: n?.cwd || plan.meta?.workspace || '',
          expectMinutes: n?.expectMinutes ?? 30, timeoutSeconds: 0,
          shell: n?.shell === 'wsl' ? 'wsl' : 'windows',
          // 2026-12-03 修：重启再认领的 quick 节点不能硬编码 quiet:true，否则结束后会静默吞掉
          // 派发者的成功回执（maybeNotifyReceipt）与失败上报（maybeNotifyFailure）；QQ 侧静音由 nodeEvents 独立控制。
          quiet: false, autoFix: false, fixBudget: 0, when: '', after: [],
          watchRules: [], maxLogMB: 0, pushImages: 0, noCheckpoint: true, handoff: '',
          success: n?.success || '',
        };
        adoptOrphan(wsKey, node, n).catch((e) => log('再认领失败:', wsKey, id, e?.message));
      }
    }
  } catch {}
});
