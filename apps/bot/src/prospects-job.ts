import type Anthropic from "@anthropic-ai/sdk";
import { classifyProspects, type Core, type Logger } from "@arbi/core";
import type { RelanceDeps } from "./relance";
import { sendCatchup } from "./rattrapage-2026-12-08";

/**
 * Suivi des prospects (décision de Jacob, décembre 2026).
 *  - Une fois par jour (à partir de 9 h, heure de Paris), chaque conversation active reçoit une décision
 *    (à toi de jouer / en attente / validé / mort) visible dans le panel Prospects.
 *  - Les clients qui ont EUX-MÊMES demandé à être recontactés plus tard sont relancés à la date prévue,
 *    par message libre si la fenêtre de 24 h est ouverte, sinon par le modèle WhatsApp de relance
 *    (payant : accord de Jacob pour ce cas uniquement).
 */

const parisParts = (ts: number): { day: string; hour: number } => {
  const s = new Date(ts).toLocaleString("sv-SE", { timeZone: "Europe/Paris" });
  return { day: s.slice(0, 10), hour: Number(s.slice(11, 13)) };
};

const SYSTEM =
  "Tu rédiges UN message WhatsApp court pour le secrétariat de Jacob, à un client qui a lui-même demandé à être recontacté à cette date. " +
  "Rappelle-lui avec naturel qu'il avait demandé qu'on revienne vers lui, en rebondissant sur son sujet précis, et pose UNE seule question simple pour reprendre. " +
  "Tutoiement si la conversation tutoie, 1 à 2 phrases, un emoji au maximum. Interdit : prix, liens, promesse, fausse urgence. " +
  "Réponds uniquement avec le message, sans guillemets.";

const flat = (t: string): string => t.replace(/[\r\n\t]+/g, " ").replace(/ {2,}/g, " ").trim().slice(0, 500);

async function relanceText(core: Core, llm: Anthropic, model: string, waId: string): Promise<string | null> {
  const msgs = (core.sqlite
    .prepare(`SELECT role, contenu FROM messages WHERE wa_id = ? ORDER BY id DESC LIMIT 16`)
    .all(waId) as Array<{ role: string; contenu: string }>).reverse();
  const nom = (core.contacts.get(waId)?.nom ?? "").trim().split(/\s+/)[0] ?? "";
  const user = [
    `Prénom : ${nom && !/^\d/.test(nom) ? nom : "(inconnu)"}`,
    "Conversation :",
    ...msgs.map((m) => `${m.role === "user" ? "Client" : m.role === "human" ? "Jacob" : "Bot"} : ${m.contenu.replace(/\s+/g, " ").slice(0, 300)}`),
  ].join("\n");
  const res = await llm.messages.create({ model, max_tokens: 1200, system: SYSTEM, messages: [{ role: "user", content: user }] });
  const text = res.content
    .filter((b): b is Anthropic.Messages.TextBlock => b.type === "text")
    .map((b) => b.text)
    .join(" ")
    .replace(/^["«\s]+|["»\s]+$/g, "")
    .trim();
  if (!text || /https?:\/\/|€|\d+ ?euros?/i.test(text)) return null;
  return text;
}

async function sendRequestedRelances(deps: RelanceDeps, now: number): Promise<void> {
  const { core, wa, llm, model, log } = deps;
  const { hour } = parisParts(now);
  if (hour < 10 || hour >= 20) return;
  const template = String(core.settings.get("relance_template_name") ?? "").trim();
  for (const p of core.prospects.dueRelances(now).slice(0, 5)) {
    const contact = core.contacts.get(p.waId) as { opt_out?: number; optOut?: number | boolean; langue?: string } | null | undefined;
    if (contact && (contact.opt_out === 1 || contact.optOut === 1 || contact.optOut === true)) {
      core.prospects.markRelanceSent(p.waId);
      continue;
    }
    try {
      const text = await relanceText(core, llm, model, p.waId);
      if (!text) {
        log.warn({ waId: p.waId }, "prospect_relance_text_rejected");
        core.prospects.markRelanceSent(p.waId);
        continue;
      }
      let canal: "libre" | "template" = "libre";
      let res = await wa.sendText(p.waId, text);
      if (!res.sent && res.reason === "outside_24h_window" && template) {
        canal = "template";
        res = await wa.sendTemplate(p.waId, template, contact?.langue || "fr", [{ type: "body", parameters: [{ type: "text", text: flat(text) }] }]);
      }
      core.prospects.markRelanceSent(p.waId);
      if (!res.sent) {
        log.warn({ waId: p.waId, reason: res.reason }, "prospect_relance_failed");
        continue;
      }
      core.messages.insert(p.waId, "assistant", canal === "template" ? `[Relance demandée par le client, par template] ${text}` : text, res.messageId ?? null);
      log.info({ waId: p.waId, canal }, "prospect_relance_sent");
    } catch (err) {
      log.error({ waId: p.waId, err: String(err) }, "prospect_relance_error");
    }
  }
}

let running = false;

/** Un passage (toutes les 10 min) : tri quotidien si c'est l'heure, puis relances demandées arrivées à échéance. */
export async function prospectsTick(deps: RelanceDeps, now: number = Date.now()): Promise<void> {
  if (running) return;
  running = true;
  try {
    const { core, llm, model, log } = deps;
    const { day, hour } = parisParts(now);
    const premiere = core.sends.claim("prospects:init");
    // Nouvelle règle de Jacob (8 décembre 2026) : un prix ou un devis n'est jamais « à toi ». Les décisions
    // « à toi de jouer » prises par l'IA avant cette règle sont revues tout de suite, une seule fois.
    const revue = core.sends.claim("prospects:regle-prix-2026-12-08");
    if (revue) {
      const n = core.sqlite.prepare(`UPDATE prospect_decisions SET last_msg_ts = 0 WHERE origine = 'ia' AND decision = 'a_toi'`).run() as { changes?: number };
      log.info({ revues: n.changes }, "prospects_a_toi_a_revoir");
    }
    if (premiere || revue || (hour >= 9 && core.sends.claim(`prospects:${day}`))) {
      await classifyProspects({ core, llm, model, log }, now, premiere || revue ? 150 : 80);
    }
    await sendRequestedRelances(deps, now);
    await sendCatchup({ core: deps.core, wa: deps.wa, log: deps.log }, now);
  } catch (err) {
    deps.log.error({ err: String(err) }, "prospects_tick_failed");
  } finally {
    running = false;
  }
}

export type { Core, Logger };
