-- دكان — مخطط قاعدة البيانات (Postgres)
-- كل جدول مربوط بـ shop_id: العزل بين المحلات على مستوى السيرفر.
create extension if not exists "pgcrypto";

create sequence if not exists sync_rev_seq;

create table if not exists shops (
  id uuid primary key default gen_random_uuid(),
  code text unique not null,
  name text not null,
  created_at timestamptz not null default now()
);

create table if not exists users (
  shop_id uuid not null references shops(id) on delete cascade,
  id text not null,
  name text not null,
  role text not null default 'cashier',
  pin_hash text not null,
  active boolean not null default true,
  updated_at timestamptz not null default now(),
  deleted boolean not null default false,
  rev bigint not null default nextval('sync_rev_seq'),
  primary key (shop_id, id)
);

create table if not exists items (
  shop_id uuid not null references shops(id) on delete cascade,
  id text not null,
  name text not null,
  category text default 'عام',
  unit text not null default 'pc',
  price numeric(12,2) not null default 0,
  cost numeric(12,2) not null default 0,
  reorder int not null default 0,
  barcode text default '',
  plu text default '',
  active boolean not null default true,
  deleted boolean not null default false,
  updated_at timestamptz not null default now(),
  rev bigint not null default nextval('sync_rev_seq'),
  primary key (shop_id, id)
);

create table if not exists batches (
  shop_id uuid not null references shops(id) on delete cascade,
  id text not null,
  item_id text not null,
  store_id text not null,
  qty numeric(14,3) not null default 0,
  cost numeric(12,2) not null default 0,
  expiry date,
  received_at date,
  updated_at timestamptz not null default now(),
  deleted boolean not null default false,
  rev bigint not null default nextval('sync_rev_seq'),
  primary key (shop_id, id)
);

-- الحركات append-only: أساس حساب المخزون، ومفيش تعارض فيها (idempotent بالـ id)
create table if not exists moves (
  shop_id uuid not null references shops(id) on delete cascade,
  id text not null,
  ts timestamptz not null default now(),
  item_id text not null,
  store_id text not null,
  batch_id text,
  qty numeric(14,3) not null,
  type text not null,
  ref text default '',
  user_id text default '',
  rev bigint not null default nextval('sync_rev_seq'),
  primary key (shop_id, id)
);

create table if not exists sales (
  shop_id uuid not null references shops(id) on delete cascade,
  id text not null,
  no bigint not null,
  ts timestamptz not null default now(),
  shift_id text,
  user_id text,
  user_name text,
  lines jsonb not null default '[]'::jsonb,
  subtotal numeric(12,2) not null default 0,
  item_discount numeric(12,2) not null default 0,
  inv_disc numeric(12,2) not null default 0,
  net numeric(12,2) not null default 0,
  tax numeric(12,2) not null default 0,
  total numeric(12,2) not null default 0,
  payment text default 'cash',
  paid numeric(12,2) default 0,
  change_due numeric(12,2) default 0,
  eta_status text default 'off',
  eta jsonb,
  updated_at timestamptz not null default now(),
  rev bigint not null default nextval('sync_rev_seq'),
  primary key (shop_id, id),
  unique (shop_id, no)
);

-- إلغاء فاتورة: الحالة والتوقيت ومين لغاها (idempotent على قواعد موجودة)
alter table sales add column if not exists status text not null default 'ok';
alter table sales add column if not exists voided_at timestamptz;
alter table sales add column if not exists voided_by text;

create table if not exists shifts (
  shop_id uuid not null references shops(id) on delete cascade,
  id text not null,
  user_id text,
  user_name text,
  store_id text default 'st_main',
  opened_at timestamptz not null default now(),
  opening_cash numeric(12,2) not null default 0,
  closed_at timestamptz,
  counted_cash numeric(12,2),
  expected_cash numeric(12,2),
  diff numeric(12,2),
  sales_count int default 0,
  sales_total numeric(12,2) default 0,
  status text default 'open',
  note text default '',
  updated_at timestamptz not null default now(),
  rev bigint not null default nextval('sync_rev_seq'),
  primary key (shop_id, id)
);

create table if not exists offers (
  shop_id uuid not null references shops(id) on delete cascade,
  id text not null,
  name text,
  type text,
  item_ids text[] default '{}',
  qty int default 0, pct numeric(6,2) default 0, buy int default 0, free int default 0,
  from_date date, to_date date,
  active boolean default true,
  deleted boolean default false,
  updated_at timestamptz not null default now(),
  rev bigint not null default nextval('sync_rev_seq'),
  primary key (shop_id, id)
);

create table if not exists suppliers (
  shop_id uuid not null references shops(id) on delete cascade,
  id text not null,
  name text not null,
  phone text default '',
  note text default '',
  deleted boolean default false,
  updated_at timestamptz not null default now(),
  rev bigint not null default nextval('sync_rev_seq'),
  primary key (shop_id, id)
);

create table if not exists purchases (
  shop_id uuid not null references shops(id) on delete cascade,
  id text not null,
  no bigint not null,
  supplier_id text,
  date date,
  lines jsonb default '[]'::jsonb,
  total numeric(12,2) default 0,
  updated_at timestamptz not null default now(),
  rev bigint not null default nextval('sync_rev_seq'),
  primary key (shop_id, id),
  unique (shop_id, no)
);

-- عدادات الفواتير: السيرفر هو المرجع (يمنع تكرار رقم الفاتورة بين جهازين)
create table if not exists counters (
  shop_id uuid not null references shops(id) on delete cascade,
  name text not null,
  value bigint not null default 0,
  primary key (shop_id, name)
);

-- سجل المراجعة: أي تعارض اتحل بالقوة يتسجل هنا ويبان لصاحب المحل
create table if not exists audit (
  id bigserial primary key,
  shop_id uuid not null references shops(id) on delete cascade,
  ts timestamptz not null default now(),
  entity text not null,
  entity_id text not null,
  action text not null,
  detail jsonb,
  user_id text
);

create table if not exists devices (
  shop_id uuid not null references shops(id) on delete cascade,
  device_id text not null,
  label text default '',
  last_seen timestamptz default now(),
  primary key (shop_id, device_id)
);

create index if not exists items_rev on items (shop_id, rev);
create index if not exists batches_rev on batches (shop_id, rev);
create index if not exists moves_rev on moves (shop_id, rev);
create index if not exists sales_rev on sales (shop_id, rev);
create index if not exists shifts_rev on shifts (shop_id, rev);
create index if not exists moves_item on moves (shop_id, item_id);
create index if not exists sales_ts on sales (shop_id, ts desc);
