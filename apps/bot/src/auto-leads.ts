import { evaluateLeadsFor, type Core } from "@arbi/core";

/**
 * Crée une fiche commerciale pour toute conversation où une prestation est identifiée ET un prix a été annoncé,
 * quand aucune fiche n'existe (jusqu'ici seules les fiches créées par l'IA existaient : 9 fiches pour 187 conversations).
 * Les statuts (devis envoyé, en cours, perdu sur refus explicite…) sont ensuite posés par le moteur existant
 * (evaluateLeadsFor) ; « gagné » reste réservé à un paiement vérifié. Jamais de fiche pour un désinscrit.
 */
const PRICE = /\d\s?(?:€|eur(?:os?)?\b)|€\s?\d/i;

export function autoCreateLeads(core: Core, limit = 50): number {
  const rows = core.sqlite
    .prepare(
      `SELECT s.wa_id AS waId, s.service_en_cours AS service, s.besoin, s.budget, s.delai
         FROM conversation_state s JOIN contacts c ON c.wa_id = s.wa_id
        WHERE COALESCE(s.service_en_cours, '') <> '' AND c.opt_out = 0
          AND NOT EXISTS (SELECT 1 FROM leads l WHERE l.wa_id = s.wa_id)
        ORDER BY s.updated_at DESC LIMIT ?`,
    )
    .all(limit * 3) as Array<{ waId: string; service: string; besoin: string | null; budget: string | null; delai: string | null }>;
  let created = 0;
  for (const r of rows) {
    if (created >= limit) break;
    const sent = core.sqlite.prepare(`SELECT contenu FROM messages WHERE wa_id = ? AND role IN ('assistant','human')`).all(r.waId) as Array<{ contenu: string }>;
    if (!sent.some((m) => PRICE.test(m.contenu))) continue;
    core.leads.insert(r.waId, { offre: r.service, besoin: r.besoin ?? "", budget: r.budget ?? "", delai: r.delai ?? "", score: 0 });
    try { evaluateLeadsFor(core, r.waId); } catch { /* le statut sera réévalué au prochain message */ }
    created++;
  }
  return created;
}
