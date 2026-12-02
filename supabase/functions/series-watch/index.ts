// Наше кіно — daily server check of series and upcoming titles. Runs on a schedule (pg_cron, see supabase/series-watch.sql), so it works
// even when nobody opens the site. For every series it refreshes the TMDB data the site shows (seasons, next episode,
// where to watch). For the series you follow — in «Переглянуті» or «Дивимось» — it sends a phone notification to both
// of you when a new episode or season comes out.
//   «Переглянуті»: every new episode after the last one that had aired when you marked the series watched.
//   «Дивимось»:   a new episode, but only if you had caught up (no ping for a show you are three seasons behind on).
// alert_s / alert_e remember the last aired episode already accounted for, so each release is announced once.
// It also watches unwatched titles that are not out yet (official TMDB date: a film's release date, a series' first
// episode) and announces the day they come out — not to whoever voted «Ні» on it, and to nobody if both did.
// release_note: "pending" = was unreleased when checked, "done" = released (announced or already out).
// Called with the shared hook_secret (same as "notify"). POST {"dry": true} reports what it would do and changes nothing.
import webpush from "npm:web-push@3.6.7";
import { createClient } from "npm:@supabase/supabase-js@2.45.4";

type Lang = "uk" | "en";
type Ep = { s: number; e: number };
type Row = {
  id: string; tmdb_id: number; media_type: "movie" | "tv"; name_en: string; name_ua: string; watched: boolean; watched_at: string | null;
  aleks: string; alina: string; created_at: string; release_note: string | null;
  next_s: number | null; next_e: number | null; seen_s: number | null; seen_e: number | null;
  alert_s: number | null; alert_e: number | null;
};

const cmp = (a: Ep, b: Ep) => a.s - b.s || a.e - b.e;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function tmdb(key: string, path: string, params: Record<string, string> = {}) {
  const u = new URL("https://api.themoviedb.org/3" + path);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  const headers: Record<string, string> = { accept: "application/json" };
  if (key.startsWith("eyJ")) headers.Authorization = "Bearer " + key; else u.searchParams.set("api_key", key);
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await fetch(u, { headers, signal: AbortSignal.timeout(10_000) });
    if (r.status === 429) { await sleep(1500 * (attempt + 1)); continue; }
    if (!r.ok) throw new Error(`tmdb ${r.status} ${path}`);
    return await r.json();
  }
  throw new Error(`tmdb 429 ${path}`);
}

// ---- same shapes the site builds in app.js (providersFrom / tvInfoFrom) ----
const provName = (n: string) => String(n || "").replace(/\s+(basic |standard )?with ads$/i, "").replace(/\s+(amazon|apple tv|roku premium) channel$/i, "")
  .replace(/^Amazon Prime Video$/i, "Prime Video").replace(/^Disney Plus$/i, "Disney+").trim();
function providersFrom(d: any) {
  const pl = d?.["watch/providers"]?.results?.PL;
  if (!pl) return { sub: [], paid: false };
  const seen = new Set<string>(), sub: { n: string; l: string }[] = [];
  for (const p of [...(pl.flatrate || []), ...(pl.free || []), ...(pl.ads || [])].sort((a: any, b: any) => (a.display_priority || 99) - (b.display_priority || 99))) {
    const n = provName(p.provider_name);
    if (!n || seen.has(n.toLowerCase())) continue;
    seen.add(n.toLowerCase()); sub.push({ n, l: p.logo_path || "" });
  }
  return { sub, paid: !!(pl.rent?.length || pl.buy?.length) };
}
function tvInfoFrom(d: any) {
  const seasons = (d.seasons || []).filter((x: any) => x.season_number > 0 && x.episode_count > 0)
    .map((x: any) => ({ s: x.season_number, e: x.episode_count, d: x.air_date || null }));
  const nx = d.next_episode_to_air, la = d.last_episode_to_air;
  return {
    status: d.status || "", seasons,
    next: nx ? { s: nx.season_number, e: nx.episode_number, d: nx.air_date || null } : null,
    last: la ? { s: la.season_number, e: la.episode_number } : null,
  };
}

// The last episode that had aired on `date` (YYYY-MM-DD). Only reads season pages when something aired after it.
async function airedBy(key: string, d: any, date: string): Promise<Ep | null> {
  const la = d.last_episode_to_air;
  if (!la) return null;
  if (la.air_date && la.air_date <= date) return { s: la.season_number, e: la.episode_number };
  const nums: number[] = (d.seasons || []).map((x: any) => x.season_number)
    .filter((n: number) => n > 0 && n <= la.season_number).sort((a: number, b: number) => b - a);
  for (const n of nums.slice(0, 5)) {
    const sd = await tmdb(key, `/tv/${d.id}/season/${n}`, { language: "en-US" });
    const eps = (sd.episodes || []).filter((x: any) => x.air_date && x.air_date <= date).map((x: any) => x.episode_number as number);
    if (eps.length) return { s: n, e: Math.max(...eps) };
  }
  return nums.length <= 5 ? { s: 0, e: 0 } : { s: la.season_number, e: la.episode_number }; // nothing had aired yet / give up safely
}

const titleOf = (r: Row, lang: Lang) => (lang === "en" ? r.name_en || r.name_ua : r.name_ua || r.name_en) || (lang === "en" ? "Untitled" : "Без назви");
function message(lang: Lang, r: Row, from: Ep, to: Ep) {
  const en = lang === "en";
  let body: string;
  if (to.s > from.s) {
    body = en ? `Season ${to.s} is out` + (to.e > 1 ? `: episodes 1–${to.e}` : "")
      : `Вийшов сезон ${to.s}` + (to.e > 1 ? `: серії 1–${to.e}` : "");
  } else if (to.e - from.e === 1) {
    body = en ? `New episode: S${to.s} E${to.e}` : `Нова серія: сезон ${to.s}, серія ${to.e}`;
  } else {
    body = en ? `New episodes: S${to.s} E${from.e + 1}–${to.e}` : `Нові серії: сезон ${to.s}, серії ${from.e + 1}–${to.e}`;
  }
  return { title: titleOf(r, lang), body, tab: r.watched ? "watched" : "watching", tag: "series-" + r.id };
}
const tabOf = (r: Row) => r.watched ? "watched" : r.media_type === "tv" && r.next_s != null ? "watching"
  : r.aleks === "no" || r.alina === "no" ? "declined" : r.aleks === "yes" && r.alina === "yes" ? "agreed" : "proposed";
function releaseMessage(lang: Lang, r: Row) {
  const en = lang === "en", tv = r.media_type === "tv";
  const body = tv ? (en ? "The first episode is out" : "Вийшла перша серія") : (en ? "The film is out" : "Фільм вийшов");
  return { title: titleOf(r, lang), body, tab: tabOf(r), tag: "release-" + r.id };
}
// Official release: a film's TMDB release date; a series' first aired episode.
function releaseOf(type: string, d: any, today: string) {
  const date: string | null = (type === "tv" ? d.first_air_date : d.release_date) || null;
  const out = type === "tv" ? !!d.last_episode_to_air || (!!date && date <= today) : date ? date <= today : d.status === "Released";
  return { date, out };
}
const MEMBERS = ["Aleks", "Alina"] as const;

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("ok");
  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
  const { data: sec } = await sb.from("app_secrets").select("key,value").in("key", ["hook_secret", "vapid_public", "vapid_private", "tmdb_key"]);
  const S = Object.fromEntries((sec ?? []).map((r) => [r.key, r.value]));
  if (!S.hook_secret || req.headers.get("x-hook-secret") !== S.hook_secret) return new Response("forbidden", { status: 403 });
  if (!S.tmdb_key) return Response.json({ error: "tmdb key missing" }, { status: 500 });
  const opts = await req.json().catch(() => ({}));
  const dry = !!opts?.dry;

  const { data: rows, error } = await sb.from("films")
    .select("id,tmdb_id,media_type,name_en,name_ua,watched,watched_at,next_s,next_e,seen_s,seen_e,alert_s,alert_e,aleks,alina,created_at,release_note")
    .not("tmdb_id", "is", null);
  if (error) return Response.json({ error: error.message }, { status: 500 });

  type Push = { to: readonly string[]; msg: (lang: Lang) => Record<string, string> };
  const report: any[] = [], pushes: Push[] = [], errors: string[] = [];
  const today = new Date().toISOString().slice(0, 10);
  for (const r of (rows ?? []) as Row[]) {
    const isTv = r.media_type === "tv";
    // Films only need a look while they are unwatched and not known to be out.
    if (!isTv && (r.watched || r.release_note === "done")) continue;
    try {
      const d = await tmdb(S.tmdb_key, `/${r.media_type}/${r.tmdb_id}`, { language: "en-US", append_to_response: "watch/providers" });
      const patch: Record<string, unknown> = { providers: providersFrom(d), meta_at: new Date().toISOString() };
      let note = "";

      // ---- not out yet → out ----
      if (!r.watched && r.release_note !== "done") {
        const rel = releaseOf(r.media_type, d, today);
        if (!rel.out) { if (r.release_note !== "pending") patch.release_note = "pending"; note = `not out yet (${rel.date ?? "no date"})`; }
        else {
          patch.release_note = "done";
          // First look at a new title: announce only if it came out after you added it (within the last 3 days).
          const fresh = r.release_note == null && !!rel.date && rel.date > r.created_at.slice(0, 10) && Date.now() - Date.parse(r.created_at) < 3 * 864e5;
          if (r.release_note === "pending" || fresh) {
            const to = MEMBERS.filter((m) => (r as any)[m.toLowerCase()] !== "no");
            if (to.length) { pushes.push({ to, msg: (l) => releaseMessage(l, r) }); note = `released ${rel.date ?? ""} → ${to.join(", ")}`; }
            else note = "released, but you both voted No — no ping";
          }
        }
      }
      if (!isTv) {
        report.push({ title: r.name_en || r.name_ua, type: "movie", list: tabOf(r), note });
        if (!dry) { const { error: ue } = await sb.from("films").update(patch).eq("id", r.id); if (ue) errors.push(`${r.name_en}: ${ue.message}`); }
        await sleep(150);
        continue;
      }

      const tv_info = tvInfoFrom(d);
      patch.tv_info = tv_info;
      const la: Ep | null = tv_info.last ? { s: tv_info.last.s, e: tv_info.last.e } : null;
      const tracked = r.watched || r.next_s != null;
      let base: Ep | null = r.alert_s != null ? { s: r.alert_s, e: r.alert_e ?? 0 } : null;

      // Watched before the site saved the episode: work out what had aired on the day you marked it.
      if (r.watched && r.seen_e == null && r.watched_at) {
        const b = await airedBy(S.tmdb_key, d, r.watched_at.slice(0, 10));
        if (b) { patch.seen_s = b.s || null; patch.seen_e = b.e || null; base ??= b; }
      }
      if (!tracked) {
        if (r.alert_s != null) { patch.alert_s = null; patch.alert_e = null; }
      } else if (la) {
        if (!base) base = r.watched && r.seen_s != null && r.seen_e != null ? { s: r.seen_s, e: r.seen_e } : la;
        const isNew = cmp(la, base) > 0;
        const wantsIt = r.watched || cmp({ s: r.next_s ?? 1, e: r.next_e ?? 1 }, base) > 0; // «Дивимось»: only if you had caught up
        const from = base;
        if (isNew && wantsIt) { pushes.push({ to: MEMBERS, msg: (l) => message(l, r, from, la) }); note = message("en", r, from, la).body; }
        else if (isNew) note = "new, but you are behind — no ping";
        if (cmp(la, base) !== 0 || r.alert_s == null) { patch.alert_s = la.s; patch.alert_e = la.e; }
      }
      report.push({ title: r.name_en || r.name_ua, type: "tv", list: tabOf(r), last: la, known: base, note });
      if (!dry) {
        const { error: ue } = await sb.from("films").update(patch).eq("id", r.id);
        if (ue) errors.push(`${r.name_en}: ${ue.message}`);
      }
    } catch (e) { errors.push(`${r.name_en || r.id}: ${String(e)}`); }
    await sleep(150);
  }

  let sent = 0;
  if (!dry && pushes.length) {
    const { data: subs } = await sb.from("push_subs").select("endpoint,p256dh,auth,lang,member");
    webpush.setVapidDetails("https://sentvinsent.github.io/Our-Cinema/", S.vapid_public, S.vapid_private);
    for (const p of pushes) {
      await Promise.all((subs ?? []).filter((s) => p.to.includes(s.member)).map(async (s) => {
        const payload = JSON.stringify(p.msg(s.lang === "en" ? "en" : "uk"));
        try {
          await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload, { TTL: 86400, urgency: "normal" });
          sent++;
        } catch (e: any) {
          if (e?.statusCode === 404 || e?.statusCode === 410) await sb.from("push_subs").delete().eq("endpoint", s.endpoint);
          else errors.push(`push ${e?.statusCode ?? ""}: ${String(e?.body ?? e)}`);
        }
      }));
    }
  }
  if (errors.length) console.error("series-watch", errors);
  return Response.json({ dry, checked: report.length, releases: pushes.length, sent, report, errors });
});
