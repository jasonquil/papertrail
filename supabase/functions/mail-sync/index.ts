// Paper Trail email sync, done by the server (like Spiro): every email the team sends to or gets from a contact is saved
// on that contact's account within seconds, without anyone having Paper Trail open.
//
// How it works:
//  - Microsoft pings this function the moment an email lands in, or leaves, a teammate's mailbox ("notify"), and it saves
//    the new emails. Pings are set up per mailbox and renewed automatically (Microsoft makes them expire every few days).
//  - A check every 5 minutes ("cron") catches anything a ping missed, and renews the pings.
//  - Opening an email in Paper Trail ("view", "file") reads the whole email live from the mailbox it's in, formatting,
//    pictures and attachments included. Only a short preview is stored, so the database stays small.
//
// Deploy in Supabase → Edge Functions → name it "mail-sync" → turn OFF "Verify JWT" (Microsoft can't sign in; the schedule
// uses CRON_SECRET and people use their own Paper Trail sign-in, both checked here).
// Uses the same secrets as journey-send: MS_TENANT_ID, MS_CLIENT_ID, MS_CLIENT_SECRET, CRON_SECRET.
// Needs the Mail.Read application permission (admin consent) and supabase-update-10.sql.
import { createClient } from "npm:@supabase/supabase-js@2.57.4";

const env = (k: string) => Deno.env.get(k) || "";
const secretKeys = (() => { try { return JSON.parse(env("SUPABASE_SECRET_KEYS") || "{}"); } catch { return {}; } })();
const KEY = env("SUPABASE_SERVICE_ROLE_KEY") || secretKeys.default || Object.values(secretKeys)[0] || "";
const URL_ = env("SUPABASE_URL");
let sb = createClient(URL_, String(KEY));
type Rec = Record<string, any>;
// deno-lint-ignore no-explicit-any
export function __set(o: { sb?: any; fetch?: typeof fetch; member?: (auth: string) => Promise<boolean> }) { if (o.sb) sb = o.sb; if (o.fetch) F = o.fetch; if (o.member) isMember = o.member; }   // for tests
let F: typeof fetch = (...a) => fetch(...a);
let isMember = async (auth: string) => { const m = await createClient(URL_, env("SUPABASE_ANON_KEY") || String(KEY), { global: { headers: { Authorization: auth } } }).rpc("is_member"); return !m.error && !!m.data; };

const NOTIFY_URL = URL_.replace(/\/$/, "") + "/functions/v1/mail-sync";
const TIME_BUDGET_MS = 100_000;          // Supabase stops a function at about 150 s
const SUB_HOURS = 70;                    // each ping subscription lasts about 3 days...
const RENEW_HOURS = 30;                  // ...and is renewed once it has less than this left
const PAGE = 100;
const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization, content-type, apikey, x-client-info", "access-control-allow-methods": "POST, OPTIONS" };
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json", ...CORS } });

// ---------- the same helpers as the app (so the server and the browser give an email the same id) ----------
const emKeyOf = (v: unknown) => String(v || "").trim().toLowerCase();
export const emActId = (coId: string, m: { key?: string; id: string }) => { const k = coId + "|" + (m.key || m.id); let h = 2166136261; for (let i = 0; i < k.length; i++) { h ^= k.charCodeAt(i); h = Math.imul(h, 16777619); } let h2 = 5381; for (let i = 0; i < k.length; i++) h2 = (Math.imul(h2, 33) ^ k.charCodeAt(i)) >>> 0; return "em" + (h >>> 0).toString(36) + h2.toString(36); };
export const subjKey = (t: unknown) => String(t || "").split("\n")[0].replace(/^(Sent|Received):\s*/i, "").replace(/\s+/g, " ").trim().toLowerCase();
const okAddr = (e: string) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e);
const addr = (x: Rec | undefined) => String(x?.emailAddress?.address || "").trim().toLowerCase();
export function norm(m: Rec) {
  const at = Date.parse(m.receivedDateTime || m.sentDateTime || "") || 0;
  const summary = String(m.bodyPreview || "").split(/\r?\n/).filter((l) => !/EXTERNAL EMAIL|originated from outside your organization|Do not click links or open attachments/i.test(l)).join(" ").replace(/\s+/g, " ").trim().slice(0, 280);
  return { id: String(m.id), key: emKeyOf(m.internetMessageId), subject: String(m.subject || "(no subject)"), sender: addr(m.from) || addr(m.sender), recipients: [...(m.toRecipients || []), ...(m.ccRecipients || [])].map(addr).filter(Boolean) as string[], at, summary };
}

// ---------- Microsoft Graph, as the app itself ----------
let tok = { v: "", exp: 0 };
async function graphToken() {
  if (tok.v && Date.now() < tok.exp) return tok.v;
  if (!env("MS_TENANT_ID") || !env("MS_CLIENT_ID") || !env("MS_CLIENT_SECRET")) throw new Error("The MS_TENANT_ID, MS_CLIENT_ID and MS_CLIENT_SECRET secrets are missing.");
  const r = await F(`https://login.microsoftonline.com/${env("MS_TENANT_ID")}/oauth2/v2.0/token`, { method: "POST", body: new URLSearchParams({ client_id: env("MS_CLIENT_ID"), client_secret: env("MS_CLIENT_SECRET"), grant_type: "client_credentials", scope: "https://graph.microsoft.com/.default" }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error("Microsoft sign-in failed: " + String(j.error_description || j.error || r.status).split("\r\n")[0].replace(/^AADSTS\d+:\s*/, ""));
  tok = { v: j.access_token, exp: Date.now() + (j.expires_in - 120) * 1000 };
  return tok.v;
}
async function graph(path: string, init: RequestInit = {}) {
  const r = await F(path.startsWith("https://") ? path : "https://graph.microsoft.com/v1.0" + path, { ...init, headers: { authorization: "Bearer " + (await graphToken()), ...(init.body ? { "content-type": "application/json" } : {}), ...(init.headers || {}) } });
  if (!r.ok) {
    const j = await r.json().catch(() => ({}));
    const msg = (j.error && j.error.message) || `Outlook returned ${r.status}`;
    throw Object.assign(new Error(r.status === 403 || /Access is denied/i.test(msg) ? `Outlook refused (${msg}). Check that Mail.Read has admin consent.` : msg), { status: r.status });
  }
  return r.status === 202 || r.status === 204 ? {} : r.json();
}

// ---------- records ----------
async function one(col: string, id: string): Promise<Rec | null> {
  const { data, error } = await sb.from("records").select("data").eq("col", col).eq("id", id).maybeSingle();
  if (error) throw new Error(`Reading ${col}: ${error.message}`);
  return data ? data.data : null;
}
async function save(col: string, id: string, data: Rec) {
  const { error } = await sb.from("records").upsert({ col, id, data }, { onConflict: "col,id" });
  if (error) throw new Error(`Saving ${col}: ${error.message}`);
}
async function ids(col: string, list: string[]) {
  const out = new Set<string>();
  for (let i = 0; i < list.length; i += 200) { const { data, error } = await sb.from("records").select("id").eq("col", col).in("id", list.slice(i, i + 200)); if (error) throw new Error(`Reading ${col}: ${error.message}`); for (const r of data || []) out.add(r.id); }
  return out;
}
async function people() {
  const { data, error } = await sb.from("profiles").select("id,name,email,role,active");
  if (error) throw new Error("Reading people: " + error.message);
  return (data || []).filter((p: Rec) => p.active !== false && p.role !== "user" && okAddr(String(p.email || "").toLowerCase()) && !/@former\.papertrail\.invalid$/i.test(p.email));
}
const clientState = async () => { const h = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("pt-mail|" + env("CRON_SECRET")))); return Array.from(h, (b) => b.toString(16).padStart(2, "0")).join("").slice(0, 64); };

// ---------- saving one mailbox's new emails ----------
const SEL_FULL = "$select=id,internetMessageId,subject,from,sender,toRecipients,ccRecipients,receivedDateTime,sentDateTime,bodyPreview,isDraft";
// with only Mail.ReadBasic.All (no Mail.Read yet) Outlook won't give the preview line: sync without it rather than not at all
let SEL = SEL_FULL;
// the emails in a batch that go with a contact: which contact and account, and whether they're already saved
export async function saveBatch(p: Rec, msgs: Rec[]) {
  const me = String(p.email).toLowerCase();
  const ms = msgs.filter((m) => !m.isDraft).map(norm).filter((m) => m.at);
  const addrs = [...new Set(ms.flatMap((m) => [m.sender, ...m.recipients]).filter((a) => a && a !== me && okAddr(a)))];
  if (!addrs.length) return 0;
  const { data: cts, error } = await sb.rpc("pt_contacts_by_emails", { p: addrs });
  if (error) throw new Error(/pt_contacts_by_emails|function/i.test(error.message || "") ? "Run supabase-update-10.sql first." : "Finding contacts: " + error.message);
  const live = await ids("companies", [...new Set((cts || []).map((c: Rec) => c.company_id).filter(Boolean))] as string[]);
  const byAddr = new Map<string, Rec>();
  for (const c of cts || []) if (c.company_id && live.has(c.company_id)) for (const a of [c.email, c.email2]) if (a && !byAddr.has(a)) byAddr.set(a, c);
  type Hit = { m: ReturnType<typeof norm>; inbound: boolean; ct: Rec; co: string; id: string };
  const hits: Hit[] = [];
  for (const m of ms) {
    const inbound = byAddr.has(m.sender);
    if (!inbound && m.sender !== me) continue;   // a teammate's email you were copied on: their mailbox saves it
    const a = inbound ? m.sender : m.recipients.find((x) => byAddr.has(x)); if (!a) continue;
    const ct = byAddr.get(a)!; hits.push({ m, inbound, ct, co: ct.company_id, id: emActId(ct.company_id, m) });
  }
  if (!hits.length) return 0;
  // already on the timeline (or deleted on purpose, so it stays deleted): by id, by this mailbox's email id, or the same
  // subject within two minutes (saved by hand); emails Paper Trail sent itself get linked to their Outlook copy instead
  const have = await ids("activities", hits.map((h) => h.id));
  const gone = await ids("trash", hits.map((h) => "activities~" + h.id));
  const lo = Math.min(...hits.map((h) => h.m.at)) - 15 * 60000, hi = Math.max(...hits.map((h) => h.m.at)) + 15 * 60000;
  const { data: near, error: e2 } = await sb.from("records").select("id,data").eq("col", "activities").in("data->>companyId", [...new Set(hits.map((h) => h.co))]).eq("data->>type", "email").gte("data->>at", String(lo)).lte("data->>at", String(hi));
  if (e2) throw new Error("Reading activities: " + e2.message);
  const { data: tr } = await sb.from("records").select("mid:data->data->>emailId").eq("col", "trash").in("data->data->>emailId", hits.map((h) => h.m.id));
  const trashedMid = new Set((tr || []).map((r: Rec) => r.mid));
  const rows: Rec[] = [], now = Date.now(), used = new Set<string>();
  for (const h of hits) {
    if (have.has(h.id) || gone.has("activities~" + h.id) || trashedMid.has(h.m.id)) continue;
    const same = (near || []).filter((r: Rec) => r.data.companyId === h.co);
    if (same.some((r: Rec) => r.data.emailId === h.m.id || (h.m.key && r.data.emailKey === h.m.key))) continue;
    if (!h.inbound) {
      const pt = same.find((r: Rec) => !r.data.emailId && !used.has(r.id) && subjKey(r.data.text) === subjKey(h.m.subject) && Math.abs((r.data.at || 0) - h.m.at) < 15 * 60000);
      if (pt) { used.add(pt.id); const cur = await one("activities", pt.id); if (cur && !cur.emailId) await save("activities", pt.id, { ...cur, emailId: h.m.id, ...(h.m.key ? { emailKey: h.m.key } : {}), updatedAt: now }); continue; }
    }
    if (same.some((r: Rec) => /^Received:/i.test(String(r.data.text || "")) === h.inbound && subjKey(r.data.text) === subjKey(h.m.subject) && Math.abs((r.data.at || 0) - h.m.at) < 120000)) continue;
    rows.push({ col: "activities", id: h.id, data: { type: "email", at: h.m.at, by: p.id, text: `${h.inbound ? "Received" : "Sent"}: ${h.m.subject}${h.m.summary ? "\n" + h.m.summary : ""}`, companyId: h.co, contactId: h.ct.id, emailId: h.m.id, ...(h.m.key ? { emailKey: h.m.key } : {}), createdAt: now, updatedAt: now, createdBy: p.id } });
  }
  const fresh = rows.filter((r, i) => rows.findIndex((x) => x.id === r.id) === i);
  if (!fresh.length) return 0;
  // never overwrites: if the browser (or another ping) saved the same email a moment ago, theirs stays
  const { error: e3 } = await sb.from("records").upsert(fresh, { onConflict: "col,id", ignoreDuplicates: true });
  if (e3) throw new Error("Saving emails: " + e3.message);
  return fresh.length;
}

// one mailbox, from where it left off; stops before the time budget and carries on next time
async function syncOne(p: Rec, until: number) {
  const key = "mailsync-" + p.id;
  const st = (await one("meta", key)) || {};
  // a mailbox the browser was already syncing carries on from there; a new one starts at the beginning, like the browser did
  let since = +st.since || 0, next = st.src === "server" ? String(st.next || "") : "", n = +st.n || 0, saved = +st.saved || 0, err = "";
  const base = { name: p.name || "", email: p.email, src: "server" };
  try {
    for (let pages = 0; Date.now() < until && pages < 50; pages++) {
      const url = next || `/users/${encodeURIComponent(p.email)}/messages?$filter=${encodeURIComponent(`receivedDateTime ge ${new Date(Math.max(0, since - 60000)).toISOString()}`)}&$orderby=receivedDateTime asc&$top=${PAGE}&${SEL}`;
      let r: Rec;
      try { r = await graph(url); }
      catch (e) { if ((e as Rec).status !== 403 || !SEL.includes("bodyPreview") || next) throw e; SEL = SEL.replace(",bodyPreview", ""); pages--; continue; }
      const items: Rec[] = r.value || [];
      saved += await saveBatch(p, items);
      n += items.length;
      const last = items.length ? Date.parse(items[items.length - 1].receivedDateTime || "") || 0 : 0;
      since = Math.max(since, last); next = r["@odata.nextLink"] || "";
      if (!next) break;
      // a long catch-up saves its place every 10 pages, so a stopped run picks up close to where it was
      if (pages % 10 === 9) await save("meta", key, { ...base, status: "running", since, next, done: false, n, saved, err: "", at: Date.now() });
    }
  } catch (e) { err = String((e as Error).message || e); }
  // every open Paper Trail used to hear about this write every 5 minutes for everyone; now it's only written when
  // something changed, plus once every 10 minutes so the app can tell the server sync is still running
  const rec = { ...base, status: err ? "error" : next ? "running" : "idle", since, next, done: !next && !err, n, saved, err };
  const same = ["status", "since", "next", "done", "saved", "err", "src", "email", "name"].every((k) => (st as Rec)[k] === (rec as Rec)[k]);
  if (!same || Date.now() - (+st.at || 0) > 10 * 60000) await save("meta", key, { ...rec, at: Date.now() });
  return { who: p.email, err, more: !!next };
}

// ---------- the pings (Graph change notifications) ----------
async function renewPings(ps: Rec[]) {
  const subs: Rec = (await one("meta", "mailsubs")) || {};
  const before = JSON.stringify(subs);
  const cs = await clientState(), out: string[] = [];
  const exp = () => new Date(Date.now() + SUB_HOURS * 3600e3).toISOString();
  for (const p of ps) {
    const s = subs[p.id];
    try {
      if (s && s.id && s.exp - Date.now() > RENEW_HOURS * 3600e3 && s.email === p.email) continue;
      if (s && s.id && s.email === p.email) {
        try { const r = await graph(`/subscriptions/${s.id}`, { method: "PATCH", body: JSON.stringify({ expirationDateTime: exp() }) }); subs[p.id] = { ...s, exp: Date.parse(r.expirationDateTime) }; continue; }
        catch (e) { if ((e as Rec).status !== 404) throw e; }
      }
      const r = await graph("/subscriptions", { method: "POST", body: JSON.stringify({ changeType: "created", notificationUrl: NOTIFY_URL, resource: `users/${p.email}/messages`, expirationDateTime: exp(), clientState: cs }) });
      subs[p.id] = { id: r.id, email: p.email, exp: Date.parse(r.expirationDateTime), err: "" };
    } catch (e) { subs[p.id] = { ...(s || {}), err: String((e as Error).message || e), errAt: Date.now() }; out.push(`${p.email}: ${(e as Error).message}`); }
  }
  for (const id of Object.keys(subs)) if (!ps.some((p) => p.id === id)) { try { if (subs[id].id) await graph(`/subscriptions/${subs[id].id}`, { method: "DELETE" }); } catch { /* already gone */ } delete subs[id]; }
  if (JSON.stringify(subs) !== before) await save("meta", "mailsubs", subs);
  return out;
}

// ---------- a contact added (or given a new email) after their emails went by ----------
// The regular sync only reads new mail, so emails a teammate traded with someone before they were a contact would never
// show. When a contact is added or changed, look up that address in every mailbox and save what's there (like Spiro).
const BF_START = "2026-12-01T00:00:00Z";   // the first run catches contacts added since the browser syncs began
export async function backfill(ps: Rec[], until: number) {
  const st: Rec = (await one("meta", "mailbf")) || { at: BF_START, queue: [] };
  const queue: string[] = Array.isArray(st.queue) ? st.queue : [];
  let at = String(st.at || BF_START), err = "", done = +st.done || 0;
  // contacts changed since last time (oldest first, so a long list is worked through over a few runs)
  for (let i = 0; i < 20; i++) {
    const { data, error } = await sb.from("records").select("updated_at,email:data->>email,email2:data->>email2").eq("col", "contacts").gt("updated_at", at).order("updated_at", { ascending: true }).limit(500);
    if (error) throw new Error("Reading contacts: " + error.message);
    for (const c of data || []) { for (const a of [c.email, c.email2]) { const e = String(a || "").trim().toLowerCase(); if (okAddr(e) && !queue.includes(e)) queue.push(e); } at = c.updated_at; }
    if (!data || data.length < 500) break;
  }
  const team = new Set(ps.map((p) => String(p.email).toLowerCase()));
  while (queue.length && Date.now() < until && !err) {
    const a = queue[queue.length - 1];   // newest first: the contacts people just added are the ones they're looking at
    if (!team.has(a) && !/@allpointsprotects\.com$/i.test(a)) {
      for (const p of ps) {
        let url = `/users/${encodeURIComponent(p.email)}/messages?$search=${encodeURIComponent(`"${a.replace(/"/g, "")}"`)}&$top=100&${SEL}`;
        try { for (let pg = 0; url && pg < 10; pg++) { const r = await graph(url); await saveBatch(p, r.value || []); url = r["@odata.nextLink"] || ""; } }
        catch (e) { if ((e as Rec).status === 403 && SEL.includes("bodyPreview")) { SEL = SEL.replace(",bodyPreview", ""); err = "retry"; break; } if (![404, 400].includes((e as Rec).status)) { err = String((e as Error).message || e); break; } }
      }
    }
    if (err === "retry") { err = ""; continue; }
    if (!err) { queue.pop(); done++; }
  }
  const nextBf = { at, queue, done, err };
  if (JSON.stringify(nextBf) !== JSON.stringify({ at: st.at, queue: st.queue || [], done: +st.done || 0, err: st.err || "" })) await save("meta", "mailbf", nextBf);
  return { left: queue.length, err };
}

export async function runCron() {
  const until = Date.now() + TIME_BUDGET_MS;
  const ps = await people();
  const pingErrs = await renewPings(ps).catch((e) => [String(e.message || e)]);
  const results = [];
  for (const p of ps) { if (Date.now() > until) break; results.push(await syncOne(p, until)); }
  const bf = Date.now() < until ? await backfill(ps, until).catch((e) => ({ left: -1, err: String(e.message || e) })) : null;
  return { results, pingErrs, backfill: bf };
}

async function onNotify(body: Rec) {
  const cs = await clientState();
  const subs: Rec = (await one("meta", "mailsubs")) || {};
  const who = new Set<string>();
  for (const n of body.value || []) {
    if (n.clientState !== cs) continue;   // not from our subscriptions
    const pid = Object.keys(subs).find((k) => subs[k].id === n.subscriptionId); if (pid) who.add(pid);
  }
  if (!who.size) return;
  const until = Date.now() + TIME_BUDGET_MS;
  const ps = (await people()).filter((p) => who.has(p.id));
  for (const p of ps) await syncOne(p, until);
}

// ---------- opening an email: the whole thing, live from the mailbox ----------
async function findMsg(a: Rec, ps: Rec[]) {
  const owner = ps.find((p) => p.id === a.by);
  const tries: [string, string][] = [];
  if (owner && a.emailId) tries.push([owner.email, a.emailId]);
  for (const [mb, mid] of tries) { try { return { mb, m: await graph(`/users/${encodeURIComponent(mb)}/messages/${encodeURIComponent(mid)}?$select=body,bodyPreview,subject,from,toRecipients,ccRecipients,sentDateTime,receivedDateTime,webLink,hasAttachments,internetMessageId`) }; } catch (e) { if (![404, 400].includes((e as Rec).status)) throw e; } }
  // moved, or saved by someone who's gone: look for a copy of the same email in each teammate's mailbox
  const key = String(a.emailKey || "");
  if (key) for (const p of [owner, ...ps.filter((x) => x !== owner)].filter(Boolean) as Rec[]) {
    try {
      const r = await graph(`/users/${encodeURIComponent(p.email)}/messages?$filter=${encodeURIComponent(`internetMessageId eq '${key.replace(/'/g, "''")}'`)}&$top=1&$select=id`);
      const id = r.value && r.value[0] && r.value[0].id; if (id) return { mb: p.email, m: await graph(`/users/${encodeURIComponent(p.email)}/messages/${encodeURIComponent(id)}?$select=body,bodyPreview,subject,from,toRecipients,ccRecipients,sentDateTime,receivedDateTime,webLink,hasAttachments,internetMessageId`) };
    } catch { /* not in this mailbox */ }
  }
  return null;
}
async function view(aid: string, fileId?: string) {
  const a = await one("activities", aid);
  if (!a || a.type !== "email") return json({ error: "That email isn't on the timeline anymore." }, 404);
  const ps = await people();
  const hit = await findMsg(a, ps);
  if (!hit) return json({ error: "This email isn't in anyone's Outlook anymore (it may have been deleted).", gone: true }, 404);
  const base = `/users/${encodeURIComponent(hit.mb)}/messages/${encodeURIComponent(hit.m.id)}`;
  if (fileId) { const f = await graph(`${base}/attachments/${encodeURIComponent(fileId)}`); return json({ name: f.name, contentType: f.contentType, contentBytes: f.contentBytes }); }
  let files: Rec[] = []; const cids: Record<string, string> = {};
  if (hit.m.hasAttachments || /\bcid:/i.test(hit.m.body?.content || "")) {
    const all: Rec[] = (await graph(`${base}/attachments?$select=id,name,size,contentType,isInline`).catch(() => ({ value: [] }))).value || [];
    files = all.filter((f) => !f.isInline).map((f) => ({ id: f.id, name: f.name, size: f.size, contentType: f.contentType }));
    if (/\bcid:/i.test(hit.m.body?.content || "")) {
      let budget = 4 * 1048576;
      for (const f of all.filter((f) => f.isInline || /^image\//i.test(f.contentType || "")).slice(0, 15)) {
        if ((f.size || 0) > budget) continue; budget -= f.size || 0;
        try { const x = await graph(`${base}/attachments/${encodeURIComponent(f.id)}`); if (x.contentBytes && /^image\//i.test(x.contentType || "")) { const u = `data:${x.contentType};base64,${x.contentBytes}`; if (x.contentId) cids[String(x.contentId).replace(/^<|>$/g, "").toLowerCase()] = u; if (x.name) cids["name:" + String(x.name).toLowerCase()] = u; } } catch { /* skip that picture */ }
      }
    }
  }
  const { body, bodyPreview, subject, from, toRecipients, ccRecipients, sentDateTime, receivedDateTime, webLink } = hit.m;
  return json({ body, bodyPreview, subject, from, toRecipients, ccRecipients, sentDateTime, receivedDateTime, webLink: hit.mb === (ps.find((p) => p.id === a.by) || {}).email ? webLink : "", files, cids });
}

// ---------- the door ----------
export async function handle(req: Request) {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  const u = new URL(req.url);
  // Microsoft checking the address when a ping is set up: echo the token back, as plain text
  const vt = u.searchParams.get("validationToken");
  if (vt) return new Response(vt, { status: 200, headers: { "content-type": "text/plain" } });
  if (req.method !== "POST") return json({ error: "Use POST" }, 405);
  const body = await req.json().catch(() => ({}));
  // a ping from Microsoft: answer right away (it wants a reply within 3 seconds) and save the emails after
  if (Array.isArray(body.value) && body.value.some((n: Rec) => n && n.subscriptionId)) {
    const job = onNotify(body).catch((e) => console.error("mail-sync notify:", e));
    // deno-lint-ignore no-explicit-any
    const rt = (globalThis as any).EdgeRuntime; if (rt && rt.waitUntil) rt.waitUntil(job); else await job;
    return new Response(null, { status: 202 });
  }
  if (env("CRON_SECRET") && req.headers.get("x-cron-secret") === env("CRON_SECRET")) {
    try { return json(await runCron()); } catch (e) { return json({ error: String((e as Error).message || e) }, 500); }
  }
  // someone in the app opening an email: must be a signed-in team member
  const auth = req.headers.get("authorization") || "";
  if (!/^Bearer\s+\S+/.test(auth)) return json({ error: "Not allowed" }, 401);
  if (!(await isMember(auth))) return json({ error: "Not allowed" }, 403);
  try {
    if (body.mode === "view" || body.mode === "file") return await view(String(body.aid || ""), body.mode === "file" ? String(body.fileId || "") : undefined);
    if (body.mode === "status") return json({ subs: (await one("meta", "mailsubs")) || {} });
    return json({ error: "Unknown request" }, 400);
  } catch (e) { return json({ error: String((e as Error).message || e) }, 500); }
}
if (!env("MAIL_SYNC_TEST")) Deno.serve(handle);
