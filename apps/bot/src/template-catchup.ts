/**
 * Relance par modèle approuvé des clients dont la dernière réponse n'a jamais été livrée (paiement 131042 ou fenêtre
 * 24 h fermée 131047). UN message par client (le plus récent), jamais aux désinscrits / mode humain / directeur,
 * une seule fois par message (verrou). Le premier envoi sert de test : on attend son accusé de Meta, et si c'est un
 * échec on s'arrête sans rien envoyer d'autre.
 */
import type { Core } from "@arbi/core";

export interface TemplateCatchupDeps {
  core: Core;
  sendTemplate: (waId: string, name: string, lang: string, components: unknown[]) => Promise<{ sent: boolean; messageId?: string | undefined; reason?: string | undefined }>;
  templateName: string;
  isDirector: (waId: string) => boolean;
  log: { info: (m: string) => void; warn: (m: string) => void };
  now?: number;
  pauseMs?: number;
  probeWaitMs?: number;
}

export interface TemplateCatchupReport { envoyes: number; echecs: number; trop_longs: number; ignores: number; arret_test: boolean; tronques: number }

const flat = (t: string): string => t.replace(/[\r\n\t]+/g, " ").replace(/ {2,}/g, " ").trim();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Un modèle WhatsApp accepte ~1000 caractères : au-delà, on garde le début (coupé proprement) et on invite le client à répondre pour la suite. */
export function shortenForTemplate(text: string, max = 900): string {
  if (text.length <= max) return text;
  const tail = " … Réponds ici pour recevoir la suite.";
  const room = max - tail.length;
  const cut = text.slice(0, room);
  const sentence = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("! "), cut.lastIndexOf("? "));
  const base = sentence > room * 0.5 ? cut.slice(0, sentence + 1) : cut.slice(0, Math.max(cut.lastIndexOf(" "), 1));
  return base.trim() + tail;
}

export async function templateCatchup(deps: TemplateCatchupDeps): Promise<TemplateCatchupReport> {
  const { core, log } = deps;
  const now = deps.now ?? Date.now();
  const out: TemplateCatchupReport = { envoyes: 0, echecs: 0, trop_longs: 0, ignores: 0, arret_test: false, tronques: 0 };
  if (!deps.templateName.trim()) { log.warn("template_catchup_sans_modele"); return out; }

  const rows = core.sqlite
    .prepare(
      `SELECT m.wa_id AS waId, m.id AS id, m.contenu AS contenu, m.wamid AS wamid
         FROM messages m JOIN message_delivery d ON d.wamid = m.wamid
        WHERE m.role IN ('assistant','human') AND d.status = 'failed' AND d.error_code IN (131042, 131047)
          AND m.contenu NOT LIKE '[%' AND m.ts >= ?
          AND m.id = (SELECT MAX(m2.id) FROM messages m2 WHERE m2.wa_id = m.wa_id AND m2.role IN ('assistant','human') AND m2.contenu NOT LIKE '[%')
          AND m.id > COALESCE((SELECT MAX(m3.id) FROM messages m3 JOIN message_delivery d3 ON d3.wamid = m3.wamid
                                WHERE m3.wa_id = m.wa_id AND m3.role IN ('assistant','human')
                                  AND d3.status IN ('sent','delivered','read')), 0)
        ORDER BY m.id`,
    )
    .all(now - 10 * 24 * 3600_000) as Array<{ waId: string; id: number; contenu: string; wamid: string }>;

  let first = true;
  for (const r of rows) {
    const c = core.contacts.get(r.waId);
    if (!c || c.optOut || c.modeHumain || deps.isDirector(r.waId)) { out.ignores++; continue; }
    const full = flat(r.contenu);
    if (!full) { out.trop_longs++; continue; }
    const text = shortenForTemplate(full);
    if (text !== full) out.tronques++;
    if (!core.sends.claim(`tplcatchup:${r.wamid}`)) { out.ignores++; continue; }
    const res = await deps.sendTemplate(r.waId, deps.templateName, "fr", [{ type: "body", parameters: [{ type: "text", text }] }]);
    if (!res.sent || !res.messageId) {
      core.sends.release(`tplcatchup:${r.wamid}`);
      out.echecs++;
      log.warn(`template_catchup_echec to=${r.waId} raison=${res.reason ?? "?"}`);
      if (first) { out.arret_test = true; break; }
      continue;
    }
    core.sqlite.prepare(`UPDATE messages SET wamid = ? WHERE id = ?`).run(res.messageId, r.id);
    // Marqué « envoyé » tout de suite : les réponses plus anciennes du même client ne seront jamais renvoyées.
    core.delivery.record({ wamid: res.messageId, status: "sent", ts: now, waId: r.waId });
    out.envoyes++;
    if (first) {
      first = false;
      await sleep(deps.probeWaitMs ?? 30_000);
      const st = core.sqlite.prepare(`SELECT status, error_code AS code FROM message_delivery WHERE wamid = ?`).get(res.messageId) as { status?: string; code?: number } | undefined;
      if (st?.status === "failed") {
        log.warn(`template_catchup_test_refuse to=${r.waId} code=${st.code ?? "?"} : arrêt`);
        out.arret_test = true;
        break;
      }
    }
    await sleep(deps.pauseMs ?? 3000);
  }
  log.info(`template_catchup_report envoyes=${out.envoyes} echecs=${out.echecs} trop_longs=${out.trop_longs} ignores=${out.ignores} arret_test=${out.arret_test} tronques=${out.tronques}`);
  return out;
}
