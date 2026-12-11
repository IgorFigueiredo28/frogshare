// Summary of a measurement run by tests/medir-captura.ps1: per capture, the game's FPS (PresentMon), its
// cost against the game alone, and what the stream sent. Usage: node tests/medir-captura-analise.js <folder>
// Writes relatorio.md in the folder and prints it.
const fs = require('fs');
const path = require('path');
const dir = process.argv[2];
if (!dir || !fs.existsSync(path.join(dir, 'manifesto.jsonl'))) {
  console.error('Uso: node tests/medir-captura-analise.js <pasta com manifesto.jsonl>');
  process.exit(1);
}
const lines = (file) => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l)) : [];
const runs = lines(path.join(dir, 'manifesto.jsonl'));

function parseCsv(text) {
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line) continue;
    const out = [];
    let cur = '', q = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (q) { if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch; }
      else if (ch === '"') q = true; else if (ch === ',') { out.push(cur); cur = ''; } else cur += ch;
    }
    out.push(cur);
    rows.push(out);
  }
  return rows;
}
const col = (header, names) => { const low = header.map(h => h.trim().toLowerCase()); for (const n of names) { const i = low.indexOf(n.toLowerCase()); if (i >= 0) return i; } return -1; };
const pct = (arr, p) => { const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };

// The game's frame times (the swap chain with the most frames, if it has several)
function presentmon(file) {
  if (!file || !fs.existsSync(file)) return null;
  const rows = parseCsv(fs.readFileSync(file, 'utf8'));
  if (rows.length < 2) return null;
  const h = rows[0];
  const iFt = col(h, ['MsBetweenPresents', 'FrameTime', 'MsBetweenAppStart']);
  const iChain = col(h, ['SwapChainAddress']);
  if (iFt < 0) throw new Error(`${path.basename(file)}: não achei a coluna de tempo de quadro. Cabeçalho: ${h.slice(0, 20).join(',')}`);
  const byChain = new Map();
  for (const r of rows.slice(1)) {
    const v = parseFloat(r[iFt]);
    if (!Number.isFinite(v) || v <= 0) continue;
    const key = iChain >= 0 ? r[iChain] : '';
    if (!byChain.has(key)) byChain.set(key, []);
    byChain.get(key).push(v);
  }
  const ft = [...byChain.values()].sort((a, b) => b.length - a.length)[0];
  if (!ft?.length) return null;
  const total = ft.reduce((a, b) => a + b, 0);
  return { fps: ft.length / (total / 1000), low1: 1000 / pct(ft, 0.99) };
}

// What the stream did in the measured window, from the app's log (cumulative counters → rates)
function stream(file, from, to) {
  const samples = lines(file).filter(s => s.evento === 'amostra' && !s.erro && s.t >= from && s.t <= to);
  const error = lines(file).find(s => s.evento === 'erro');
  if (samples.length < 2) return error ? { erro: error.erro } : null;
  const a = samples[0], b = samples[samples.length - 1];
  const secs = (b.t - a.t) / 1000;
  const rate = (k) => (Number.isFinite(a[k]) && Number.isFinite(b[k]) ? (b[k] - a[k]) / secs : null);
  const cpu = (type) => samples.reduce((sum, s) => sum + (s.cpu?.[type] || 0), 0) / samples.length;
  return {
    captura: b.captura,
    pipe: rate('pipeOut'), enviados: rate('framesSent'), quemAssiste: rate('viewerFrames'),
    enc: b.enc ? `${b.enc}${b.gpu ? ' (placa de vídeo)' : ''}` : '?',
    res: b.w ? `${b.w}x${b.h}` : '?',
    auto30: samples.some(s => s.autoFps),
    cpuApp: ['Browser', 'GPU', 'Tab', 'Utility'].reduce((sum, t) => sum + cpu(t), 0)
  };
}

const NAMES = { S0: 'Jogo sozinho', chromium: 'Captura do Chromium (a de hoje neste PC)', antiga: 'Captura antiga (Windows 10 e 11 antes do 24H2)', direta: 'Captura direta (nova)' };
const bySc = new Map();
for (const r of runs) {
  const pm = presentmon(r.presentmon && path.join(dir, r.presentmon));
  const st = r.log ? stream(path.join(dir, r.log), r.medidoDe, r.medidoAte) : null;
  if (!bySc.has(r.cenario)) bySc.set(r.cenario, []);
  bySc.get(r.cenario).push({ run: r.run, pm, st });
}
const mean = (xs) => { const v = xs.filter(Number.isFinite); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };
const f1 = (v) => (v == null ? '?' : v.toFixed(1));
const f0 = (v) => (v == null ? '?' : Math.round(v).toString());
const base = mean((bySc.get('S0') || []).map(x => x.pm?.fps));

const out = [];
out.push(`# Medição das capturas (${path.basename(dir)})`, '');
out.push('| Cenário | Medições | FPS do jogo | 1% low | Custo para o jogo | FPS da transmissão | Quem assiste recebe | Codificador | Caiu para 30 sozinho? |');
out.push('|---|---|---|---|---|---|---|---|---|');
for (const sc of ['S0', 'antiga', 'chromium', 'direta']) {
  const rs = bySc.get(sc);
  if (!rs) continue;
  const fps = mean(rs.map(x => x.pm?.fps)), low = mean(rs.map(x => x.pm?.low1));
  const cost = base && fps ? `${(100 * (base - fps) / base).toFixed(1)}%` : sc === 'S0' ? '' : '?';
  const st = rs.map(x => x.st).filter(Boolean);
  out.push(`| ${NAMES[sc]} | ${rs.length} | ${f1(fps)} | ${f1(low)} | ${cost} | ${sc === 'S0' ? '' : f0(mean(st.map(s => s.enviados ?? s.pipe)))} | ${sc === 'S0' ? '' : f0(mean(st.map(s => s.quemAssiste)))} | ${sc === 'S0' ? '' : [...new Set(st.map(s => s.enc))].join(', ')} | ${sc === 'S0' ? '' : st.some(s => s.auto30) ? 'sim' : 'não'} |`);
}
out.push('', '## Cada medição', '');
for (const r of runs) {
  const x = bySc.get(r.cenario).find(y => y.run === r.run);
  const parts = [`${r.run}. ${NAMES[r.cenario]}:`];
  parts.push(x.pm ? `jogo ${f1(x.pm.fps)} fps (1% low ${f1(x.pm.low1)})` : (r.ensaio ? 'sem PresentMon (ensaio)' : 'sem arquivo do PresentMon'));
  if (x.st?.erro) parts.push(`ERRO no app: ${x.st.erro}`);
  else if (x.st) parts.push(`transmissão ${f0(x.st.enviados ?? x.st.pipe)} fps, quem assiste ${f0(x.st.quemAssiste)} fps, ${x.st.res}, ${x.st.enc}, CPU do app ${f0(x.st.cpuApp)}% de um núcleo${x.st.auto30 ? ', caiu para 30' : ''}`);
  out.push(parts.join(' '));
}
out.push('', 'O espectador de teste roda neste PC: o custo absoluto inclui ele decodificar a imagem. Compare as capturas entre si.');
if (runs.some(r => r.ensaio)) out.push('', 'Ensaio: as capturas do Chromium são um desenho no lugar da tela, e sem uma captura de verdade o Chromium não diz qual codificador usa ("?"). Na medição com o jogo ele aparece.');
const text = out.join('\n');
fs.writeFileSync(path.join(dir, 'relatorio.md'), text + '\n');
console.log(text);
