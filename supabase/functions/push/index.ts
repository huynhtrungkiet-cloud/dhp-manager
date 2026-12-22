// =====================================================================================
// Supabase Edge Function: push — thông báo đẩy về điện thoại (Web Push)          (21-12-2026)
// Kiet 21/12: "mọi người chỉ cần bấm điện thoại thì nó có thông báo hàng hôm nào giao, bảng giao việc".
//
// App DHP Manager gọi: _sb.functions.invoke('push', {body:{action, ...}})
//   • action 'test'   {endpoint}                    → gửi 1 tin thử tới đúng máy vừa bật thông báo
//   • action 'send'   {title, body, url, tag, to}   → tin sự kiện (xong đơn, đã giao, đổi hạn) — to: 'all' | [mã nhân sự]
//   • action 'digest' {}                            → bản tin sáng (pg_cron 6h30 T2–T7). Mỗi ngày gửi ĐÚNG 1 lần
//                                                      (push_log unique) → ai gọi lại cũng không gửi trùng.
// Nội dung bản tin do APP tính sẵn (cùng logic phiếu giao việc) và ghi vào bảng push_digest; máy chủ chỉ gửi.
//
// • Danh sách máy (push_subs) chỉ máy chủ đọc được (RLS không mở cho khóa app). App đăng ký qua RPC push_subscribe.
// • 'test' / 'send' cần khóa app hợp lệ; 'send' giới hạn 80 tin / 24 giờ.
// • KHÔNG cần đặt Secrets: cặp khóa VAPID do chính function sinh ở lần gọi đầu, cất trong bảng push_conf
//   (chỉ máy chủ đọc được — khóa bí mật không bao giờ ra khỏi Supabase). action 'pubkey' trả khóa CÔNG KHAI
//   → dán vào PUSH_VAPID_PUBLIC trong index.html. Xoá dòng 'vapid' = mọi máy phải bật lại thông báo.
//   SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY có sẵn trong môi trường function.
// • 22-12-2026 (Kiet: "khoan phần tự động, chỉ cảnh báo mình"): push_conf 'auto' = {"mode":"only","names":["HT Kiệt"]}
//   → bản tin sáng + tin sự kiện CHỈ gửi máy có tên trong danh sách. Mở lại cho mọi người: mode "all" (hoặc xoá dòng).
// • Khi deploy: ĐỂ NGUYÊN "Verify JWT" = BẬT (app dùng anon key dạng eyJ…; lịch 6h30 gửi kèm khóa đó, xem SQL).
//   Nếu sau này app đổi sang khóa sb_publishable_… thì mới phải tắt.
// • SQL đi kèm: supabase_push_2026-12-21.sql
// =====================================================================================
import webpush from "npm:web-push@3.6.7";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (o: unknown, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { ...CORS, "Content-Type": "application/json" } });
const env = (k: string) => (Deno.env.get(k) || "").trim();
const SB = env("SUPABASE_URL");
const SRK = env("SUPABASE_SERVICE_ROLE_KEY");
const clip = (s: unknown, n: number) => String(s ?? "").replace(/\s+\n/g, "\n").slice(0, n);

async function db(path: string, init: RequestInit = {}) {
  const r = await fetch(`${SB}/rest/v1/${path}`, {
    ...init,
    headers: { apikey: SRK, Authorization: `Bearer ${SRK}`, "Content-Type": "application/json", Prefer: "return=representation", ...(init.headers || {}) },
  });
  const txt = await r.text();
  let data: any = null;
  try { data = txt ? JSON.parse(txt) : null; } catch { data = txt; }
  return { ok: r.ok, status: r.status, data };
}
// khóa của app hợp lệ? (đọc thử 1 dòng bảng push_digest bằng chính khóa đó)
async function appKeyOk(key: string) {
  if (!key) return false;
  if (key === SRK) return true;
  const r = await fetch(`${SB}/rest/v1/push_digest?select=day&limit=1`, { headers: { apikey: key, Authorization: `Bearer ${key}` } });
  return r.ok;
}
// Cặp khóa VAPID: sinh 1 lần, 2 lượt gọi cùng lúc vẫn chỉ giữ 1 cặp (ignore-duplicates rồi đọc lại)
let _vapid: { publicKey: string; privateKey: string } | null = null;
async function getVapid() {
  if (_vapid) return _vapid;
  const read = async () => {
    const r = await db("push_conf?select=v&k=eq.vapid");
    const v = r.ok && Array.isArray(r.data) ? r.data[0]?.v : null;
    return v?.publicKey && v?.privateKey ? v : null;
  };
  _vapid = await read();
  if (!_vapid) {
    await db("push_conf?on_conflict=k", { method: "POST", body: JSON.stringify({ k: "vapid", v: webpush.generateVAPIDKeys() }), headers: { Prefer: "resolution=ignore-duplicates,return=minimal" } });
    _vapid = await read();
  }
  return _vapid;
}
// Ngày giờ Việt Nam (UTC+7)
function vnNow() { return new Date(Date.now() + 7 * 3600_000); }
function vnDay() { return vnNow().toISOString().slice(0, 10); }

type Sub = { endpoint: string; sub: any; staff_id: string; staff_name: string; role: string; fails: number };

// trả 0 = đã gửi; khác 0 = mã lỗi của máy chủ đẩy (Google / Apple), -1 = lỗi trong function
async function pushTo(s: Sub, payload: Record<string, unknown>): Promise<number> {
  try {
    await webpush.sendNotification(s.sub, JSON.stringify(payload), { TTL: 12 * 3600, urgency: "normal" });
    await db(`push_subs?endpoint=eq.${encodeURIComponent(s.endpoint)}`, { method: "PATCH", body: JSON.stringify({ last_ok: new Date().toISOString(), fails: 0 }), headers: { Prefer: "return=minimal" } });
    return 0;
  } catch (e: any) {
    const code = e?.statusCode || 0;
    if (code === 404 || code === 410) {   // máy đã gỡ app / tắt thông báo → xoá
      await db(`push_subs?endpoint=eq.${encodeURIComponent(s.endpoint)}`, { method: "DELETE", headers: { Prefer: "return=minimal" } });
    } else {
      await db(`push_subs?endpoint=eq.${encodeURIComponent(s.endpoint)}`, { method: "PATCH", body: JSON.stringify({ fails: (s.fails || 0) + 1 }), headers: { Prefer: "return=minimal" } });
    }
    console.error("push fail", code, String(e?.body || e?.message || e).slice(0, 200));
    return code || -1;
  }
}
const sendOne = async (s: Sub, payload: Record<string, unknown>) => (await pushTo(s, payload)) === 0;
async function allSubs(): Promise<Sub[]> {
  const r = await db("push_subs?select=endpoint,sub,staff_id,staff_name,role,fails&fails=lt.20");
  return r.ok && Array.isArray(r.data) ? r.data : [];
}
// Ai được nhận tin TỰ ĐỘNG. Không đọc được cấu hình → không gửi ai (thà thiếu tin còn hơn gửi nhầm thợ).
const nm = (x: unknown) => String(x ?? "").normalize("NFC").trim().toLowerCase();
async function autoRule(): Promise<{ all: boolean; names: string[] }> {
  const r = await db("push_conf?select=v&k=eq.auto");
  if (!r.ok || !Array.isArray(r.data)) return { all: false, names: [] };
  const v = r.data[0]?.v;
  if (!v || v.mode === "all") return { all: true, names: [] };
  return { all: false, names: (Array.isArray(v.names) ? v.names : []).map(nm).filter(Boolean) };
}
const inRule = (rule: { all: boolean; names: string[] }, s: Sub) => rule.all || rule.names.includes(nm(s.staff_name));
async function logSend(row: Record<string, unknown>) {
  return await db("push_log", { method: "POST", body: JSON.stringify(row) });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ ok: false, error: "Chỉ nhận POST" }, 405);
  if (!SB || !SRK) return json({ ok: false, error: "Thiếu SUPABASE_URL / SERVICE_ROLE_KEY" }, 500);
  const vapid = await getVapid();
  if (!vapid) return json({ ok: false, error: "Chưa có bảng push_conf — chạy supabase_push_2026-12-21.sql" }, 500);
  webpush.setVapidDetails("mailto:tech.manager@dhp-corp.com.vn", vapid.publicKey, vapid.privateKey);

  let body: any = {};
  try { body = await req.json(); } catch { body = {}; }
  const action = String(body?.action || "");
  const key = req.headers.get("apikey") || (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");

  // ---------- bản tin sáng: 1 lần / ngày ----------
  if (action === "digest") {
    const day = vnDay();
    if (vnNow().getUTCDay() === 0) return json({ ok: true, skipped: "Chủ nhật" });
    if (vnNow().getUTCHours() < 6) return json({ ok: true, skipped: "chưa tới 6h sáng" });   // gọi sớm không được chiếm lượt của bản tin 6h30
    const claim = await logSend({ kind: "digest", tag: "digest-" + day, title: "", body: "", sent: 0, failed: 0 });
    if (!claim.ok) return json({ ok: true, skipped: "đã gửi hôm nay", day });
    const d = await db(`push_digest?select=data&day=eq.${day}`);
    const data = (d.ok && Array.isArray(d.data) && d.data[0]?.data) || null;
    const rule = await autoRule();
    const subs = (await allSubs()).filter((s) => inRule(rule, s));
    const title = data?.title || "DHP — việc + hàng giao hôm nay";
    let sent = 0, failed = 0;
    for (const s of subs) {
      const text = (data?.people && s.staff_id && data.people[s.staff_id]) || data?.boss || data?.general || "Mở app xem việc hôm nay và hàng giao.";
      (await sendOne(s, { title, body: clip(text, 900), url: "./index.html", tag: "digest-" + day })) ? sent++ : failed++;
    }
    await db(`push_log?kind=eq.digest&tag=eq.digest-${day}`, { method: "PATCH", body: JSON.stringify({ title, body: data ? "có bản tin" : "không có bản tin — gửi câu chung", sent, failed }), headers: { Prefer: "return=minimal" } });
    return json({ ok: true, day, sent, failed, hasDigest: !!data });
  }

  if (!(await appKeyOk(key))) return json({ ok: false, error: "Khóa app không hợp lệ" }, 401);

  if (action === "pubkey") return json({ ok: true, publicKey: vapid.publicKey });

  // ---------- tin thử cho đúng máy vừa bật ----------
  if (action === "test") {
    const ep = String(body?.endpoint || "");
    const r = await db(`push_subs?select=endpoint,sub,staff_id,staff_name,role,fails&endpoint=eq.${encodeURIComponent(ep)}`);
    const s = r.ok && Array.isArray(r.data) ? r.data[0] : null;
    if (!s) return json({ ok: false, error: "Máy này chưa đăng ký thông báo" }, 404);
    const code = await pushTo(s, { title: "✓ Đã bật thông báo DHP", body: (s.staff_name ? s.staff_name + ": " : "") + (inRule(await autoRule(), s) ? "sáng 6h30 T2–T7 nhận việc + hàng giao; có đơn xong / giao / đổi hạn cũng báo ngay." : "máy nhận được thông báo. Tin tự động đang tạm dừng, khi mở lại máy này sẽ tự nhận."), url: "./index.html", tag: "test" });
    return json({ ok: code === 0, code });
  }

  // ---------- tin sự kiện ----------
  if (action === "send") {
    const since = new Date(Date.now() - 24 * 3600_000).toISOString();
    const cnt = await db(`push_log?select=id&kind=eq.send&at=gte.${since}`, { headers: { Prefer: "count=exact" } });
    if (Array.isArray(cnt.data) && cnt.data.length >= 80) return json({ ok: false, error: "Vượt 80 tin / 24 giờ" }, 429);
    const title = clip(body?.title || "DHP Manager", 120);
    const text = clip(body?.body || "", 900);
    if (!text) return json({ ok: false, error: "Thiếu nội dung" }, 400);
    const to = body?.to;
    const rule = await autoRule();
    let subs = (await allSubs()).filter((s) => inRule(rule, s));
    if (Array.isArray(to) && to.length) subs = subs.filter((s) => to.includes(s.staff_id));
    const skip = String(body?.skipEndpoint || "");
    if (skip) subs = subs.filter((s) => s.endpoint !== skip);   // không báo lại cho chính máy vừa bấm
    let sent = 0, failed = 0;
    for (const s of subs) (await sendOne(s, { title, body: text, url: String(body?.url || "./index.html"), tag: clip(body?.tag || "", 60) })) ? sent++ : failed++;
    await logSend({ kind: "send", tag: clip(body?.tag || "", 60), title, body: text.slice(0, 300), sent, failed });
    return json({ ok: true, sent, failed });
  }

  return json({ ok: false, error: "action không rõ" }, 400);
});
