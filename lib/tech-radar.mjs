// lib/tech-radar.mjs —— 全盘工作区「研究方向 × 技术栈」交叉量化图谱引擎（只读账本，零外部依赖）
// 通用规则：自动识别所有工作区账本、合并父子目录；支持可选 <questsRoot>/tech-radar-domains.json 自定义归并别名。
import fs from 'node:fs';
import path from 'node:path';

export const TECH_RULES = [
  { id: 'pytorch_dl', name: '深度学习(PyTorch/CRNN/Att)', short: '深度网络', re: /\b(?:torch|pytorch|cuda|gpu|crnn|cnn|resnet|gru|lstm|transformer|attention|delta_net|neural|train\w*\.py|\.pt\b|\.pth\b|\.ckpt\b|epoch)/i },
  { id: 'rl_ctrl', name: '强化学习/模仿/MPC控制', short: 'RL/MPC', re: /\b(?:ppo|sac|ddpg|td3|dqn|rl_|_rl\b|rl后训练|bc改进|bcv\d|behavior.?clon|mpc_portfolio|mpc\b|policy|reward|rollout|gym|trade_env|actor|critic)/i },
  { id: 'gnn_graph', name: '图神经网络/引文网络(GAT/PyG)', short: '图网络', re: /\b(?:gat\b|pyg\b|torch_geometric|gnn\b|v8_gat|ref_edges|citation|hop_vs_points|graph_conv|message_pass)/i },
  { id: 'physics_surrogate', name: '物理代理/PIML/模态求解', short: '物理代理', re: /\b(?:piml|pinn|surrogate|modal|coupledmodal|kl_|local_op|scattering|stiffness|ridge|hysteresis|inv\.py|逆设计|真值库|散射矩阵)/i },
  { id: 'fem_cae', name: '有限元/多物理场(Abaqus/COMSOL)', short: 'FEM/CAE', re: /\b(?:abaqus|comsol|fem|fem2d|full-fem|\.odb\b|\.inp\b|\.mph\b|mesh|helmholtz|acoustic|duct|流场|声场)/i },
  { id: 'cad_geom', name: '参数化CAD/几何建模(Creo)', short: 'CAD/Creo', re: /\b(?:creo|creoson|cad_|run_cad|cadquery|\.step\b|\.stp\b|\.stl\b|rib_|plate|台架|舵机|servo)/i },
  { id: 'audio_dsp', name: '音频信号/谐波/音源分离', short: '音频DSP', re: /\b(?:librosa|spleeter|demucs|stft|mfcc|onset|pitch|harm_table|bass|drums|guitar|midi|\.mid\b|\.wav\b|\.flac\b|ts808|sampler|sep_|vocal|扒谱)/i },
  { id: 'opt_ea', name: '进化/扫参/数值优化', short: '优化/扫参', re: /\b(?:sweep|optuna|nsga|genetic|ea\b|grid_search|scipy\.optimize|pareto|bayesian|hyperparam|调参|扫参)/i },
  { id: 'quant_ts', name: '时序金融/量化回测/风控', short: '量化/时序', re: /\b(?:walk-forward|walk_forward|embargo|sharpe|drawdown|portfolio|run_spread|xs_lowfreq|buy_hold|econ_check|paper_track|backtest|trade_env|回测)/i },
  { id: 'eval_gate', name: '防泄露验证/审计/回归守门', short: '验证/审计', re: /\b(?:verify|audit|holdout|oos\b|cross.?val|regress|smoke|qc_truth|benchmark|bench_|caliber|对账|复核|冒烟|守门|回归)/i },
  { id: 'lit_nlp', name: '文献计量/LLM文本挖掘', short: '文献/LLM', re: /\b(?:openalex|wos_|crossref|arxiv|doi\b|bib|glm_text|llm|prompt|topic|survey|lit_|参考文献|引文|摘要)/i },
  { id: 'doc_pub', name: '学术排版/文档自动化(TeX/Docx)', short: '论文/排版', re: /\b(?:xelatex|pdflatex|latex|tikz|docx|libreoffice|soffice|pptagent|pptx|\.tex\b|make_paper|handout|海报|开题报告|毕业论文)/i },
  { id: 'viz_web', name: '交互可视化/图表渲染(HTML/SVG)', short: '可视化', re: /\b(?:matplotlib|plotly|svg|playwright|screenshot|shot\d|render|html|dashboard|frontend|画图|出图|渲染)/i },
  { id: 'agent_mcp', name: 'MCP/多Agent编排/Node工程', short: 'Agent/MCP', re: /\b(?:mcp|quest|send_to_dsh|session|spawn|worker|fixer|\.mjs\b|node\.exe|wsl|powershell|index\.mjs)/i },
];

const normPath = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

function pathFromWsKey(wsKey) {
  const m = String(wsKey || '').match(/^([A-Za-z])(?:-(.*))?$/);
  if (m && !wsKey.startsWith('-')) return normPath(m[1] + ':/' + (m[2] || '').replace(/-/g, '/'));
  return normPath('/' + String(wsKey || '').replace(/^-+/, '').replace(/-/g, '/'));
}

function isoWeek(dayStr) {
  const d = new Date(dayStr + 'T00:00:00Z');
  if (Number.isNaN(d.getTime())) return '';
  const dow = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - dow);
  return d.toISOString().slice(0, 10);
}

function loadCustomDomainRules(questsRoot) {
  const f = path.join(questsRoot, 'tech-radar-domains.json');
  if (!fs.existsSync(f)) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((r) => r && r.id && r.name && r.pattern)
      .map((r) => ({ id: String(r.id), name: String(r.name), re: new RegExp(r.pattern, 'i') }));
  } catch { return []; }
}

const cacheByRoot = new Map();

/**
 * 构建全盘科研方向 × 技术栈交叉量化模型（带 120s 内存缓存）。
 * @param {string} questsRoot ~/.dsh/quests 目录
 * @param {{ refresh?: boolean, ttlMs?: number, maxDomains?: number }} [opts]
 */
export function buildTechRadar(questsRoot, opts = {}) {
  const ttlMs = Number.isFinite(opts.ttlMs) ? opts.ttlMs : 120_000;
  const maxDomains = Number.isFinite(opts.maxDomains) ? opts.maxDomains : 10;
  const cached = cacheByRoot.get(questsRoot);
  if (!opts.refresh && cached && Date.now() - cached.at < ttlMs) {
    return { ...cached.data, cached: true };
  }

  const t0 = Date.now();
  const customRules = loadCustomDomainRules(questsRoot);
  let dirNames = [];
  try { dirNames = fs.readdirSync(questsRoot); } catch { dirNames = []; }

  // 1) 扫描每个有效工作区的基础信息与节点聚合
  const wsList = [];
  for (const d of dirNames) {
    const lp = path.join(questsRoot, d, 'ledger.jsonl');
    let st;
    try { st = fs.statSync(lp); } catch { continue; }
    if (!st.isFile() || st.size < 200) continue;

    let wsPath = '';
    const pp = path.join(questsRoot, d, 'plan.md');
    try {
      if (fs.existsSync(pp)) {
        const m = fs.readFileSync(pp, 'utf8').match(/^workspace:\s*(.+)$/m);
        if (m) wsPath = m[1].trim();
      }
    } catch {}

    const nodes = new Map();
    try {
      const lines = fs.readFileSync(lp, 'utf8').split('\n');
      for (const line of lines) {
        if (!line || !line.includes('"node"')) continue;
        let e; try { e = JSON.parse(line); } catch { continue; }
        if (!e.node) continue;
        let n = nodes.get(e.node);
        if (!n) {
          n = { id: e.node, cmd: '', sum: '', at: '', ok: false, sec: 0 };
          nodes.set(e.node, n);
        }
        if (e.command) n.cmd = String(e.command);
        if (e.summary && String(e.summary).length > n.sum.length) n.sum = String(e.summary);
        if (e.at && (!n.at || e.at < n.at)) n.at = e.at;
        if (e.t === 'node.completed' || (e.t === 'node.rejudged' && e.to === 'ok') || e.verdict === 'ok') n.ok = true;
        if (e.runSec > 0 && e.runSec < 86400) n.sec = Number(e.runSec);
      }
    } catch { continue; }

    if (nodes.size < 3) continue;
    const norm = wsPath ? normPath(wsPath) : pathFromWsKey(d);
    const baseName = (wsPath || d).replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop() || d;
    if (/^(?:temp|tmp)$/i.test(baseName) && nodes.size < 30 && !customRules.some((r) => r.re.test(d + ' ' + wsPath))) continue;
    wsList.push({ wsKey: d, wsPath, norm, baseName, nodes });
  }

  // 2) 自动父子目录归并（仅当未命中自定义规则时，避免把独立大目录误吞）
  for (const w of wsList) {
    const custom = customRules.find((r) => r.re.test(w.wsKey + ' ' + w.wsPath));
    if (custom) { w.domId = custom.id; w.domName = custom.name; continue; }
    const parent = wsList
      .filter((p) => p !== w && p.nodes.size >= w.nodes.size && w.norm.startsWith(p.norm + '/'))
      .sort((a, b) => b.norm.length - a.norm.length)[0];
    if (parent) {
      w.parentNorm = parent.norm;
      w.parentName = parent.baseName;
    }
  }
  // 把指向父目录的节点合并到父目录对应的 domId
  for (const w of wsList) {
    if (w.domId) continue;
    if (w.parentNorm) {
      const p = wsList.find((x) => x.norm === w.parentNorm);
      w.domId = p?.domId || ('ws:' + w.parentNorm);
      w.domName = p?.domName || w.parentName;
    } else {
      w.domId = 'ws:' + w.norm;
      w.domName = w.baseName;
    }
  }

  // 3) 聚合到方向桶（超出 maxDomains 的小尾巴合并为“其他工作区”）
  const rawDom = new Map();
  for (const w of wsList) {
    let dom = rawDom.get(w.domId);
    if (!dom) {
      dom = { id: w.domId, name: w.domName, workspaces: new Set(), nodes: 0, ok: 0, sec: 0, techHits: new Array(TECH_RULES.length).fill(0), firstDay: '', lastDay: '', rawNodes: [] };
      rawDom.set(w.domId, dom);
    }
    dom.workspaces.add(w.wsKey);
    for (const n of w.nodes.values()) dom.rawNodes.push(n);
  }
  const rankedDom = [...rawDom.values()].sort((a, b) => b.rawNodes.length - a.rawNodes.length);
  const kept = rankedDom.slice(0, maxDomains);
  const rest = rankedDom.slice(maxDomains);
  if (rest.length) {
    const oth = { id: '_other', name: `其他工作区(${rest.length})`, workspaces: new Set(), nodes: 0, ok: 0, sec: 0, techHits: new Array(TECH_RULES.length).fill(0), firstDay: '', lastDay: '', rawNodes: [] };
    for (const r of rest) {
      for (const k of r.workspaces) oth.workspaces.add(k);
      for (const n of r.rawNodes) oth.rawNodes.push(n);
    }
    if (oth.rawNodes.length >= 5) kept.push(oth);
  }

  // 4) 扫描技术命中与每周节奏
  const weekMap = new Map();
  let wsUsed = 0;
  for (const dom of kept) {
    wsUsed += dom.workspaces.size;
    for (const n of dom.rawNodes) {
      dom.nodes++;
      if (n.ok) dom.ok++;
      dom.sec += n.sec;
      const day = n.at ? n.at.slice(0, 10) : '';
      if (day) {
        if (!dom.firstDay || day < dom.firstDay) dom.firstDay = day;
        if (!dom.lastDay || day > dom.lastDay) dom.lastDay = day;
        const wk = isoWeek(day);
        if (wk) {
          let w = weekMap.get(wk);
          if (!w) { w = { week: wk, total: 0, byDomain: {} }; weekMap.set(wk, w); }
          w.total++;
          w.byDomain[dom.id] = (w.byDomain[dom.id] || 0) + 1;
        }
      }
      const blob = `${n.id} ${n.cmd} ${n.sum.slice(0, 500)}`;
      for (let ti = 0; ti < TECH_RULES.length; ti++) {
        if (TECH_RULES[ti].re.test(blob)) dom.techHits[ti]++;
      }
    }
  }

  const domains = kept.filter((d) => d.nodes > 0).sort((a, b) => b.nodes - a.nodes);

  // 5) 桥梁分：覆盖方向数 × 跨方向归一化熵 × ln(1+命中数)
  const techs = TECH_RULES.map((tr, ti) => {
    const dist = domains.map((d) => ({ dom: d, cnt: d.techHits[ti], ratio: d.nodes ? d.techHits[ti] / d.nodes : 0 }));
    const active = dist.filter((x) => x.cnt >= 3 || (x.cnt >= 2 && x.ratio >= 0.03));
    const total = dist.reduce((a, x) => a + x.cnt, 0);
    const sumR = active.reduce((a, x) => a + x.ratio, 0) || 1;
    let H = 0;
    for (const x of active) {
      const p = x.ratio / sumR;
      if (p > 0) H -= p * Math.log2(p);
    }
    const normH = active.length > 1 && domains.length > 1 ? H / Math.log2(domains.length) : 0;
    const bridgeScore = active.length * (0.25 + normH) * Math.log(1 + total);
    const topDomains = [...active].sort((a, b) => b.cnt - a.cnt).slice(0, 3).map((x) => `${x.dom.name.slice(0, 9)}(${x.cnt})`);
    return {
      idx: ti, id: tr.id, name: tr.name, short: tr.short,
      total, domainCount: active.length, entropy: Math.round(normH * 100) / 100,
      bridgeScore: Math.round(bridgeScore * 10) / 10,
      topDomains,
    };
  }).filter((t) => t.total > 0).sort((a, b) => b.bridgeScore - a.bridgeScore);

  const matrix = domains.map((d) => techs.map((t) => d.techHits[t.idx]));

  // 6) 方向两两 TF-IDF 加权余弦相似度
  const domVecs = domains.map((d) => techs.map((t) => {
    const tf = d.nodes ? d.techHits[t.idx] / d.nodes : 0;
    const idf = Math.log(1 + domains.length / (1 + t.domainCount));
    return tf * (0.5 + idf);
  }));
  const domainPairs = [];
  for (let i = 0; i < domains.length; i++) {
    for (let j = i + 1; j < domains.length; j++) {
      let dot = 0, na = 0, nb = 0;
      const shared = [];
      for (let k = 0; k < techs.length; k++) {
        const va = domVecs[i][k], vb = domVecs[j][k];
        dot += va * vb; na += va * va; nb += vb * vb;
        if (matrix[i][k] >= 3 && matrix[j][k] >= 3) {
          shared.push({ name: techs[k].short, score: Math.min(matrix[i][k] / domains[i].nodes, matrix[j][k] / domains[j].nodes) });
        }
      }
      const sim = (na && nb) ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
      shared.sort((a, b) => b.score - a.score);
      domainPairs.push({
        a: domains[i].id, b: domains[j].id,
        aName: domains[i].name, bName: domains[j].name,
        sim: Math.round(sim * 1000) / 1000,
        shared: shared.slice(0, 4).map((x) => x.name),
      });
    }
  }
  domainPairs.sort((a, b) => b.sim - a.sim);

  const outDomains = domains.map((d, di) => ({
    id: d.id, name: d.name, nodes: d.nodes, workspaces: d.workspaces.size,
    okRate: d.nodes ? d.ok / d.nodes : 0,
    hours: Math.round(d.sec / 360) / 10,
    span: `${d.firstDay}~${d.lastDay}`,
    topTechs: techs
      .map((t, ti) => ({ s: t.short, c: matrix[di][ti] }))
      .filter((x) => x.c > 0)
      .sort((a, b) => b.c - a.c)
      .slice(0, 4)
      .map((x) => `${x.s}(${x.c})`),
  }));

  const weeks = [...weekMap.values()].sort((a, b) => a.week.localeCompare(b.week));
  const totalNodes = domains.reduce((a, d) => a + d.nodes, 0);
  const totalOk = domains.reduce((a, d) => a + d.ok, 0);
  const totalSec = domains.reduce((a, d) => a + d.sec, 0);
  const allDays = domains.flatMap((d) => [d.firstDay, d.lastDay]).filter(Boolean).sort();

  const data = {
    ok: true,
    cached: false,
    buildMs: Date.now() - t0,
    meta: {
      workspaceCount: wsUsed,
      totalNodes,
      totalHours: Math.round(totalSec / 360) / 10,
      okRate: totalNodes ? Math.round(totalOk / totalNodes * 1000) / 10 : 0,
      bridgeTechCount: techs.filter((t) => t.domainCount >= 3).length,
      span: allDays.length ? `${allDays[0]} ~ ${allDays[allDays.length - 1]}` : '-',
      generatedAt: new Date().toISOString().slice(0, 16).replace('T', ' '),
    },
    domains: outDomains,
    techs: techs.map(({ idx, ...rest }) => rest),
    matrix,
    domainPairs,
    weeks,
  };
  cacheByRoot.set(questsRoot, { at: Date.now(), data });
  return data;
}
