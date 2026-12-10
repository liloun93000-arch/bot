/**
 * Templates WhatsApp côté Meta : retrouver le compte WhatsApp Business (WABA), lister les templates, et
 * soumettre le template de relance s'il n'existe pas. Aucune dépendance au dashboard : utilisé au démarrage du
 * bot ET par la page Réglages.
 */
export interface MetaEnv {
  token: string;
  wabaId?: string;
  phoneNumberId?: string;
  apiBase?: string;
}

export interface MetaTemplate {
  name: string;
  status: string;
  language: string;
  category?: string;
  /** Variables {{n}} du corps et boutons (lecture seule, pour vérifier la compatibilité d'un envoi). */
  bodyVars?: number;
  buttons?: string[];
  body?: string;
}

const base = (e: MetaEnv): string => e.apiBase ?? "https://graph.facebook.com/v21.0";
const auth = (e: MetaEnv) => ({ Authorization: `Bearer ${e.token}` });
const T = 10_000;

async function getJson(e: MetaEnv, path: string): Promise<{ ok: boolean; status: number; json: any }> {
  const r = await fetch(`${base(e)}${path}`, { headers: auth(e), signal: AbortSignal.timeout(T) });
  return { ok: r.ok, status: r.status, json: await r.json().catch(() => ({})) };
}

/**
 * Identifiant du compte WhatsApp Business. 1) variable WABA_ID ; 2) sinon découverte via le jeton
 * (debug_token) en choisissant le compte qui possède le numéro PHONE_NUMBER_ID.
 */
export async function resolveWabaId(e: MetaEnv): Promise<{ wabaId: string | null; source: string; error?: string }> {
  if (e.wabaId) return { wabaId: e.wabaId, source: "variable WABA_ID" };
  if (!e.token) return { wabaId: null, source: "", error: "WHATSAPP_TOKEN manquant" };
  try {
    const dbg = await getJson(e, `/debug_token?input_token=${encodeURIComponent(e.token)}`);
    const scopes: Array<{ scope?: string; target_ids?: string[] }> = dbg.json?.data?.granular_scopes ?? [];
    const candidates = scopes.filter((s) => s.scope === "whatsapp_business_management").flatMap((s) => s.target_ids ?? []);
    if (candidates.length === 0) {
      const viaBiz = await wabaViaMe(e);
      if (viaBiz) return { wabaId: viaBiz, source: "découvert via les entreprises du jeton" };
      return { wabaId: null, source: "", error: `Aucun compte WhatsApp Business trouvé pour ce jeton (HTTP ${dbg.status}) : renseigner WABA_ID.` };
    }
    if (candidates.length === 1 || !e.phoneNumberId) return { wabaId: candidates[0]!, source: "découvert via le jeton" };
    for (const id of candidates) {
      const nums = await getJson(e, `/${id}/phone_numbers?fields=id`);
      if ((nums.json?.data ?? []).some((p: { id?: string }) => p.id === e.phoneNumberId)) return { wabaId: id, source: "découvert via le jeton (numéro correspondant)" };
    }
    return { wabaId: candidates[0]!, source: "découvert via le jeton (premier compte)" };
  } catch (err) {
    return { wabaId: null, source: "", error: err instanceof Error ? err.message : String(err) };
  }
}

/** Plan B : entreprises accessibles avec le jeton, puis leurs comptes WhatsApp (celui qui possède le numéro). */
async function wabaViaMe(e: MetaEnv): Promise<string | null> {
  try {
    const direct = await getJson(e, `/me/owned_whatsapp_business_accounts?fields=id&limit=50`);
    const ids: string[] = ((direct.json?.data ?? []) as Array<{ id?: string }>).flatMap((w) => (w.id ? [w.id] : []));
    const biz = await getJson(e, `/me/businesses?fields=id&limit=50`);
    for (const b of (biz.json?.data ?? []) as Array<{ id?: string }>) {
      if (!b.id) continue;
      const w = await wabasOfBusiness(e, b.id);
      if (w) ids.push(w);
    }
    if (ids.length === 0) return null;
    if (e.phoneNumberId) {
      for (const id of ids) {
        const nums = await getJson(e, `/${id}/phone_numbers?fields=id`);
        if ((nums.json?.data ?? []).some((p: { id?: string }) => p.id === e.phoneNumberId)) return id;
      }
    }
    return ids[0]!;
  } catch {
    return null;
  }
}

export async function listMetaTemplates(e: MetaEnv, wabaId: string): Promise<{ ok: boolean; templates: MetaTemplate[]; error?: string }> {
  try {
    const r = await getJson(e, `/${wabaId}/message_templates?fields=name,status,language,category,components&limit=200`);
    if (!r.ok) return { ok: false, templates: [], error: `Erreur API Meta (${r.status}) : ${JSON.stringify(r.json?.error?.message ?? r.json).slice(0, 300)}` };
    const templates = ((r.json?.data ?? []) as Array<Record<string, unknown>>).map((t) => {
      const comps = (Array.isArray(t.components) ? t.components : []) as Array<{ type?: string; text?: string; buttons?: Array<{ type?: string }> }>;
      const body = comps.find((c) => c.type === "BODY")?.text ?? "";
      const vars = [...body.matchAll(/\{\{(\d+)\}\}/g)].map((m) => Number(m[1]));
      const buttons = comps.filter((c) => c.type === "BUTTONS").flatMap((c) => (c.buttons ?? []).map((b) => String(b.type ?? "?")));
      return {
        name: String(t.name ?? ""), status: String(t.status ?? ""), language: String(t.language ?? ""), category: t.category as string | undefined,
        bodyVars: vars.length ? Math.max(...vars) : 0, buttons, body,
      };
    });
    return { ok: true, templates };
  } catch (err) {
    return { ok: false, templates: [], error: err instanceof Error ? err.message : String(err) };
  }
}

/** Comptes WhatsApp Business d'une entreprise Meta ; renvoie celui qui possède le numéro (ou le premier). */
export async function wabasOfBusiness(e: MetaEnv, businessId: string): Promise<string | null> {
  try {
    const ids: string[] = [];
    for (const edge of ["owned_whatsapp_business_accounts", "client_whatsapp_business_accounts"]) {
      const r = await getJson(e, `/${businessId}/${edge}?fields=id&limit=50`);
      for (const w of (r.json?.data ?? []) as Array<{ id?: string }>) if (w.id) ids.push(w.id);
    }
    if (ids.length === 0) return null;
    if (e.phoneNumberId) {
      for (const id of ids) {
        const nums = await getJson(e, `/${id}/phone_numbers?fields=id`);
        if ((nums.json?.data ?? []).some((p: { id?: string }) => p.id === e.phoneNumberId)) return id;
      }
    }
    return ids[0]!;
  } catch {
    return null;
  }
}

export const RELANCE_TEMPLATE_NAME = "relance_client";
/** {{1}} = message personnalisé. Meta refuse un corps qui commence ou finit par une variable : texte fixe autour. */
export const RELANCE_TEMPLATE_BODY = "ARBI JACOB\n\n{{1}}\n\nRéponds ici pour continuer.";

export async function submitRelanceTemplate(e: MetaEnv, wabaId: string, language = "fr"): Promise<{ ok: boolean; status?: string; error?: string }> {
  try {
    const r = await fetch(`${base(e)}/${wabaId}/message_templates`, {
      method: "POST",
      headers: { ...auth(e), "Content-Type": "application/json" },
      signal: AbortSignal.timeout(T),
      body: JSON.stringify({
        name: RELANCE_TEMPLATE_NAME,
        language,
        category: "MARKETING",
        components: [{ type: "BODY", text: RELANCE_TEMPLATE_BODY, example: { body_text: [["Salut, je reviens vers toi par rapport à notre conversation."]] } }],
      }),
    });
    const json = (await r.json().catch(() => ({}))) as { status?: string; error?: { message?: string; error_user_msg?: string } };
    if (!r.ok) return { ok: false, error: json.error?.error_user_msg || json.error?.message || `HTTP ${r.status}` };
    return { ok: true, status: json.status ?? "PENDING" };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export interface RelanceTemplateOutcome {
  action: "deja_approuve" | "en_attente" | "soumis" | "refuse_par_meta" | "echec" | "sans_compte";
  detail: string;
  templates: MetaTemplate[];
  wabaId: string | null;
}

/**
 * S'assure que le template de relance existe chez Meta : l'utilise s'il est déjà là (approuvé ou en attente),
 * sinon le soumet. Ne soumet jamais deux fois un template déjà présent (quelle que soit sa langue/son statut).
 */
export async function ensureRelanceTemplate(e: MetaEnv, language = "fr"): Promise<RelanceTemplateOutcome> {
  const waba = await resolveWabaId(e);
  if (!waba.wabaId) return { action: "sans_compte", detail: waba.error ?? "compte WhatsApp Business introuvable", templates: [], wabaId: null };
  let list = await listMetaTemplates(e, waba.wabaId);
  if (!list.ok && e.wabaId) {
    // L'identifiant fourni est peut-être celui de l'entreprise (portefeuille), pas celui du compte WhatsApp.
    const found = await wabasOfBusiness(e, e.wabaId);
    if (found) {
      waba.wabaId = found;
      list = await listMetaTemplates(e, found);
    }
  }
  if (!list.ok) {
    const node = await getJson(e, `/${waba.wabaId}?metadata=1&fields=id,name`);
    const own = await getJson(e, `/${waba.wabaId}/owned_whatsapp_business_accounts?fields=id,name&limit=20`);
    const cli = await getJson(e, `/${waba.wabaId}/client_whatsapp_business_accounts?fields=id,name&limit=20`);
    const apps = await getJson(e, `/${waba.wabaId}/subscribed_apps`);
    const type = (node.json as { metadata?: { type?: string } })?.metadata?.type ?? "?";
    const diag = ` | type=${type} node=${JSON.stringify({ id: node.json?.id, name: node.json?.name, err: node.json?.error?.message }).slice(0, 200)} | owned=${JSON.stringify(own.json).slice(0, 250)} | client=${JSON.stringify(cli.json).slice(0, 250)} | subscribed=${JSON.stringify(apps.json).slice(0, 150)}`;
    list.error = `${list.error ?? ""}${diag}`;
  }
  if (!list.ok) return { action: "echec", detail: list.error ?? "lecture des templates impossible", templates: [], wabaId: waba.wabaId };
  const mine = list.templates.filter((t) => t.name === RELANCE_TEMPLATE_NAME);
  const approved = mine.find((t) => t.status === "APPROVED" && t.language.startsWith(language));
  if (approved) return { action: "deja_approuve", detail: `« ${RELANCE_TEMPLATE_NAME} » est approuvé (${approved.language})`, templates: list.templates, wabaId: waba.wabaId };
  const pending = mine.find((t) => t.status === "PENDING" || t.status === "IN_APPEAL");
  if (pending) return { action: "en_attente", detail: `« ${RELANCE_TEMPLATE_NAME} » attend l'approbation de Meta`, templates: list.templates, wabaId: waba.wabaId };
  const sub = await submitRelanceTemplate(e, waba.wabaId, language);
  if (sub.ok) return { action: "soumis", detail: `« ${RELANCE_TEMPLATE_NAME} » soumis à Meta (statut ${sub.status})`, templates: list.templates, wabaId: waba.wabaId };
  return { action: "refuse_par_meta", detail: sub.error ?? "refusé", templates: list.templates, wabaId: waba.wabaId };
}

/** Lecture seule : numéros WhatsApp rattachés au compte (diagnostic « le client écrit sur un autre numéro »). */
export async function listPhoneNumbers(env: { token?: string; wabaId?: string; phoneNumberId?: string; apiBase?: string }): Promise<string> {
  try {
    const waba = env.wabaId;
    if (!env.token || !waba) return "sans_token_ou_waba";
    const base = env.apiBase ?? "https://graph.facebook.com/v21.0";
    const res = await fetch(`${base}/${waba}/phone_numbers?fields=id,display_phone_number,verified_name,quality_rating,status,platform_type,name_status,code_verification_status,account_mode,messaging_limit_tier,throughput,last_onboarded_time,webhook_configuration,is_official_business_account&limit=20`, { headers: { Authorization: `Bearer ${env.token}` } });
    const j = (await res.json()) as { data?: Array<Record<string, string>>; error?: { message?: string } };
    if (!res.ok) return `erreur_http_${res.status} ${String(j.error?.message ?? "").slice(0, 120)}`;
    return (j.data ?? []).map((n) => `${n.id}${n.id === env.phoneNumberId ? "(CONFIGURÉ)" : ""}|${n.display_phone_number}|nom=${n.verified_name}|statut_nom=${n.name_status}|etat=${n.status}|mode=${n.account_mode}|plateforme=${n.platform_type}|palier=${n.messaging_limit_tier}|ajoute=${n.last_onboarded_time}|webhook=${JSON.stringify(n.webhook_configuration ?? {}).replace(/\"/g, "'")}`).join(" ;; ") || "aucun";
  } catch (e) { return `exception ${String(e).slice(0, 100)}`; }
}

/** Copie du modèle d'alerte dont le bouton « Ouvrir la conversation » pointe vers le bon domaine du tableau de bord. */
export const ALERT_TEMPLATE_V2 = "gl_alerte_admin_v2";

export interface AlertTemplateOutcome {
  action: "approuve" | "en_attente" | "soumis" | "refuse" | "source_introuvable" | "echec";
  detail: string;
}

/**
 * Le bouton URL d'un template Meta est figé chez Meta (pas dans le code). Si `gl_alerte_admin` pointe vers un
 * ancien domaine, on soumet une copie à l'identique (même texte, mêmes variables) dont le bouton ouvre
 * `${dashboardBase}/admin/conversations/{{1}}`. Ne soumet jamais deux fois.
 */
export async function ensureAlertTemplateV2(e: MetaEnv, wabaId: string, dashboardBase: string): Promise<AlertTemplateOutcome> {
  try {
    const baseUrl = dashboardBase.replace(/\/+$/, "");
    const mine = await getJson(e, `/${wabaId}/message_templates?name=${ALERT_TEMPLATE_V2}&fields=name,status,language&limit=20`);
    const existing = ((mine.json?.data ?? []) as Array<{ name?: string; status?: string }>).find((t) => t.name === ALERT_TEMPLATE_V2);
    if (existing) {
      const st = String(existing.status ?? "");
      if (st === "APPROVED") return { action: "approuve", detail: `${ALERT_TEMPLATE_V2} approuvé` };
      if (st === "PENDING" || st === "IN_APPEAL") return { action: "en_attente", detail: `${ALERT_TEMPLATE_V2} en attente chez Meta` };
      return { action: "refuse", detail: `${ALERT_TEMPLATE_V2} statut ${st}` };
    }
    const src = await getJson(e, `/${wabaId}/message_templates?name=gl_alerte_admin&fields=name,status,language,category,components&limit=20`);
    const tpl = ((src.json?.data ?? []) as Array<Record<string, any>>).find((t) => t.name === "gl_alerte_admin" && t.status === "APPROVED");
    if (!tpl) return { action: "source_introuvable", detail: "gl_alerte_admin introuvable ou non approuvé" };
    const components = (tpl.components as Array<Record<string, any>>).map((c) => {
      if (c.type !== "BUTTONS") return c;
      return {
        type: "BUTTONS",
        buttons: (c.buttons as Array<Record<string, any>>).map((b) =>
          b.type === "URL"
            ? { type: "URL", text: b.text, url: `${baseUrl}/admin/conversations/{{1}}`, example: [`${baseUrl}/admin/conversations/33600000000`] }
            : b,
        ),
      };
    });
    const r = await fetch(`${base(e)}/${wabaId}/message_templates`, {
      method: "POST",
      headers: { ...auth(e), "Content-Type": "application/json" },
      signal: AbortSignal.timeout(T),
      body: JSON.stringify({ name: ALERT_TEMPLATE_V2, language: tpl.language, category: tpl.category ?? "UTILITY", components }),
    });
    const json = (await r.json().catch(() => ({}))) as { status?: string; error?: { message?: string; error_user_msg?: string } };
    if (!r.ok) return { action: "refuse", detail: json.error?.error_user_msg || json.error?.message || `HTTP ${r.status}` };
    return { action: "soumis", detail: `${ALERT_TEMPLATE_V2} soumis (statut ${json.status ?? "PENDING"})` };
  } catch (err) {
    return { action: "echec", detail: err instanceof Error ? err.message : String(err) };
  }
}

/** Modèle d'alerte à DEUX boutons : « Ouvrir la conversation » (tableau de bord) + « Contacter le client » (wa.me). */
export const ALERT_TEMPLATE_V3 = "gl_alerte_admin_v3";

export async function ensureAlertTemplateV3(e: MetaEnv, wabaId: string, dashboardBase: string): Promise<AlertTemplateOutcome> {
  try {
    const baseUrl = dashboardBase.replace(/\/+$/, "");
    const mine = await getJson(e, `/${wabaId}/message_templates?name=${ALERT_TEMPLATE_V3}&fields=name,status,language&limit=20`);
    const existing = ((mine.json?.data ?? []) as Array<{ name?: string; status?: string }>).find((t) => t.name === ALERT_TEMPLATE_V3);
    if (existing) {
      const st = String(existing.status ?? "");
      if (st === "APPROVED") return { action: "approuve", detail: `${ALERT_TEMPLATE_V3} approuvé` };
      if (st === "PENDING" || st === "IN_APPEAL") return { action: "en_attente", detail: `${ALERT_TEMPLATE_V3} en attente chez Meta` };
      return { action: "refuse", detail: `${ALERT_TEMPLATE_V3} statut ${st}` };
    }
    const src = await getJson(e, `/${wabaId}/message_templates?name=gl_alerte_admin&fields=name,status,language,category,components&limit=20`);
    const tpl = ((src.json?.data ?? []) as Array<Record<string, any>>).find((t) => t.name === "gl_alerte_admin" && t.status === "APPROVED");
    if (!tpl) return { action: "source_introuvable", detail: "gl_alerte_admin introuvable ou non approuvé" };
    const components = (tpl.components as Array<Record<string, any>>)
      .filter((c) => c.type !== "BUTTONS")
      .concat([
        {
          type: "BUTTONS",
          buttons: [
            { type: "URL", text: "Ouvrir la conversation", url: `${baseUrl}/admin/conversations/{{1}}`, example: [`${baseUrl}/admin/conversations/33600000000`] },
            { type: "URL", text: "Contacter le client", url: "https://wa.me/{{1}}", example: ["https://wa.me/33600000000"] },
          ],
        },
      ]);
    const r = await fetch(`${base(e)}/${wabaId}/message_templates`, {
      method: "POST",
      headers: { ...auth(e), "Content-Type": "application/json" },
      signal: AbortSignal.timeout(T),
      body: JSON.stringify({ name: ALERT_TEMPLATE_V3, language: tpl.language, category: tpl.category ?? "UTILITY", components }),
    });
    const json = (await r.json().catch(() => ({}))) as { status?: string; error?: { message?: string; error_user_msg?: string } };
    if (!r.ok) return { action: "refuse", detail: json.error?.error_user_msg || json.error?.message || `HTTP ${r.status}` };
    return { action: "soumis", detail: `${ALERT_TEMPLATE_V3} soumis (statut ${json.status ?? "PENDING"})` };
  } catch (err) {
    return { action: "echec", detail: err instanceof Error ? err.message : String(err) };
  }
}
