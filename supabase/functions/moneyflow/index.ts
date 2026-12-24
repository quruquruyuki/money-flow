// 住まいの収支（お金の流れ）の Supabase Edge Function `moneyflow`
//
// アプリから（ログイン済み・ALLOWED_EMAIL のアカウントのみ）:
//   list（保存した案を読む）/ save（案を保存・上書き）/ remove（案を消す）
//   明細: tx_list / tx_import / tx_update（分類を直し、覚える）/ tx_remove / rule_list / rule_remove
// 計算はすべて画面側。ここは案を mf_plans に、明細を mf_tx に、覚えた分類を mf_rules に出し入れするだけ。
// 明細は自分でダウンロードしたCSVを画面で読んだもの。金融機関には一切つながない。
// 使うシークレット: ALLOWED_EMAIL（ほかのアプリと共通）
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" } });

const norm = (k: string) => k.toUpperCase().replace(/[^A-Z0-9]/g, "");
function env(name: string): string {
  for (const [k, v] of Object.entries(Deno.env.toObject())) {
    if (norm(k) === norm(name)) return v.trim().replace(/^["']|["']$/g, "").trim();
  }
  return "";
}
const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });

async function requireUser(req: Request) {
  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!token) return null;
  const { data, error } = await admin.auth.getUser(token);
  if (error || !data?.user) return null;
  const allowed = env("ALLOWED_EMAIL").toLowerCase().split(",").map((x) => x.trim()).filter(Boolean);
  if (!allowed.includes((data.user.email ?? "").toLowerCase())) return null;
  return data.user;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POSTで呼んでください" }, 405);
  try {
    if (!(await requireUser(req))) return json({ error: "ログインしてください" }, 401);
    const body = await req.json().catch(() => ({}));
    const action = String(body.action ?? "");
    if (action === "list") {
      const { data, error } = await admin.from("mf_plans").select("id, name, data, updated_at").order("created_at");
      if (error) throw error;
      return json({ items: data ?? [] });
    }
    if (action === "save") {
      const name = String(body.name ?? "").trim().slice(0, 80) || "名前なし";
      const data = body.data;
      if (!data || typeof data !== "object") throw new Error("案の中身がありません");
      if (JSON.stringify(data).length > 200_000) throw new Error("案が大きすぎます");
      const row = { name, data, updated_at: new Date().toISOString() };
      if (body.id) {
        const { data: up, error } = await admin.from("mf_plans").update(row).eq("id", String(body.id)).select("id").maybeSingle();
        if (error) throw error;
        if (up) return json({ id: up.id });
      }
      const { data: ins, error } = await admin.from("mf_plans").insert(row).select("id").single();
      if (error) throw error;
      return json({ id: ins.id });
    }
    if (action === "remove") {
      const { error } = await admin.from("mf_plans").delete().eq("id", String(body.id ?? ""));
      if (error) throw error;
      return json({ ok: true });
    }
    if (action === "tx_list") {
      const from = String(body.from ?? "1900-01-01"), to = String(body.to ?? "2999-12-31");
      const out: unknown[] = [];
      for (let off = 0; off < 20000; off += 1000) {
        const { data, error } = await admin.from("mf_tx").select("id, account, kind, date, description, norm, amount, category, manual, memo")
          .gte("date", from).lte("date", to).order("date", { ascending: false }).order("id").range(off, off + 999);
        if (error) throw error;
        out.push(...(data ?? []));
        if (!data || data.length < 1000) break;
      }
      return json({ items: out });
    }
    if (action === "tx_import") {
      const rows = Array.isArray(body.rows) ? body.rows : [];
      if (!rows.length) throw new Error("取り込む明細がありません");
      if (rows.length > 5000) throw new Error("一度に取り込めるのは5000件までです");
      const clean = rows.map((r: Record<string, unknown>) => ({
        account: String(r.account ?? "").slice(0, 60) || "口座",
        kind: r.kind === "card" ? "card" : "bank",
        date: String(r.date ?? ""),
        description: String(r.description ?? "").slice(0, 300),
        norm: String(r.norm ?? "").slice(0, 300),
        amount: Number(r.amount),
        category: String(r.category ?? "未分類").slice(0, 40),
        hash: String(r.hash ?? "").slice(0, 400),
      })).filter((r: { date: string; amount: number; hash: string }) => /^\d{4}-\d{2}-\d{2}$/.test(r.date) && isFinite(r.amount) && r.hash);
      let added = 0;
      for (let i = 0; i < clean.length; i += 500) {
        const { data, error } = await admin.from("mf_tx").upsert(clean.slice(i, i + 500), { onConflict: "hash", ignoreDuplicates: true }).select("id");
        if (error) throw error;
        added += data?.length ?? 0;
      }
      return json({ added, skipped: clean.length - added, invalid: rows.length - clean.length });
    }
    if (action === "tx_update") {
      const id = Number(body.id), category = String(body.category ?? "").slice(0, 40);
      if (!id || !category) throw new Error("明細と分類を選んでください");
      const { data: tx, error } = await admin.from("mf_tx").update({ category, manual: true }).eq("id", id).select("norm").single();
      if (error) throw error;
      let updated = 0;
      const key = String(tx?.norm ?? "");
      if (body.learn !== false && key) {
        const { error: e2 } = await admin.from("mf_rules").upsert({ keyword: key, category, updated_at: new Date().toISOString() });
        if (e2) throw e2;
        const { data: up, error: e3 } = await admin.from("mf_tx").update({ category }).eq("norm", key).eq("manual", false).select("id");
        if (e3) throw e3;
        updated = up?.length ?? 0;
      }
      return json({ ok: true, updated });
    }
    if (action === "tx_remove") {
      const ids = (Array.isArray(body.ids) ? body.ids : []).map(Number).filter(Boolean);
      if (!ids.length) throw new Error("消す明細がありません");
      const { error } = await admin.from("mf_tx").delete().in("id", ids);
      if (error) throw error;
      return json({ ok: true, removed: ids.length });
    }
    if (action === "rule_list") {
      const { data, error } = await admin.from("mf_rules").select("keyword, category").order("updated_at", { ascending: false }).limit(2000);
      if (error) throw error;
      return json({ items: data ?? [] });
    }
    if (action === "rule_remove") {
      const { error } = await admin.from("mf_rules").delete().eq("keyword", String(body.keyword ?? ""));
      if (error) throw error;
      return json({ ok: true });
    }
    return json({ error: "不明な操作です" }, 400);
  } catch (e) {
    return json({ error: (e as Error).message ?? String(e) }, 500);
  }
});
