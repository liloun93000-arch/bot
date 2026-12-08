import type Anthropic from "@anthropic-ai/sdk";
import type { Logger } from "./logger";

/**
 * Suivi des prospects (décision de Jacob, décembre 2026) : aucun prospect ne reste « au neutre ».
 * Chaque conversation active reçoit UNE décision, revue une fois par jour par une IA (petit contexte,
 * effort bas) ou corrigée à la main depuis le panel :
 *  - a_toi   : Jacob peut faire basculer la vente (prêt à payer, litige, question que le bot ne sait pas traiter…) ;
 *  - attente : intérêt réel, conversation en cours, ou relance demandée par le client (avec sa date) ;
 *  - valide  : paiement fait ou achat confirmé ;
 *  - mort    : refus, pas intéressé sans vouloir de relance, hors sujet, silence après plusieurs relances.
 * Une correction humaine est gardée tant que le client n'a pas réécrit depuis.
 */
export const PROSPECT_DECISIONS = ["a_toi", "attente", "valide", "mort"] as const;
export type ProspectDecision = (typeof PROSPECT_DECISIONS)[number];

export interface ProspectRow {
  waId: string;
  decision: ProspectDecision;
  raison: string;
  relanceLe: number | null;
  relanceEnvoyee: boolean;
  origine: "ia" | "humain";
  ts: number;
  lastMsgTs: number;
}

interface RawRow {
  wa_id: string;
  decision: string;
  raison: string;
  relance_le: number | null;
  relance_envoyee: number;
  origine: string;
  ts: number;
  last_msg_ts: number;
}

type RawDb = {
  exec(sql: string): unknown;
  prepare(sql: string): { run(...a: unknown[]): unknown; get(...a: unknown[]): unknown; all(...a: unknown[]): unknown[] };
};

const toRow = (r: RawRow): ProspectRow => ({
  waId: r.wa_id,
  decision: (PROSPECT_DECISIONS as readonly string[]).includes(r.decision) ? (r.decision as ProspectDecision) : "attente",
  raison: r.raison,
  relanceLe: r.relance_le,
  relanceEnvoyee: r.relance_envoyee === 1,
  origine: r.origine === "humain" ? "humain" : "ia",
  ts: r.ts,
  lastMsgTs: r.last_msg_ts,
});

export function createProspects(sqlite: RawDb, now: () => number = Date.now) {
  sqlite.exec(`
CREATE TABLE IF NOT EXISTS prospect_decisions (
  wa_id           TEXT PRIMARY KEY,
  decision        TEXT NOT NULL,
  raison          TEXT NOT NULL DEFAULT '',
  relance_le      INTEGER,
  relance_envoyee INTEGER NOT NULL DEFAULT 0,
  origine         TEXT NOT NULL DEFAULT 'ia',
  ts              INTEGER NOT NULL,
  last_msg_ts     INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_prospect_decision ON prospect_decisions (decision, ts);`);

  return {
    get(waId: string): ProspectRow | null {
      const r = sqlite.prepare(`SELECT * FROM prospect_decisions WHERE wa_id = ?`).get(waId) as RawRow | undefined;
      return r ? toRow(r) : null;
    },
    list(): ProspectRow[] {
      return (sqlite.prepare(`SELECT * FROM prospect_decisions ORDER BY ts DESC`).all() as RawRow[]).map(toRow);
    },
    upsert(p: { waId: string; decision: ProspectDecision; raison: string; relanceLe: number | null; origine: "ia" | "humain"; lastMsgTs: number }): void {
      const prev = this.get(p.waId);
      // Une nouvelle date de relance réarme l'envoi ; la même date garde son état.
      const envoyee = prev && prev.relanceLe === p.relanceLe ? (prev.relanceEnvoyee ? 1 : 0) : 0;
      sqlite
        .prepare(
          `INSERT INTO prospect_decisions (wa_id, decision, raison, relance_le, relance_envoyee, origine, ts, last_msg_ts)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(wa_id) DO UPDATE SET decision = excluded.decision, raison = excluded.raison, relance_le = excluded.relance_le,
             relance_envoyee = excluded.relance_envoyee, origine = excluded.origine, ts = excluded.ts, last_msg_ts = excluded.last_msg_ts`,
        )
        .run(p.waId, p.decision, p.raison.slice(0, 300), p.relanceLe, envoyee, p.origine, now(), p.lastMsgTs);
    },
    /** Relances demandées par le client et arrivées à échéance. */
    dueRelances(at: number = now()): ProspectRow[] {
      return (sqlite
        .prepare(`SELECT * FROM prospect_decisions WHERE decision = 'attente' AND relance_le IS NOT NULL AND relance_le <= ? AND relance_envoyee = 0`)
        .all(at) as RawRow[]).map(toRow);
    },
    markRelanceSent(waId: string): void {
      sqlite.prepare(`UPDATE prospect_decisions SET relance_envoyee = 1 WHERE wa_id = ?`).run(waId);
    },
  };
}

// ---------------------------------------------------------------- tri quotidien par l'IA

const SYSTEM = `Tu tries les prospects du secrétariat WhatsApp de Jacob (formations, accès fournisseurs, agents en Chine, création de LLC).
Pour UNE conversation, tu prends UNE décision. Aucun prospect ne reste au neutre.
- "a_toi" : UNIQUEMENT quand seul Jacob peut agir : (1) client clairement prêt à payer qui attend le moyen de paiement (RIB, numéro de Jacob, lien) ; (2) litige ou demande de remboursement sur un accès, une formation ou un service payé à Jacob ; (3) client qui demande explicitement à parler à Jacob pour un sujet que lui seul traite (publicité ou partenariat, appel demandé, achat d'un compte, offre personnelle de Jacob).
  N'est JAMAIS "a_toi" (règle décidée par Jacob) : un client qui attend un prix, un devis, un total, une disponibilité, un chiffrage de lot ou de panier, une vérification de produit, des photos de produit, ou « un fournisseur pour tel produit ». Jacob n'a pas d'autres prix que ceux du bot : c'est le fournisseur ou l'agent qui donne prix et disponibilité une fois l'accès pris, et c'est au bot de le dire et de vendre l'accès. Même si le bot a promis par erreur que « Jacob revient vers toi », ce client est "attente" (ou "mort" s'il est silencieux depuis plus de 10 jours). Un litige ou un remboursement sur une commande de MARCHANDISE (vêtements, baskets, ensembles, téléphones…) n'est jamais pour Jacob : il se règle avec OG Factory ou avec le fournisseur concerné → "mort" (rien à faire pour Jacob). Exception : les motos et véhicules électriques (Sur-Ron…), les seuls produits physiques que Jacob vend lui-même : un problème sur ces commandes est "a_toi".
- "attente" : intérêt réel et conversation qui avance, client qui réfléchit, client qui attend une information que le bot doit lui donner, ou client qui a DEMANDÉ à être recontacté plus tard.
- "valide" : le client dit avoir payé, envoie une preuve de paiement, ou l'achat est confirmé.
- "mort" : refus clair, « pas intéressé » sans vouloir de relance, hors sujet, spam, ou silence total depuis plus de 10 jours malgré les relances.
"relance_le" : UNIQUEMENT si le client a lui-même demandé à être recontacté plus tard. Date AAAA-MM-JJ calculée à partir de la date de SON message (ex. « dans 2 semaines »). Sinon null.
"raison" : une phrase courte et concrète, pour Jacob (ce qui bloque, ce qu'il faut faire).
Réponds UNIQUEMENT avec un objet JSON : {"decision":"a_toi|attente|valide|mort","raison":"...","relance_le":"AAAA-MM-JJ" ou null}`;

export interface ProspectsDeps {
  core: {
    sqlite: Pick<RawDb, "prepare">;
    contacts: { get(waId: string): { nom?: string | null } | null | undefined };
    prospects: ReturnType<typeof createProspects>;
  };
  llm: Anthropic;
  model: string;
  log: Logger;
}

const fmt = (ts: number): string => new Date(ts).toLocaleString("fr-FR", { timeZone: "Europe/Paris", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });

function parseDecision(text: string): { decision: ProspectDecision; raison: string; relanceLe: number | null } | null {
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const o = JSON.parse(m[0]) as { decision?: string; raison?: string; relance_le?: string | null };
    if (!o.decision || !(PROSPECT_DECISIONS as readonly string[]).includes(o.decision)) return null;
    let relanceLe: number | null = null;
    if (o.relance_le && /^\d{4}-\d{2}-\d{2}$/.test(o.relance_le)) {
      // 11 h à Paris le jour demandé (heure de bureau, jamais en pleine nuit).
      const t = Date.parse(`${o.relance_le}T10:00:00Z`);
      if (Number.isFinite(t)) relanceLe = t;
    }
    const decision = relanceLe ? "attente" : (o.decision as ProspectDecision);
    return { decision, raison: String(o.raison ?? "").trim() || "—", relanceLe };
  } catch {
    return null;
  }
}

/**
 * Passe quotidienne : conversations avec un message dans les 30 derniers jours et du nouveau depuis la
 * dernière décision. Une décision humaine n'est revue que si le client a réécrit depuis.
 */
export async function classifyProspects(deps: ProspectsDeps, at: number = Date.now(), limit = 80): Promise<{ classes: number; echecs: number }> {
  const { core, llm, model, log } = deps;
  const since = at - 30 * 24 * 3600 * 1000;
  const rows = core.sqlite
    .prepare(
      `SELECT wa_id, MAX(ts) AS last, MAX(CASE WHEN role = 'user' THEN ts END) AS last_user
       FROM messages GROUP BY wa_id HAVING last >= ? AND last_user IS NOT NULL ORDER BY last DESC`,
    )
    .all(since) as Array<{ wa_id: string; last: number; last_user: number }>;
  let classes = 0;
  let echecs = 0;
  for (const r of rows) {
    if (classes + echecs >= limit) break;
    const prev = core.prospects.get(r.wa_id);
    if (prev && prev.lastMsgTs >= r.last && !(prev.decision === "attente" && !prev.relanceLe && at - r.last > 10 * 24 * 3600 * 1000)) continue;
    if (prev?.origine === "humain" && r.last_user <= prev.ts) continue;
    const msgs = (core.sqlite
      .prepare(`SELECT role, contenu, ts FROM messages WHERE wa_id = ? ORDER BY id DESC LIMIT 24`)
      .all(r.wa_id) as Array<{ role: string; contenu: string; ts: number }>).reverse();
    const alerte = core.sqlite.prepare(`SELECT motif FROM alerts WHERE wa_id = ? AND statut = 'ouverte' ORDER BY id DESC LIMIT 1`).get(r.wa_id) as { motif: string } | undefined;
    const lead = core.sqlite.prepare(`SELECT offre, statut FROM leads WHERE wa_id = ? ORDER BY id DESC LIMIT 1`).get(r.wa_id) as { offre: string; statut: string } | undefined;
    const nom = core.contacts.get(r.wa_id)?.nom ?? "";
    const transcript = msgs
      .map((m) => `[${fmt(m.ts)}] ${m.role === "user" ? "Client" : m.role === "human" ? "Jacob" : "Bot"} : ${m.contenu.replace(/\s+/g, " ").slice(0, 350)}`)
      .join("\n");
    const user = [
      `Aujourd'hui : ${fmt(at)}`,
      `Client : ${nom || "(sans nom)"}`,
      lead ? `Fiche commerciale : ${lead.offre} (statut ${lead.statut})` : "",
      alerte ? `Alerte ouverte pour Jacob : ${alerte.motif.slice(0, 200)}` : "",
      "",
      "Conversation (les 24 derniers messages) :",
      transcript,
    ].filter((l) => l !== "").join("\n");
    try {
      const res = await llm.messages.create({ model, max_tokens: 1500, system: SYSTEM, messages: [{ role: "user", content: user }] });
      const text = res.content.filter((b): b is Anthropic.Messages.TextBlock => b.type === "text").map((b) => b.text).join(" ");
      const d = parseDecision(text);
      if (!d) {
        echecs++;
        log.warn({ waId: r.wa_id }, "prospect_classify_unparsable");
        continue;
      }
      core.prospects.upsert({ waId: r.wa_id, ...d, origine: "ia", lastMsgTs: r.last });
      classes++;
    } catch (err) {
      echecs++;
      log.error({ waId: r.wa_id, err: String(err) }, "prospect_classify_failed");
    }
  }
  log.info({ classes, echecs }, "prospects_classified");
  return { classes, echecs };
}
