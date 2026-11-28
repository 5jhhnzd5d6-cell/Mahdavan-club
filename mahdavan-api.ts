// MAHDAVAN CLUB - one Edge Function (name it: mahdavan-api)
// Public:  form_submit   (no phone verification — just records a pending profile)
// Owner:   sub_list, sub_decide, sms_booking, sms_test   (needs the logged-in owner's token)
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";

const SUPA_URL = Deno.env.get("SUPABASE_URL")!;
const SVC = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const MELI_KEY = Deno.env.get("MELI_KEY") ?? "";
const MELI_USER = Deno.env.get("MELI_USER") ?? ""; // optional fallback (username + API key as password)
const OWNER_EMAIL = (Deno.env.get("OWNER_EMAIL") ?? "").toLowerCase(); // optional extra lock
const BODY_BOOK = Number(Deno.env.get("MELI_BODY_BOOK") ?? "589010");
const DAILY_CAP = Number(Deno.env.get("SMS_DAILY_CAP") ?? "100");

const db = createClient(SUPA_URL, SVC, { auth: { persistSession: false } });
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type, apikey, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (o: unknown, s = 200) =>
  new Response(JSON.stringify(o), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });
const err = (s: number, code: string) => json({ ok: false, error: code, message: code }, s);

function normPhone(raw: unknown): string {
  let s = String(raw ?? "").replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 1776))
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 1632)).replace(/[^\d+]/g, "");
  if (s.startsWith("+98")) s = "0" + s.slice(3);
  else if (s.startsWith("0098")) s = "0" + s.slice(4);
  else if (/^98\d{10}$/.test(s)) s = "0" + s.slice(2);
  else if (/^9\d{9}$/.test(s)) s = "0" + s;
  return s;
}
const validPhone = (p: string) => /^09\d{9}$/.test(p);
const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();

// ---- SMS via Melipayamak (shared service line, template = bodyId) ----
async function sendShared(to: string, bodyId: number, args: string[]) {
  let raw = "", via = "";
  try {
    via = "console";
    const r = await fetch(`https://console.melipayamak.com/api/send/shared/${MELI_KEY}`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ bodyId, to, args }),
    });
    raw = await r.text();
    let j: any = null; try { j = JSON.parse(raw); } catch { /* not json */ }
    if (r.ok && Number(j?.recId) > 1000) return { ok: true, raw: raw.slice(0, 300), via };
  } catch (e) { raw = "console: " + String(e).slice(0, 150); }
  if (MELI_USER) {
    try {
      via = "rest";
      const body = new URLSearchParams({ username: MELI_USER, password: MELI_KEY, text: args.join(";"), to, bodyId: String(bodyId) });
      const r = await fetch("https://rest.payamak-panel.com/api/SendSMS/BaseServiceNumber", { method: "POST", body });
      const t = await r.text(); raw += " | rest: " + t;
      let j: any = null; try { j = JSON.parse(t); } catch { /* ignore */ }
      if (r.ok && Number(j?.Value) > 1000) return { ok: true, raw: raw.slice(0, 300), via };
    } catch (e) { raw += " | rest: " + String(e).slice(0, 100); }
  }
  return { ok: false, raw: raw.slice(0, 300), via };
}
async function logSms(phone: string, kind: string, ok: boolean, provider: string) {
  await db.from("sms_log").insert({ phone, kind, ok, provider: provider.slice(0, 300) });
}
async function capReached() {
  const { count } = await db.from("sms_log").select("id", { count: "exact", head: true }).gte("created_at", iso(24 * 3600e3));
  return (count ?? 0) >= DAILY_CAP;
}
async function isOwner(req: Request) {
  const tk = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!tk) return false;
  const { data, error } = await db.auth.getUser(tk);
  if (error || !data?.user) return false;
  return !OWNER_EMAIL || (data.user.email ?? "").toLowerCase() === OWNER_EMAIL;
}

const SOURCES = ["friends", "instagram", "search", "referral", "other"];

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return err(405, "method");
  let b: any = {};
  try { b = await req.json(); } catch { return err(400, "json"); }
  const action = String(b.action ?? "");

  try {
    // ================= public =================
    // No phone verification: the owner reviews every submission (status "pending")
    // before it reaches a customer's profile, so a wrong or fake number just sits
    // unapproved and does nothing.
    if (action === "form_submit") {
      const phone = normPhone(b.phone);
      if (!validPhone(phone)) return err(400, "phone");
      // basic spam guard: one new submission per phone per 2 minutes
      const { data: recent } = await db.from("form_submissions").select("id").eq("phone", phone)
        .gte("created_at", iso(2 * 60e3)).limit(1);
      if (recent && recent.length) return err(429, "too_many");
      const name = String(b.name_fa ?? "").replace(/\s+/g, " ").trim();
      const y = Number(b.bday_y), m = Number(b.bday_m), d = Number(b.bday_d);
      if (name.length < 2 || name.length > 60) return err(400, "name");
      if (!(y >= 1300 && y <= 1420) || !(m >= 1 && m <= 12) || !(d >= 1 && d <= 31)) return err(400, "bday");
      let insta = String(b.instagram ?? "").trim().replace(/^@/, "");
      if (insta && !/^[A-Za-z0-9._]{1,30}$/.test(insta)) return err(400, "insta");
      const src = SOURCES.includes(String(b.source)) ? String(b.source) : null;
      await db.from("form_submissions").delete().eq("phone", phone).eq("status", "pending");
      const { error } = await db.from("form_submissions").insert({ phone, name_fa: name, bday_y: y, bday_m: m, bday_d: d, instagram: insta || null, source: src });
      return error ? err(500, "save") : json({ ok: true });
    }

    // ================= owner only =================
    if (["sub_list", "sub_decide", "sms_booking", "sms_test"].includes(action)) {
      if (!(await isOwner(req))) return err(401, "auth");

      if (action === "sub_list") {
        const { data } = await db.from("form_submissions").select("*").eq("status", "pending").order("created_at", { ascending: true }).limit(100);
        return json({ ok: true, items: data ?? [] });
      }
      if (action === "sub_decide") {
        const st = b.status === "approved" ? "approved" : "rejected";
        await db.from("form_submissions").update({ status: st, decided_at: new Date().toISOString() }).eq("id", String(b.id));
        return json({ ok: true });
      }
      const phone = normPhone(b.phone);
      if (!validPhone(phone)) return err(400, "phone");
      if (await capReached()) return err(429, "busy");
      const date = String(b.date ?? "").slice(0, 30), time = String(b.time ?? "").slice(0, 10);
      if (!date || !time) return err(400, "args");
      const r = await sendShared(phone, BODY_BOOK, [date, time]);
      await logSms(phone, action === "sms_test" ? "test" : "booking", r.ok, r.raw);
      return json({ ok: r.ok, raw: r.raw, via: r.via, message: r.ok ? undefined : r.raw }, r.ok ? 200 : 502);
    }
    return err(400, "action");
  } catch (e) {
    console.error(String(e));
    return err(500, "server");
  }
});
