// session-export.mjs —— 翻页导出：旧会话解压 → 提取对话 → 修剪 → 写 markdown
// AI 可 grep 搜索的"冷存储"；工具输出修剪为头 2000 + 尾 500 字符，思考过程只留 500 字符。
//
// 2026-12-02 重写。此前对中文路径的工作区导出恒为空（最近几次翻页留下的 archive/flip-*.md 只有 300 字节），
// 四个原因：① 项目目录名没做字符编码（中文路径工作区算出来的目录名不存在）；② 还在读旧文件名
// session.jsonl.zstd（现行格式是 session.v4.jsonl.zstd）；③ 只解第一帧（现行格式一个事件一帧）；
// ④ 工具结果的字段结构变了。另外补两条边界：跳过 quest 自建的收尾/修复会话（内容只是节点交接+总结，
// 账本与 plan.md 里都有），并设体量预算——会话日志总量已到 2.4 GB（压缩后），全量解压要十几分钟。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { StringDecoder } from 'node:string_decoder';
import { SESSION_LOG_FILES, dirNameOfKey } from './lib/session-index.mjs';

let zstdPromise = null;
const loadZstd = () => (zstdPromise ||= import('fzstd'));

export function wsKeyOf(ws) {
  return String(ws || '').replace(/\\/g, '/').replace(/\/+$/, '').replace(/[:/]/g, (c) => (c === ':' ? '' : '-'));
}

// 导出时要的事件类型（行首就是 "type":"…"，先看行首再决定要不要 JSON.parse——省掉七成以上的解析）
const WANTED = new Set(['session', 'session/title', 'user/message', 'assistant/message', 'tool/call', 'tool/result']);
const SLICE_BYTES = 256 * 1024;   // 每片输入解完就让出一次事件循环（quest 服务在导出期间仍要应答工具调用）

/** 逐事件读一份会话日志（zstd，一帧一个 JSON 事件，新旧格式都适用）。
 *  输入按 256 KB 分片喂给流式解压器，每片之间 await 一次，不长时间占住事件循环。 */
export async function* sessionEvents(file) {
  const fzstd = await loadZstd();
  const raw = await fs.promises.readFile(file);
  const sd = new StringDecoder('utf8');
  let pending = '';
  let queue = [];
  const dec = new fzstd.Decompress((chunk) => {
    pending += sd.write(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
    const lines = pending.split('\n');
    pending = lines.pop();
    for (const l of lines) if (l) queue.push(l);
  });
  const emit = function* () {
    for (const l of queue) {
      const head = l.slice(0, 60);
      let wanted = false;
      for (const t of WANTED) { if (head.includes(`"type":"${t}"`)) { wanted = true; break; } }
      if (!wanted) continue;
      let o;
      try { o = JSON.parse(l); } catch { continue; }
      if (o) yield o;
    }
  };
  try {
    for (let off = 0; off < raw.length; off += SLICE_BYTES) {
      dec.push(raw.subarray(off, Math.min(raw.length, off + SLICE_BYTES)), off + SLICE_BYTES >= raw.length);
      yield* emit();
      queue = [];
      if (off + SLICE_BYTES < raw.length) await new Promise((r) => setImmediate(r));
    }
    const tail = pending + sd.end();
    if (queue.length || tail) { if (tail) queue.push(tail); yield* emit(); queue = []; }
  } finally {
    try { dec.close(); } catch {}
  }
}

const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}\n…（已截断，原文 ${s.length} 字符）` : s);

/** 把一个会话的事件渲染成 markdown 片段。返回 { block, messages }。 */
export function renderSession(item, events) {
  const id = String(item.sessionId || '');
  // 头帧的字段在事件顶层（没有 data 包一层）
  const head = events.find((e) => e.type === 'session') || {};
  const createdAt = head.data?.createdAt ?? head.createdAt;
  let title = '';
  for (const e of events) if (e.type === 'session/title' && e.data?.title) title = String(e.data.title);
  const fmt = (ms) => (ms ? new Date(ms).toISOString().slice(0, 16).replace('T', ' ') : '?');
  const out = [`\n---\n## 会话 ${id.slice(0, 16)}…${title ? `「${title.slice(0, 60)}」` : ''}（建于 ${fmt(createdAt)}，最后更新 ${fmt(item.updatedAt)}）\n`];
  let messages = 0;
  for (const ev of events) {
    const d = ev.data || {};
    if (ev.type === 'user/message') {
      const kind = String(d.source?.kind || 'user');
      // 指令快照 / 运行时上下文 / 重复工具提醒：是注入给模型的材料，不是对话
      if (kind === 'agent-instructions' || kind === 'runtime-context' || kind === 'repeat-tool-reminder') continue;
      const txt = (d.content || []).filter((c) => c.type === 'text').map((c) => c.text || '').join('\n');
      if (!txt.trim()) continue;
      out.push(`\n### ${kind === 'user-approval' ? '✅ 审批' : '👤 用户'}\n\n${txt}\n`);
      messages++;
    } else if (ev.type === 'assistant/message') {
      const content = d.message?.content || [];
      const reasoning = content.filter((c) => c.type === 'reasoning').map((c) => c.text || '').join('\n');
      const reply = content.filter((c) => c.type === 'text').map((c) => c.text || '').join('\n');
      if (reasoning.trim()) out.push(`\n<details><summary>思考过程</summary>\n\n${reasoning.length > 500 ? `${reasoning.slice(0, 500)}\n…（已截断）` : reasoning}\n\n</details>\n`);
      if (reply.trim()) { out.push(`\n### 🤖 AI\n\n${reply}\n`); messages++; }
    } else if (ev.type === 'tool/call') {
      const args = typeof d.arguments === 'string' ? d.arguments : JSON.stringify(d.arguments ?? d.input ?? {});
      out.push(`\n**🔧 ${d.name || 'tool'}** ${String(args).slice(0, 200)}`);
    } else if (ev.type === 'tool/result') {
      for (const p of d.message?.content || []) {
        // 现行格式：content 里直接是 {type:'text', text}；旧格式再嵌一层 content
        const texts = p.type === 'text' ? [p.text || ''] : (p.content || []).filter((c) => c.type === 'text').map((c) => c.text || '');
        const t = texts.join('\n');
        if (!t.trim()) continue;
        out.push(`\n\`\`\`\n${t.length <= 2500 ? t : `${t.slice(0, 2000)}\n…（中间截断，原文 ${t.length} 字符）\n${t.slice(-500)}`}\n\`\`\``);
      }
    }
  }
  return { block: out.join('\n'), messages };
}

/** 找到一个会话的日志文件。item.dshDir 是索引给出的项目目录名；没有就按工作区路径算候选。 */
function findSessionFile(sessionsRoot, item, fallbackDirs) {
  const id = String(item.sessionId || '');
  const dirs = item.dshDir ? [item.dshDir] : fallbackDirs;
  for (const d of dirs) {
    for (const f of SESSION_LOG_FILES) {
      const p = path.join(sessionsRoot, d, id, f);
      try { return { file: p, size: fs.statSync(p).size }; } catch {}
    }
  }
  return null;
}

/**
 * 导出一个工作区的会话为 markdown。
 * items：[{sessionId, updatedAt?, dshDir?, sizeBytes?}]（建议按最后更新时间倒序，即索引的顺序）。
 * opts：{ wsKeyOf, sessionsRoot, outFile?, skip?: Set<sessionId>, maxMB?（默认 200，0=不限）, maxMs?（默认 240000） }
 * 第三个参数也可以直接传 wsKeyOf 函数（兼容旧调用）。
 */
export async function exportSessionArchive(workspacePath, items, opts = {}) {
  const o = typeof opts === 'function' ? { wsKeyOf: opts } : (opts || {});
  const wsKeyFn = o.wsKeyOf || wsKeyOf;
  const sessionsRoot = o.sessionsRoot || path.join(os.homedir(), '.dsh', 'sessions');
  const list = Array.isArray(items) ? items : [];
  const skip = o.skip instanceof Set ? o.skip : null;
  const maxBytes = Number.isFinite(Number(o.maxMB)) && Number(o.maxMB) >= 0 ? Number(o.maxMB) * 1048576 : 200 * 1048576;
  const maxMs = Number(o.maxMs) > 0 ? Number(o.maxMs) : 240000;
  const t0 = Date.now();

  // 第一遍只看体量，定下导哪些：从最新的会话往旧走，装得下就装
  const picked = [];
  const dropped = { quest: 0, budget: [], unreadable: 0 };
  let used = 0;
  for (const item of list) {
    const sid = String(item.sessionId || '');
    if (skip?.has(sid)) { dropped.quest++; continue; }
    const found = item.sizeBytes > 0 ? { size: Number(item.sizeBytes) } : findSessionFile(sessionsRoot, item, fallbackDirsOf(wsKeyFn, workspacePath));
    if (!found) { dropped.unreadable++; continue; }
    if (maxBytes && used + found.size > maxBytes) { dropped.budget.push(sid); continue; }
    picked.push({ item, size: found.size });
    used += found.size;
  }
  picked.sort((a, b) => Number(a.item.updatedAt || 0) - Number(b.item.updatedAt || 0));   // 文件里按时间正序（旧→新），读起来有上下文

  const archiveDir = path.join(workspacePath, 'archive');
  try { fs.mkdirSync(archiveDir, { recursive: true }); } catch {}
  const stamp = new Date().toISOString().slice(0, 10);
  let outFile = o.outFile || path.join(archiveDir, `flip-${stamp}.md`);
  for (let n = 2; !o.outFile && fs.existsSync(outFile); n++) outFile = path.join(archiveDir, `flip-${stamp}-${n}.md`);   // 同一天再翻页不覆盖上一次的归档
  const fh = fs.openSync(outFile, 'w');
  let totalMsgs = 0;
  let exported = 0;
  let timedOut = false;
  try {
    const write = (s) => { let buf = Buffer.from(s, 'utf8'); while (buf.length) buf = buf.subarray(fs.writeSync(fh, buf)); };
    write([
      `# 会话归档 ${new Date().toISOString()}`,
      `> 工作区: ${workspacePath}`,
      `> 本文件由 quest 翻页时自动导出：翻页前的对话原文（工具输出修剪为头 2000 + 尾 500 字符，思考过程只留 500 字符）。`,
      `> AI 可用 grep 搜索此文件查历史细节。`,
      `> 范围：该工作区 ${list.length} 个会话，本次导出 ${picked.length} 个（最后更新时间从 ${picked.length ? new Date(picked[0].item.updatedAt || 0).toISOString().slice(0, 10) : '-'} 到 ${picked.length ? new Date(picked[picked.length - 1].item.updatedAt || 0).toISOString().slice(0, 10) : '-'}）；` +
        `跳过 quest 自建的收尾/修复会话 ${dropped.quest} 个（内容是节点交接与总结，见 plan.md 与账本）` +
        (dropped.budget.length ? `；${dropped.budget.length} 个会话因超出体量预算（${Math.round(maxBytes / 1048576)} MB）未导出` : '') +
        (dropped.unreadable ? `；${dropped.unreadable} 个会话读不到日志` : '') + '。',
      ``,
    ].join('\n'));
    for (const { item } of picked) {
      if (Date.now() - t0 > maxMs) { timedOut = true; break; }
      const found = findSessionFile(sessionsRoot, item, fallbackDirsOf(wsKeyFn, workspacePath));
      if (!found) { dropped.unreadable++; continue; }
      const events = [];
      for await (const ev of sessionEvents(found.file)) events.push(ev);
      const { block, messages } = renderSession(item, events);
      write(block);
      totalMsgs += messages;
      exported++;
      if (typeof o.onProgress === 'function') { try { o.onProgress({ done: exported, total: picked.length, sessionId: item.sessionId, bytes: found.size, elapsedMs: Date.now() - t0 }); } catch {} }
    }
    write(`\n---\n> 导出完成：${totalMsgs} 条消息，${exported} 个会话${timedOut ? `（超过 ${Math.round(maxMs / 1000)} 秒时限，其余未导出）` : ''}。耗时 ${Math.round((Date.now() - t0) / 1000)} 秒。\n`);
  } finally { fs.closeSync(fh); }
  const size = fs.statSync(outFile).size;
  return {
    file: outFile, messages: totalMsgs, sessions: exported, sizeMB: Math.round(size / 1048576 * 10) / 10,
    total: list.length, skippedQuest: dropped.quest, skippedBudget: dropped.budget.length, unreadable: dropped.unreadable,
    elapsedSec: Math.round((Date.now() - t0) / 1000), truncated: timedOut || dropped.budget.length > 0,
  };
}

function fallbackDirsOf(wsKeyFn, workspacePath) {
  const k = wsKeyFn(workspacePath);
  return [dirNameOfKey(k), dirNameOfKey(k + '-')];
}
