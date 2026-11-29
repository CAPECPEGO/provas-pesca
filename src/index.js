/* Provas de Pesca – servidor (Cloudflare Worker + base de dados D1).
   - Entrada com utilizador e palavra-passe (variável ADMINS: "utilizador:palavra-passe[:perfil],...").
   - Perfil: admin (omissão) ou work (utilizador de trabalho).
   - Guarda cada registo da aplicação (provas, inscritos, calendário…) numa tabela, com um número de versão. */

const enc = new TextEncoder();
const DIAS7 = 7 * 24 * 3600;
const TABELAS = [
  'CREATE TABLE IF NOT EXISTS pesca_docs (k TEXT PRIMARY KEY, j TEXT, seq INTEGER NOT NULL, del INTEGER NOT NULL DEFAULT 0, autor TEXT, ts INTEGER)',
  'CREATE INDEX IF NOT EXISTS pesca_docs_seq ON pesca_docs (seq)',
  'CREATE TABLE IF NOT EXISTS pesca_meta (k TEXT PRIMARY KEY, v INTEGER)',
  "INSERT OR IGNORE INTO pesca_meta (k, v) VALUES ('seq', 0)",
  'CREATE TABLE IF NOT EXISTS pesca_tries (ip TEXT PRIMARY KEY, n INTEGER, t INTEGER)'
];
let pronto = false;

function json(obj, status) {
  return new Response(JSON.stringify(obj), { status: status || 200, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
}
function b64(s) { return btoa(unescape(encodeURIComponent(s))); }
function unb64(s) { return decodeURIComponent(escape(atob(s))); }
async function hmac(chave, msg) {
  const k = await crypto.subtle.importKey('raw', enc.encode(chave), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode(msg)));
  let s = ''; for (let i = 0; i < sig.length; i++) s += String.fromCharCode(sig[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function iguais(a, b) {
  a = String(a); b = String(b);
  let r = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) r |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return r === 0;
}
function utilizadores(env) {
  return String(env.ADMINS || '').split(',').map(function (x) {
    const p = x.trim().split(':');
    if (p.length < 2 || !p[0] || !p[1]) return null;
    const perfil = (p[2] || 'admin').trim().toLowerCase();
    return { u: p[0].trim(), p: p[1], r: perfil === 'work' ? 'work' : 'admin' };
  }).filter(Boolean);
}
async function criarToken(env, u, r) {
  const exp = Math.floor(Date.now() / 1000) + DIAS7;
  const corpo = b64([u, r, exp].join('|'));
  return { t: corpo + '.' + await hmac(String(env.ADMINS || ''), corpo), exp: exp };
}
async function verificar(env, req) {
  const h = req.headers.get('authorization') || '';
  if (h.slice(0, 7) !== 'Bearer ') return null;
  const partes = h.slice(7).split('.');
  if (partes.length !== 2) return null;
  const esperado = await hmac(String(env.ADMINS || ''), partes[0]);
  if (!iguais(esperado, partes[1])) return null;
  let c; try { c = unb64(partes[0]).split('|'); } catch (e) { return null; }
  if (Number(c[2]) < Math.floor(Date.now() / 1000)) return null;
  const u = utilizadores(env).find(function (x) { return x.u === c[0]; });
  if (!u) return null;
  return { u: u.u, r: u.r };
}
async function preparar(env) {
  if (pronto) return;
  await env.DB.batch(TABELAS.map(function (s) { return env.DB.prepare(s); }));
  pronto = true;
}
async function entrar(env, req) {
  const ip = req.headers.get('cf-connecting-ip') || 'x';
  const agora = Math.floor(Date.now() / 1000);
  const t = await env.DB.prepare('SELECT n, t FROM pesca_tries WHERE ip=?').bind(ip).first();
  if (t && t.n >= 8 && agora - t.t < 600) return json({ erro: 'Muitas tentativas. Espera alguns minutos.' }, 429);
  let b = {}; try { b = await req.json(); } catch (e) { }
  const u = utilizadores(env).find(function (x) { return x.u.toLowerCase() === String(b.u || '').trim().toLowerCase(); });
  if (!u || !iguais(u.p, b.p || '')) {
    const n = t && agora - t.t < 600 ? t.n + 1 : 1;
    await env.DB.prepare('INSERT INTO pesca_tries (ip, n, t) VALUES (?,?,?) ON CONFLICT(ip) DO UPDATE SET n=excluded.n, t=excluded.t').bind(ip, n, agora).run();
    return json({ erro: 'Utilizador ou palavra-passe errados.' }, 401);
  }
  await env.DB.prepare('DELETE FROM pesca_tries WHERE ip=?').bind(ip).run();
  const tk = await criarToken(env, u.u, u.r);
  return json({ t: tk.t, exp: tk.exp, u: u.u, r: u.r });
}
async function puxar(env, url) {
  const desde = Number(url.searchParams.get('since') || 0) || 0;
  const r = await env.DB.prepare('SELECT k, j, seq, del FROM pesca_docs WHERE seq > ? ORDER BY seq LIMIT 1500').bind(desde).all();
  const rows = r.results || [];
  const m = await env.DB.prepare("SELECT v FROM pesca_meta WHERE k='seq'").first();
  return json({ seq: m ? m.v : 0, rows: rows, more: rows.length >= 1500 });
}
async function enviar(env, req, quem) {
  if (quem.r !== 'admin' && quem.r !== 'work') return json({ erro: 'Sem permissão para gravar.' }, 403);
  let b = {}; try { b = await req.json(); } catch (e) { return json({ erro: 'Pedido inválido.' }, 400); }
  const ops = Array.isArray(b.ops) ? b.ops.slice(0, 400) : [];
  const aplicadas = [], conflitos = [];
  for (let i = 0; i < ops.length; i += 40) {
    const lote = ops.slice(i, i + 40), stm = [], ativas = [];
    for (const o of lote) {
      if (!o || typeof o.k !== 'string' || !/^[a-z]+\/[\w.-]+$/.test(o.k)) continue;
      const atual = await env.DB.prepare('SELECT j, seq, del FROM pesca_docs WHERE k=?').bind(o.k).first();
      const base = Number(o.base) || 0;
      if (atual && atual.seq > base) {
        const igual = (o.j == null && atual.del) || (o.j != null && !atual.del && atual.j === o.j);
        if (!igual) { conflitos.push({ k: o.k, j: atual.j, seq: atual.seq, del: atual.del }); continue; }
      }
      if (o.j == null && !atual) continue;
      stm.push(env.DB.prepare("UPDATE pesca_meta SET v = v + 1 WHERE k='seq'"));
      stm.push(env.DB.prepare("INSERT INTO pesca_docs (k, j, seq, del, autor, ts) VALUES (?, ?, (SELECT v FROM pesca_meta WHERE k='seq'), ?, ?, ?) ON CONFLICT(k) DO UPDATE SET j=excluded.j, seq=excluded.seq, del=excluded.del, autor=excluded.autor, ts=excluded.ts")
        .bind(o.k, o.j == null ? null : String(o.j), o.j == null ? 1 : 0, quem.u, Date.now()));
      ativas.push(o.k);
    }
    if (stm.length) await env.DB.batch(stm);
    for (const k of ativas) {
      const r = await env.DB.prepare('SELECT seq FROM pesca_docs WHERE k=?').bind(k).first();
      aplicadas.push({ k: k, seq: r.seq });
    }
  }
  const m = await env.DB.prepare("SELECT v FROM pesca_meta WHERE k='seq'").first();
  return json({ seq: m ? m.v : 0, aplicadas: aplicadas, conflitos: conflitos });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS ? env.ASSETS.fetch(req) : new Response('Não encontrado', { status: 404 });
    try {
      if (url.pathname === '/api/ping') return json({ ok: true });
      if (!env.ADMINS) return json({ erro: 'A variável ADMINS não está definida na Cloudflare.' }, 500);
      await preparar(env);
      if (url.pathname === '/api/login' && req.method === 'POST') return await entrar(env, req);
      const quem = await verificar(env, req);
      if (!quem) return json({ erro: 'Sessão inválida ou expirada.' }, 401);
      if (url.pathname === '/api/pull' && req.method === 'GET') return await puxar(env, url);
      if (url.pathname === '/api/push' && req.method === 'POST') return await enviar(env, req, quem);
      return json({ erro: 'Não encontrado.' }, 404);
    } catch (e) {
      return json({ erro: 'Erro no servidor: ' + (e && e.message || e) }, 500);
    }
  }
};
