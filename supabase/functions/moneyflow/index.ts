// 住まいの収支（お金の流れ）の Supabase Edge Function `moneyflow`
//
// アプリから（ログイン済み・ALLOWED_EMAIL のアカウントのみ）:
//   list（保存した案を読む）/ save（案を保存・上書き）/ remove（案を消す）
// 計算はすべて画面側。ここは案（入力した数字のまとまり）を mf_plans に出し入れするだけ。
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
    return json({ error: "不明な操作です" }, 400);
  } catch (e) {
    return json({ error: (e as Error).message ?? String(e) }, 500);
  }
});
