// دكان API — سيرفر المزامنة (Node + Postgres)
// مفيش أي مكتبة غير pg: HTTP من node:http عشان أقل اعتماديات.
import http from 'node:http';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { Pool } from 'pg';

const PORT = process.env.PORT || 8080;
const AUTH_SECRET = process.env.AUTH_SECRET || 'dev-secret-change-me';
const ADMIN_KEY = process.env.ADMIN_KEY || '';
const DATABASE_URL = process.env.DATABASE_URL || '';
const ORIGINS = (process.env.ALLOW_ORIGINS || 'https://dakan.surge.sh,http://localhost:4321').split(',').map(s => s.trim()).filter(Boolean);

const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: DATABASE_URL.includes('sslmode=require') || DATABASE_URL.includes('neon.tech') ? { rejectUnauthorized: false } : false,
  max: 5
});

// تطبيق المخطط تلقائيًا عند أول تشغيل (idempotent)
let schemaReady = false;
async function ensureSchema(){
  if (schemaReady) return;
  const raw = fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');
  // نشيل تعليقات السطر الأول عشان ما تبلعش الجملة اللي بعدها، وبعدين نقسم على ;
  const sql = raw.split('\n').map(l => l.replace(/--.*$/, '')).join('\n');
  const stmts = sql.split(';').map(x => x.trim()).filter(Boolean);
  let failed = 0;
  for (const st of stmts){
    try { await pool.query(st); }
    catch (e){
      if (!/already exists|duplicate/i.test(e.message)){ failed++; console.error('schema:', e.message.slice(0, 160)); }
    }
  }
  if (failed) console.error('schema: statements failed =', failed);
  schemaReady = true;
}

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const hashPin = (pin, shopId, userId) => sha256(`${AUTH_SECRET}:${shopId}:${userId}:${pin}`);
const b64 = (buf) => Buffer.from(buf).toString('base64url');

function sign(payload){
  const body = b64(JSON.stringify(payload));
  const mac = b64(crypto.createHmac('sha256', AUTH_SECRET).update(body).digest());
  return `${body}.${mac}`;
}
function verify(token){
  if (!token || !token.includes('.')) return null;
  const [body, mac] = token.split('.');
  const expect = b64(crypto.createHmac('sha256', AUTH_SECRET).update(body).digest());
  if (mac.length !== expect.length || !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expect))) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!p.exp || p.exp < Date.now()) return null;
    return p;
  } catch { return null; }
}

function cors(res, origin){
  const ok = ORIGINS.includes('*') || ORIGINS.includes(origin);
  if (ok){
    res.setHeader('Access-Control-Allow-Origin', origin || '*');
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'content-type, authorization');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Max-Age', '86400');
  }
}
function json(res, code, obj){
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}
async function body(req){
  const chunks = [];
  let size = 0;
  for await (const c of req){ size += c.length; if (size > 8e6) throw new Error('too large'); chunks.push(c); }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
const auth = (req) => verify((req.headers.authorization || '').replace(/^Bearer\s+/i, ''));

// ---------- helpers ----------
async function nextNo(client, shopId, name){
  const r = await client.query(
    `insert into counters (shop_id, name, value) values ($1,$2,1)
     on conflict (shop_id,name) do update set value = counters.value + 1
     returning value`, [shopId, name]);
  return Number(r.rows[0].value);
}
async function bumpRev(rows){ return rows; }

const LWW = { items: 'items', batches: 'batches', offers: 'offers', suppliers: 'suppliers', shifts: 'shifts', users: 'users' };

const COLMAP = {
  items: { cols: ['id','name','category','unit','price','cost','reorder','barcode','plu','active','deleted','updated_at'],
           keys: ['id','name','category','unit','price','cost','reorder','barcode','plu','active','deleted','updated_at'] },
  batches: { cols: ['id','item_id','store_id','qty','cost','expiry','received_at','deleted','updated_at'],
             keys: ['id','itemId','storeId','qty','cost','expiry','receivedAt','deleted','updatedAt'] },
  shifts: { cols: ['id','user_id','user_name','store_id','opened_at','opening_cash','closed_at','counted_cash','expected_cash','diff','sales_count','sales_total','status','note','updated_at'],
            keys: ['id','userId','userName','storeId','openedAt','openingCash','closedAt','countedCash','expectedCash','diff','salesCount','salesTotal','status','note','updatedAt'] },
  offers: { cols: ['id','name','type','item_ids','qty','pct','buy','free','from_date','to_date','active','deleted','updated_at'],
            keys: ['id','name','type','itemIds','qty','pct','buy','free','from','to','active','deleted','updatedAt'] },
  suppliers: { cols: ['id','name','phone','note','deleted','updated_at'], keys: ['id','name','phone','note','deleted','updatedAt'] },
  users: { cols: ['id','name','role','pin_hash','active','deleted','updated_at'], keys: ['id','name','role','pinHash','active','deleted','updatedAt'] }
};

function rowFrom(obj, map){
  const out = {};
  map.cols.forEach((c, i) => { const v = obj[map.keys[i]]; out[c] = v === undefined ? null : v; });
  return out;
}
function objFrom(row, map){
  const out = {};
  map.cols.forEach((c, i) => { out[map.keys[i]] = row[c]; });
  return out;
}

// ---------- routes ----------
async function handle(req, res, origin){
  const url = new URL(req.url, 'http://x');
  if (url.pathname !== '/api/health') await ensureSchema().catch(e => console.error('ensureSchema', e.message));
  const p = url.pathname;

  if (req.method === 'OPTIONS'){ res.writeHead(204); return res.end(); }

  if (p === '/api/health'){
    const db = await pool.query('select now() as t');
    return json(res, 200, { ok: true, db: db.rows[0].t, version: 1 });
  }

  // إنشاء محل جديد (بمفتاح إداري)
  if (p === '/api/shop/init' && req.method === 'POST'){
    if (!ADMIN_KEY || req.headers['x-admin-key'] !== ADMIN_KEY) return json(res, 403, { error: 'forbidden' });
    const b = await body(req);
    const code = String(b.code || '').trim().toLowerCase();
    if (!/^[a-z0-9-]{3,24}$/.test(code)) return json(res, 400, { error: 'كود المحل غير صالح' });
    const client = await pool.connect();
    try {
      await client.query('begin');
      const exists = await client.query('select id from shops where code=$1', [code]);
      if (exists.rows.length){ await client.query('rollback'); return json(res, 409, { error: 'كود المحل مستخدم' }); }
      const shop = (await client.query('insert into shops (code,name) values ($1,$2) returning id', [code, b.name || code])).rows[0];
      const users = Array.isArray(b.users) ? b.users : [];
      for (const u of users){
        await client.query(
          `insert into users (shop_id,id,name,role,pin_hash) values ($1,$2,$3,$4,$5)`,
          [shop.id, u.id, u.name, u.role || 'cashier', hashPin(String(u.pin || '0000'), shop.id, u.id)]);
      }
      await client.query('commit');
      return json(res, 200, { shopId: shop.id, code, users: users.map(u => u.id) });
    } catch (e){
      await client.query('rollback').catch(() => {});
      return json(res, 500, { error: String(e.message || e) });
    } finally { client.release(); }
  }

  if (p === '/api/login' && req.method === 'POST'){
    const b = await body(req);
    const code = String(b.shopCode || '').trim().toLowerCase();
    const shop = (await pool.query('select id,name from shops where code=$1', [code])).rows[0];
    if (!shop) return json(res, 401, { error: 'كود المحل غلط' });
    const u = (await pool.query('select * from users where shop_id=$1 and id=$2 and deleted=false', [shop.id, String(b.userId || '')])).rows[0];
    if (!u || !u.active) return json(res, 401, { error: 'المستخدم مش موجود' });
    if (u.pin_hash !== hashPin(String(b.pin || ''), shop.id, u.id)) return json(res, 401, { error: 'الرقم السري غلط' });
    await pool.query(`insert into devices (shop_id,device_id,label,last_seen) values ($1,$2,$3,now())
                      on conflict (shop_id,device_id) do update set last_seen=now(), label=coalesce(excluded.label, devices.label)`,
      [shop.id, String(b.deviceId || 'unknown'), String(b.deviceLabel || '')]);
    const token = sign({ shopId: shop.id, shopName: shop.name, userId: u.id, name: u.name, role: u.role, exp: Date.now() + 30 * 864e5 });
    return json(res, 200, { token, shop: { id: shop.id, name: shop.name, code }, user: { id: u.id, name: u.name, role: u.role } });
  }

  // كل ما بعد كده محتاج توكن
  const me = auth(req);
  if (!me) return json(res, 401, { error: 'unauthorized' });

  if (p === '/api/pull' && req.method === 'GET'){
    const since = Number(url.searchParams.get('since') || 0);
    const shopId = me.shopId;
    const out = {};
    for (const t of ['items','batches','moves','sales','shifts','offers','suppliers','users']){
      const r = await pool.query(`select * from ${t} where shop_id=$1 and rev > $2 order by rev asc limit 5000`, [shopId, since]);
      if (t === 'sales'){
        out.sales = r.rows.map(row => ({
          id: row.id, no: Number(row.no), date: row.ts, shiftId: row.shift_id, userId: row.user_id, userName: row.user_name,
          lines: row.lines, subtotal: +row.subtotal, itemDiscount: +row.item_discount, invDisc: +row.inv_disc,
          net: +row.net, tax: +row.tax, total: +row.total, payment: row.payment, paid: +row.paid, change: +row.change_due,
          etaStatus: row.eta_status, eta: row.eta, status: row.status || 'ok', voidedAt: row.voided_at, voidedBy: row.voided_by,
          updatedAt: row.updated_at, rev: Number(row.rev)
        }));
      } else if (t === 'moves'){
        out.moves = r.rows.map(row => ({ id: row.id, date: row.ts, itemId: row.item_id, storeId: row.store_id, batchId: row.batch_id, qty: +row.qty, type: row.type, ref: row.ref, userId: row.user_id, rev: Number(row.rev) }));
      } else {
        out[t] = r.rows.map(row => ({ ...objFrom(row, COLMAP[t]), rev: Number(row.rev) }));
      }
    }
    const maxRev = (await pool.query(
      `select max(rev) as r from (
         select max(rev) rev from items where shop_id=$1 union all select max(rev) from batches where shop_id=$1
         union all select max(rev) from moves where shop_id=$1 union all select max(rev) from sales where shop_id=$1
         union all select max(rev) from shifts where shop_id=$1 union all select max(rev) from offers where shop_id=$1
         union all select max(rev) from suppliers where shop_id=$1 union all select max(rev) from users where shop_id=$1) s`, [shopId])).rows[0].r;
    out.rev = Number(maxRev || 0);
    return json(res, 200, out);
  }

  if (p === '/api/push' && req.method === 'POST'){
    const b = await body(req);
    const changes = b.changes || {};
    const shopId = me.shopId;
    const client = await pool.connect();
    const conflicts = [], accepted = { items: 0, batches: 0, moves: 0, sales: 0, shifts: 0, offers: 0, suppliers: 0, users: 0 };
    try {
      await client.query('begin');

      // 1) الحركات والفواتير: append-only، تكرارها آمن
      for (const m of changes.moves || []){
        const r = await client.query(
          `insert into moves (shop_id,id,ts,item_id,store_id,batch_id,qty,type,ref,user_id)
           values ($1,$2,coalesce($3,now()),$4,$5,$6,$7,$8,$9,$10) on conflict (shop_id,id) do nothing`,
          [shopId, m.id, m.date, m.itemId, m.storeId, m.batchId || null, m.qty, m.type, m.ref || '', m.userId || '']);
        accepted.moves += r.rowCount;
      }

      for (const s of changes.sales || []){
        let no = Number(s.no) || 0;
        if (!no) no = await nextNo(client, shopId, 'sale');
        const args = () => [shopId, s.id, no, s.date, s.shiftId, s.userId, s.userName, JSON.stringify(s.lines || []), s.subtotal, s.itemDiscount || 0,
           s.invDisc || 0, s.net, s.tax, s.total, s.payment, s.paid || 0, s.change || 0, s.etaStatus || 'off', s.eta ? JSON.stringify(s.eta) : null,
           s.status || 'ok', s.voidedAt || null, s.voidedBy || null];
        const SQL = `insert into sales (shop_id,id,no,ts,shift_id,user_id,user_name,lines,subtotal,item_discount,inv_disc,net,tax,total,payment,paid,change_due,eta_status,eta,status,voided_at,voided_by,updated_at)
           values ($1,$2,$3,coalesce($4,now()),$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,now())
           on conflict (shop_id,id) do nothing`;
        let r;
        await client.query('savepoint sale_row');
        try {
          r = await client.query(SQL, args());
        } catch (e){
          // رقم فاتورة متكرر من جهاز تاني: ناخد رقم جديد من السيرفر ونحاول تاني
          if (!/unique|duplicate/i.test(e.message || '')) throw e;
          await client.query('rollback to savepoint sale_row');
          no = await nextNo(client, shopId, 'sale');
          r = await client.query(SQL, args());
        }
        await client.query('release savepoint sale_row');
        if (!r.rowCount){
          await client.query(`update sales set eta_status=$3, eta=coalesce($4,eta), status=$5, voided_at=coalesce($6,voided_at), voided_by=coalesce($7,voided_by), updated_at=now() where shop_id=$1 and id=$2`,
            [shopId, s.id, s.etaStatus || 'off', s.eta ? JSON.stringify(s.eta) : null, s.status || 'ok', s.voidedAt || null, s.voidedBy || null]);
        } else accepted.sales++;
        if (no > 0){
          await client.query(`insert into counters (shop_id,name,value) values ($1,'sale',$2)
                              on conflict (shop_id,name) do update set value = greatest(counters.value, excluded.value)`, [shopId, no]);
        }
      }

      // 2) الكيانات القابلة للتعديل: آخر تعديل يكسب، والتعارض يتسجل
      for (const [t, map] of Object.entries(LWW)){
        for (const obj of changes[t] || []){
          if (!obj.id) continue;
          const row = rowFrom(obj, COLMAP[map]);   // LWW بيخزن اسم الجدول، والخريطة في COLMAP
          if (t === 'users'){
            const pin = obj.pin;
            row.pin_hash = pin ? hashPin(String(pin), shopId, obj.id) : (obj.pinHash || 'x');
            if (pin) delete row.pin;
          }
          row.updated_at = obj.updatedAt || new Date().toISOString();
          const cur = (await client.query(`select updated_at from ${t} where shop_id=$1 and id=$2`, [shopId, obj.id])).rows[0];
          if (cur && new Date(cur.updated_at) > new Date(row.updated_at)){
            conflicts.push({ entity: t, id: obj.id, reason: 'server_newer', serverUpdatedAt: cur.updated_at });
            await client.query(`insert into audit (shop_id,entity,entity_id,action,detail,user_id) values ($1,$2,$3,'conflict_rejected',$4,$5)`,
              [shopId, t, obj.id, JSON.stringify({ clientUpdatedAt: row.updated_at, serverUpdatedAt: cur.updated_at }), me.userId]);
            continue;
          }
          const cols = Object.keys(row).filter(c => c !== 'id');   // id موجود في المفتاح الأساسي
          const sets = cols.map((c, i) => `${c}=$${i + 3}`).join(',');
          await client.query(
            `insert into ${t} (shop_id,id,${cols.join(',')}) values ($1,$2,${cols.map((_, i) => '$' + (i + 3)).join(',')})
             on conflict (shop_id,id) do update set ${sets}`,
            [shopId, obj.id, ...cols.map(c => row[c])]);
          accepted[t]++;
        }
      }

      await client.query('commit');
    } catch (e){
      await client.query('rollback').catch(() => {});
      return json(res, 500, { error: String(e.message || e) });
    } finally { client.release(); }

    const maxRev = (await pool.query(`select coalesce(max(rev),0) r from moves where shop_id=$1`, [shopId])).rows[0].r;
    return json(res, 200, { accepted, conflicts, rev: Number(maxRev) });
  }

  // أرقام فواتير من السيرفر (تمنع التكرار بين الأجهزة)
  if (p === '/api/nextno' && req.method === 'POST'){
    const b = await body(req);
    const client = await pool.connect();
    try {
      const no = await nextNo(client, me.shopId, String(b.name || 'sale'));
      return json(res, 200, { no });
    } finally { client.release(); }
  }

  // المخزون الحالي محسوب من الحركات
  if (p === '/api/stock' && req.method === 'GET'){
    const r = await pool.query(
      `select item_id, store_id, sum(qty)::numeric(14,3) as qty from moves where shop_id=$1 group by 1,2`, [me.shopId]);
    return json(res, 200, { stock: r.rows.map(x => ({ itemId: x.item_id, storeId: x.store_id, qty: Number(x.qty) })) });
  }

  // ملخص المحل (يستخدمه صاحب المحل للمتابعة)
  if (p === '/api/summary' && req.method === 'GET'){
    const shopId = me.shopId;
    const s = (await pool.query(`select count(*)::int n, coalesce(sum(total),0)::numeric(12,2) t from sales where shop_id=$1 and coalesce(status,'ok') <> 'void' and ts > now() - interval '1 day'`, [shopId])).rows[0];
    const u = (await pool.query(`select count(*)::int n from users where shop_id=$1 and deleted=false`, [shopId])).rows[0];
    const d = (await pool.query(`select count(*)::int n from devices where shop_id=$1 and last_seen > now() - interval '1 day'`, [shopId])).rows[0];
    const a = (await pool.query(`select id, entity, entity_id, action, detail, ts from audit where shop_id=$1 order by id desc limit 20`, [shopId])).rows;
    return json(res, 200, { today: { sales: s.n, total: Number(s.t) }, users: u.n, devices: d.n, audit: a });
  }

  return json(res, 404, { error: 'not found' });
}

const server = http.createServer(async (req, res) => {
  const origin = req.headers.origin;
  cors(res, origin);
  try {
    await handle(req, res, origin);
  } catch (e){
    if (!res.headersSent) json(res, 500, { error: String(e.message || e) });
  }
});
server.listen(PORT, () => console.log('dakan api on', PORT));
