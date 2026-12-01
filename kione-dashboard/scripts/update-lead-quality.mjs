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
const TAB = process.env.LEADS_TAB || 'Cadastro - Logica Condicional';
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
async function readSheet() {
  if (fromIdx > 0) return JSON.parse(fs.readFileSync(process.argv[fromIdx + 1], 'utf8'));
  const raw = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  if (!raw) { console.error('Defina GOOGLE_SERVICE_ACCOUNT_JSON.'); process.exit(1); }
  const tk = await googleToken(JSON.parse(raw));
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values/${encodeURIComponent(TAB)}?majorDimension=ROWS`;
  const r = await fetch(url, { headers: { authorization: 'Bearer ' + tk } });
  const j = await r.json(); if (!r.ok) throw new Error('Sheets API: ' + JSON.stringify(j).slice(0, 300));
  return j.values || [];
}

const norm = s => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
const STAGES = { venda: 'venda', comprometido: 'comprometido', reuniao: 'reuniao', qualificado: 'qualificado', potencial: 'potencial', perdido: 'perdido', desqualificado: 'desqualificado' };
const spDate = iso => { const d = new Date(iso); return isNaN(d) ? null : new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(d); };

const values = await readSheet();
if (values.length < 2) { console.error('Planilha vazia.'); process.exit(1); }
const H = values[0].map(norm);
const col = (...names) => { for (const n of names) { const i = H.findIndex(h => h === n || h.startsWith(n)); if (i >= 0) return i; } return -1; };
const C = {
  status: 0, // cabeçalho "id": nesta aba a coluna A guarda o STATUS do CRM
  time: col('created_time'), ad: col('ad_name'), adid: col('ad_id'), camp: col('campaign_name'), plat: col('platform'),
  ded: col('qual_sera_o_seu_nivel_de_dedicacao'), inv: col('nosso_investimento_inicial'), car: col('como_voce_pretende_realizar'),
  name: col('nome_completo'), phone: col('telefone'), email: col('email'), prio: col('priority'),
};
if (C.time < 0 || C.camp < 0) { console.error('Cabeçalhos esperados não encontrados:', JSON.stringify(H)); process.exit(1); }

const adNames = new Map(); // ad_id -> nome (só nomes de anúncio, sem dados pessoais)
const agg = new Map(), seenPhone = new Set(), meta = { temColunaAdId: C.adid >= 0, semAdId: 0, total: 0, usados: 0, testes: 0, duplicados: 0, semData: 0, statusDesconhecido: 0 };
const get = (r, i) => (i >= 0 ? r[i] ?? '' : '');
const sorted = values.slice(1).filter(r => r.length).sort((x, y) => String(get(x, C.time)).localeCompare(String(get(y, C.time))));
for (const r of sorted) {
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
  const ad = String(get(r, C.ad)).trim() || 'Anúncio não identificado';
  const ded = /integral/.test(norm(get(r, C.ded))) ? 1 : 0;
  const inv = /mais_de_r\$_?8/.test(norm(get(r, C.inv))) ? 1 : 0;
  const car = /carro/.test(norm(get(r, C.car))) ? 1 : 0;
  const hi = /high/.test(norm(get(r, C.prio))) ? 1 : 0;
  const plat = norm(get(r, C.plat)) || '-';
  // ad_id vem do Meta como "ag:1202..." ou só dígitos; guardamos só os dígitos. Sem ID utilizável => '' (Não atribuído). Nenhuma regra de atribuição por nome.
  const adid = String(get(r, C.adid)).replace(/\D/g, '');
  if (!adid) meta.semAdId++; else if (!adNames.has(adid) && ad !== 'Anúncio não identificado') adNames.set(adid, ad);
  const k = [date, camp, ad, stage, plat, ded, inv, car, hi, adid].join('\u0001');
  agg.set(k, (agg.get(k) || 0) + 1); meta.usados++;
}
const rows = [...agg].map(([k, n]) => { const p = k.split('\u0001'); return [p[0], p[1], p[2], p[3], p[4], +p[5], +p[6], +p[7], +p[8], p[9], n]; }).sort((a, b) => a[0].localeCompare(b[0]));
const out = { updatedAt: new Date().toISOString(), cols: ['data', 'campanha', 'anuncio', 'etapa', 'plataforma', 'dedicacao_integral', 'invest_imediato', 'carro_proprio', 'high_intent', 'ad_id', 'leads'], meta, adNames: Object.fromEntries(adNames), rows };
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT + '.tmp', JSON.stringify(out)); fs.renameSync(OUT + '.tmp', OUT);
const by = {}; rows.forEach(r => by[r[3]] = (by[r[3]] || 0) + r[10]);
console.log('leads-quality.json:', JSON.stringify(meta), JSON.stringify(by));
