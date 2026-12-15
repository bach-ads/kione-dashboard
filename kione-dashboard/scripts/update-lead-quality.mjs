#!/usr/bin/env node
// Lê a planilha "Integração RD cadastro distribuidor - site" (aba "Cadastro - Logica Condicional")
// e gera public/leads-quality.json com contagens AGREGADAS. Nenhum nome, telefone, e-mail ou cidade é gravado.
// Uso:  GOOGLE_SERVICE_ACCOUNT_JSON='{...}' node scripts/update-lead-quality.mjs
// Teste local sem Google:  node scripts/update-lead-quality.mjs --from-json linhas.json   (array de arrays, 1ª linha = cabeçalho)
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const SHEET_ID = process.env.LEADS_SHEET_ID || '1uLit3aU3EaIDtBwqH52rxI_SgYrmDavdP_V3aSDkhwQ';
// Abas lidas (separadas por |). Padrão: formulário original + 2.0 + 3.0. Leads repetidos entre abas (mesmo telefone) são contados uma vez.
const TABS = (process.env.LEADS_TABS || 'Cadastro - Logica Condicional|Cadastro - Logica Condicional 2.0|Cadastro - Logica Condicional 3.0').split('|').map(t => t.trim()).filter(Boolean);
const OUT = process.env.LEADS_OUT_FILE || path.join(dir, '..', 'public', 'leads-quality.json');
const fromIdx = process.argv.indexOf('--from-json');

const b64 = o => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url');
async function googleToken(sa) {
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: 'RS256', typ: 'JWT' });
  const claim = b64({ iss: sa.client_email, scope: 'https://www.googleapis.com/auth/spreadsheets.readonly', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 });
  const sig = crypto.createSign('RSA-SHA256').update(head + '.' + claim).sign(sa.private_key, 'base64url');
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${head}.${claim}.${sig}` }) });
  const j = await r.json(); if (!j.access_token) throw new Error('Token Google: ' + JSON.stringify(j).slice(0, 200));
  return j.access_token;
}
async function readSheets() {
  if (fromIdx > 0) { const j = JSON.parse(fs.readFileSync(process.argv[fromIdx + 1], 'utf8')); return Array.isArray(j) ? [{ tab: 'teste', values: j }] : Object.entries(j).map(([tab, values]) => ({ tab, values })); }
  const raw = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  if (!raw) { console.error('Defina GOOGLE_SERVICE_ACCOUNT_JSON.'); process.exit(1); }
  const tk = await googleToken(JSON.parse(raw));
  const out = [];
  // Descobre os nomes reais das abas (podem ter espaços/caracteres invisíveis diferentes do digitado) e casa pelo nome normalizado
  const mr = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}?fields=sheets.properties.title`, { headers: { authorization: 'Bearer ' + tk } });
  const mj = await mr.json(); if (!mr.ok) throw new Error('Sheets API (lista de abas): ' + JSON.stringify(mj).slice(0, 300));
  const titles = (mj.sheets || []).map(x => x.properties.title);
  const flat = t => String(t).normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[\s\u00a0\u200b]+/g, ' ').trim().toLowerCase();
  for (const want of TABS) {
    const tab = titles.find(t => flat(t) === flat(want));
    if (!tab) { console.log(`::warning::Aba "${want}" não existe mais na planilha (ignorada). Abas visíveis: ` + JSON.stringify(titles)); continue; }
    // o nome da aba vai entre aspas simples (nomes como "... 2.0" são lidos como referência de célula sem elas)
    const url = `https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values/${encodeURIComponent("'" + tab.replace(/'/g, "''") + "'")}?majorDimension=ROWS`;
    const r = await fetch(url, { headers: { authorization: 'Bearer ' + tk } });
    const j = await r.json(); if (!r.ok) throw new Error(`Sheets API (aba "${tab}"): ` + JSON.stringify(j).slice(0, 300));
    out.push({ tab, values: j.values || [] });
  }
  if (!out.length) throw new Error('Nenhuma das abas configuradas foi encontrada. Abas visíveis: ' + JSON.stringify(titles));
  return out;
}

const norm = s => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
const STAGES = { venda: 'venda', comprometido: 'comprometido', reuniao: 'reuniao', qualificado: 'qualificado', potencial: 'potencial', perdido: 'perdido', desqualificado: 'desqualificado' };
const spDate = iso => { const d = new Date(iso); return isNaN(d) ? null : new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(d); };

const sheets = await readSheets();
const adNames = new Map();
const agg = new Map(), seenPhone = new Set(), meta = { abas: {}, total: 0, usados: 0, testes: 0, duplicados: 0, semData: 0, statusDesconhecido: 0, semAdId: 0, semNomeAnuncio: 0 };
const get = (r, i) => (i >= 0 ? r[i] ?? '' : '');
const epoch = iso => { const t = Date.parse(iso); return isNaN(t) ? 0 : t; };
const all = [];
for (const { tab, values } of sheets) {
  if (values.length < 2) { console.error(`::warning::Aba "${tab}" vazia ou sem leads.`); meta.abas[tab] = 0; continue; }
  const H = values[0].map(norm);
  const col = (...names) => { for (const n of names) { const i = H.findIndex(h => h === n || h.startsWith(n)); if (i >= 0) return i; } return -1; };
  const C = {
    status: 0, // cabeçalho "id": coluna A guarda o STATUS do CRM (nos leads novos ainda vem o id do lead, "l:...", tratado como sem status)
    time: col('created_time'), ad: col('ad_name'), adid: col('ad_id'), camp: col('campaign_name'), plat: col('platform'),
    // as perguntas mudaram de texto entre as versões do formulário (1.0/2.0 x 3.0)
    ded: col('qual_sera_o_seu_nivel_de_dedicacao', 'quanto_tempo_pretende_se_dedicar'),
    inv: col('nosso_investimento_inicial', 'o_investimento_minimo'),
    car: col('como_voce_pretende_realizar'),
    name: col('nome_completo'), phone: col('telefone'), email: col('email'), prio: col('priority'),
  };
  if (C.time < 0 || C.camp < 0) { console.error(`Aba "${tab}": cabeçalhos esperados não encontrados:`, JSON.stringify(H)); process.exit(1); }
  for (const k of ['ded', 'inv', 'car']) if (C[k] < 0) console.log(`::warning::Aba "${tab}": coluna de "${k}" não encontrada (perfil ideal pode ficar incompleto).`);
  let n = 0;
  for (const r of values.slice(1)) { if (!r.length) continue; all.push({ r, C, t: epoch(get(r, C.time)) }); n++; }
  meta.abas[tab] = n;
}
all.sort((x, y) => x.t - y.t);
for (const { r, C } of all) {
  meta.total++;
  const nm = norm(get(r, C.name)), em = norm(get(r, C.email));
  if (/\b(teste|test)\b/.test(nm) || /teste/.test(em)) { meta.testes++; continue; }
  const ph = String(get(r, C.phone)).replace(/\D/g, '');
  if (ph.length >= 8) { if (seenPhone.has(ph)) { meta.duplicados++; continue; } seenPhone.add(ph); }
  const date = spDate(get(r, C.time)); if (!date) { meta.semData++; continue; }
  let stage = STAGES[norm(get(r, C.status))];
  if (!stage) { stage = 'outros'; meta.statusDesconhecido++; }
  let camp = String(get(r, C.camp)).trim();
  if (!camp || /permiss/i.test(camp)) camp = 'Campanha não identificada';
  const adRaw = String(get(r, C.ad)).trim();
  if (!adRaw) meta.semNomeAnuncio++;
  const ad = adRaw || 'Anúncio não identificado';
  const ded = /integral/.test(norm(get(r, C.ded))) ? 1 : 0;
  const inv = /mais_de_r\$_?8/.test(norm(get(r, C.inv))) ? 1 : 0;
  const car = /carro/.test(norm(get(r, C.car))) ? 1 : 0;
  const hi = /high/.test(norm(get(r, C.prio))) ? 1 : 0;
  const plat = norm(get(r, C.plat)) || '-';
  const adid = String(get(r, C.adid)).replace(/\D/g, '');
  if (!adid) meta.semAdId++; else if (!adNames.has(adid) && adRaw) adNames.set(adid, adRaw);
  const k = [date, camp, ad, stage, plat, ded, inv, car, hi, adid].join('\u0001');
  agg.set(k, (agg.get(k) || 0) + 1); meta.usados++;
}
const rows = [...agg].map(([k, n]) => { const p = k.split('\u0001'); return [p[0], p[1], p[2], p[3], p[4], +p[5], +p[6], +p[7], +p[8], p[9], n]; }).sort((a, b) => a[0].localeCompare(b[0]));
const out = { updatedAt: new Date().toISOString(), cols: ['data', 'campanha', 'anuncio', 'etapa', 'plataforma', 'dedicacao_integral', 'invest_imediato', 'carro_proprio', 'high_intent', 'ad_id', 'leads'], meta, adNames: Object.fromEntries(adNames), rows };
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT + '.tmp', JSON.stringify(out)); fs.renameSync(OUT + '.tmp', OUT);
const by = {}; rows.forEach(r => by[r[3]] = (by[r[3]] || 0) + r[10]);
console.log('leads-quality.json:', JSON.stringify(meta), JSON.stringify(by));
