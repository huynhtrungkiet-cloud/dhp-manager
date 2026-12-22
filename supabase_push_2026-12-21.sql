-- =====================================================================================
-- THÔNG BÁO ĐẨY VỀ ĐIỆN THOẠI (Web Push) — 21-12-2026
-- Chạy 1 lần trong Supabase → SQL Editor. An toàn chạy lại (idempotent).
-- Đi kèm Edge Function "push" (supabase/functions/push/index.ts).
-- =====================================================================================

-- 1) Máy đã bật thông báo. App KHÔNG đọc được bảng này (không mở RLS) — chỉ đăng ký / huỷ qua 2 hàm bên dưới.
create table if not exists push_subs (
  endpoint   text primary key,
  sub        jsonb not null,
  staff_id   text default '',
  staff_name text default '',
  role       text default '',
  ua         text default '',
  created_at timestamptz default now(),
  updated_at timestamptz default now(),
  last_ok    timestamptz,
  fails      int default 0
);
alter table push_subs enable row level security;

-- Cấu hình chỉ máy chủ đọc: 'vapid' = cặp khóa do Edge Function tự sinh; 'anon' = khóa app (để lịch 6h30 gọi function
-- mà vẫn BẬT Verify JWT) — tự ghi lại mỗi khi có máy đăng ký, không ai phải dán khóa vào đây.
create table if not exists push_conf (
  k          text primary key,
  v          jsonb not null,
  updated_at timestamptz default now()
);
alter table push_conf enable row level security;
revoke all on push_conf from anon, authenticated;
-- Tin tự động gửi ai (22-12-2026, Kiet: "khoan phần tự động, chỉ cảnh báo mình"). Mở lại cho mọi người:
--   update push_conf set v = '{"mode":"all"}' where k = 'auto';
insert into push_conf(k, v) values ('auto', '{"mode":"only","names":["HT Kiệt"]}') on conflict (k) do nothing;

create or replace function push_subscribe(p_sub jsonb, p_staff_id text, p_staff_name text, p_role text, p_ua text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  ep   text := p_sub->>'endpoint';
  auth text := nullif(current_setting('request.headers', true), '')::json->>'authorization';
  rl   text := nullif(current_setting('request.jwt.claims', true), '')::json->>'role';
begin
  if ep is null or ep !~ '^https://' or length(ep) > 1000 or (p_sub->'keys'->>'p256dh') is null then
    return jsonb_build_object('ok', false, 'reason', 'đăng ký không hợp lệ');
  end if;
  if (select count(*) from push_subs) > 500 then
    return jsonb_build_object('ok', false, 'reason', 'quá nhiều máy');
  end if;
  insert into push_subs(endpoint, sub, staff_id, staff_name, role, ua)
  values (ep, p_sub, coalesce(p_staff_id,''), left(coalesce(p_staff_name,''),80), left(coalesce(p_role,''),20), left(coalesce(p_ua,''),200))
  on conflict (endpoint) do update
    set sub = excluded.sub, staff_id = excluded.staff_id, staff_name = excluded.staff_name,
        role = excluded.role, ua = excluded.ua, updated_at = now(), fails = 0;
  if rl = 'anon' and auth like 'Bearer eyJ%' then
    insert into push_conf(k, v) values ('anon', jsonb_build_object('auth', auth))
    on conflict (k) do update set v = excluded.v, updated_at = now();
  end if;
  return jsonb_build_object('ok', true);
end $$;

-- App hỏi "máy này có đang được nhận tin tự động không" để ghi đúng trên màn hình (không lộ danh sách tên)
create or replace function push_rule(p_name text)
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce((select c.v->>'mode' = 'all' or exists (
      select 1 from jsonb_array_elements_text(coalesce(c.v->'names','[]'::jsonb)) n where lower(trim(n)) = lower(trim(coalesce(p_name,''))))
    from push_conf c where c.k = 'auto'), true);
$$;

create or replace function push_unsubscribe(p_endpoint text)
returns jsonb language plpgsql security definer set search_path = public as $$
begin
  delete from push_subs where endpoint = p_endpoint;
  return jsonb_build_object('ok', true);
end $$;

revoke all on function push_subscribe(jsonb,text,text,text,text) from public;
revoke all on function push_unsubscribe(text) from public;
revoke all on function push_rule(text) from public;
grant execute on function push_rule(text) to anon, authenticated;
grant execute on function push_subscribe(jsonb,text,text,text,text) to anon, authenticated;
grant execute on function push_unsubscribe(text) to anon, authenticated;

-- 2) Bản tin sáng do APP tính sẵn (cùng logic phiếu giao việc): {title, general, people:{<mã NS>: "…"}}
create table if not exists push_digest (
  day        date primary key,
  data       jsonb not null,
  updated_at timestamptz default now()
);
alter table push_digest enable row level security;
drop policy if exists dhp_all on push_digest;
create policy dhp_all on push_digest for all using (true) with check (true);

-- 3) Nhật ký gửi + chống gửi trùng bản tin sáng (mỗi ngày 1 dòng kind='digest')
create table if not exists push_log (
  id     bigserial primary key,
  at     timestamptz default now(),
  kind   text,
  tag    text,
  title  text,
  body   text,
  sent   int default 0,
  failed int default 0
);
create unique index if not exists push_log_digest_once on push_log(tag) where kind = 'digest';
alter table push_log enable row level security;

-- 4) Lịch 6h30 sáng T2–T7 giờ Việt Nam = 23:30 UTC từ CN tới T6.
--    THAY <PROJECT_URL> bằng Project URL (Settings → API), vd https://abcd.supabase.co — KHÔNG lưu URL vào repo.
create extension if not exists pg_cron;
create extension if not exists pg_net;
select cron.unschedule('dhp-push-digest') where exists (select 1 from cron.job where jobname = 'dhp-push-digest');
select cron.schedule('dhp-push-digest', '30 23 * * 0-5',
  $cron$ select net.http_post(url := '<PROJECT_URL>/functions/v1/push',
                              headers := jsonb_build_object('Content-Type','application/json','Authorization', c.v->>'auth'),
                              body := '{"action":"digest"}'::jsonb,
                              timeout_milliseconds := 60000)
            from push_conf c where c.k = 'anon' $cron$);
