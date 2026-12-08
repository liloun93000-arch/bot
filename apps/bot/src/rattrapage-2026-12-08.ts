import type { Core, Logger, WhatsAppClient } from "@arbi/core";

/**
 * Rattrapage unique décidé par Jacob le 8 décembre 2026 : clients à qui l'ancien bot avait promis
 * « Jacob revient vers toi » pour un prix ou un appel. Chacun reçoit UNE fois la bonne réponse
 * (prix chez le fournisseur, lien de la boutique, numéro de Jacob), entre 10 h et 20 h (heure de Paris),
 * seulement si la conversation n'a pas bougé depuis (sinon le bot actuel a déjà répondu).
 */
const DEPUIS = Date.parse("2026-12-08T04:30:00Z");
const APPLE = "https://chinacces.com/products/fournisseur-apple";
const JACOB = "https://wa.me/33778783701";

const MESSAGES: Array<{ waId: string; text: string; depuis?: number }> = [
  {
    waId: "33777568476",
    text: `Salut, pour tes 20 iPhone 12 mini et 13 mini : ces modèles ne sont pas dans notre grille, c'est le fournisseur Apple qui te donne directement le prix et la dispo une fois l'accès pris (250 €, à vie). Et 20 pièces, c'est pile le minimum de commande. Attention, il ne reste que 3 places pour ce fournisseur. Accès par carte ici : ${APPLE} ou avec Jacob sur WhatsApp : ${JACOB}`,
  },
  {
    waId: "594694470623",
    text: `Salut, pour ton accès au fournisseur Apple (250 €, à vie) : tu peux payer par carte tout de suite ici, tu reçois l'accès par e-mail juste après : ${APPLE}. Pour un virement, écris directement à Jacob sur WhatsApp : ${JACOB}. Il ne reste que 3 places pour ce fournisseur.`,
  },
  {
    waId: "33755619550",
    text: `Salut, pour ton projet de LLC et l'appel que tu voulais : écris directement à Jacob sur WhatsApp au +33 7 78 78 37 01, il t'appelle : ${JACOB}`,
  },
  {
    waId: "923186625375",
    text: `Salut, pour l'appel au sujet du fournisseur Apple et du cargo depuis Hong Kong : écris directement à Jacob sur WhatsApp au +33 7 78 78 37 01, il t'appelle : ${JACOB}. Il ne reste que 3 places pour le fournisseur Apple.`,
  },
  {
    waId: "33787251113",
    text: `Salut Kévin, pour le 17 Pro Max 512 Go reconditionné : c'est le fournisseur Apple qui te donne le prix exact selon le grade et le stock, directement une fois l'accès pris (250 €, à vie). Il ne reste que 3 places pour ce fournisseur. Accès par carte : ${APPLE} ou avec Jacob sur WhatsApp : ${JACOB}`,
  },
  // Demandés par Jacob à 6 h 28 : son premier envoi depuis le tableau de bord a été refusé par WhatsApp (fenêtre fermée).
  {
    waId: "33610052027",
    depuis: Date.parse("2026-12-08T05:35:00Z"),
    text: `Salut, c'est Jacob 👋 Pour Shopper Pro, écris-moi directement sur WhatsApp au +33 7 78 78 37 01 : ${JACOB} et je te donne le moyen de paiement tout de suite.`,
  },
  {
    waId: "33663318241",
    depuis: Date.parse("2026-12-08T05:35:00Z"),
    text: `Salut, c'est Jacob 👋 Pour ton compte Snap, écris-moi directement sur WhatsApp au +33 7 78 78 37 01 : ${JACOB} et on regarde ça ensemble.`,
  },
  {
    waId: "32466156926",
    text: `Bonjour, pour vos lots d'iPhone 8, SE 2020 et SE 2022 : ces modèles ne sont pas dans notre grille, c'est le fournisseur Apple qui vous donne directement les prix et la dispo une fois l'accès pris (250 €, à vie). Il ne reste que 3 places pour ce fournisseur. Accès par carte : ${APPLE} ou avec Jacob sur WhatsApp : ${JACOB}`,
  },
];

const parisHour = (ts: number): number => Number(new Date(ts).toLocaleString("sv-SE", { timeZone: "Europe/Paris" }).slice(11, 13));

export async function sendCatchup(deps: { core: Core; wa: Pick<WhatsAppClient, "sendText" | "sendTemplate">; log: Logger }, now: number = Date.now()): Promise<void> {
  const { core, wa, log } = deps;
  const h = parisHour(now);
  if (h < 10 || h >= 20) return;
  const template = String(core.settings.get("relance_template_name") ?? "").trim();
  for (const m of MESSAGES) {
    const key = `catchup:2026-12-08:${m.waId}${m.depuis ? ":jacob" : ""}`;
    const contact = core.contacts.get(m.waId) as { opt_out?: number; optOut?: number | boolean } | null | undefined;
    if (!contact || contact.opt_out === 1 || contact.optOut === 1 || contact.optOut === true) continue;
    const moved = m.depuis
      ? core.sqlite.prepare(`SELECT 1 FROM messages WHERE wa_id = ? AND role = 'user' AND ts >= ? LIMIT 1`).get(m.waId, m.depuis)
      : core.sqlite.prepare(`SELECT 1 FROM messages WHERE wa_id = ? AND ts >= ? LIMIT 1`).get(m.waId, DEPUIS);
    if (moved) continue;
    if (!core.sends.claim(key)) continue;
    try {
      let canal = "libre";
      let res = await wa.sendText(m.waId, m.text);
      if (!res.sent && res.reason === "outside_24h_window" && template) {
        canal = "template";
        res = await wa.sendTemplate(m.waId, template, "fr", [{ type: "body", parameters: [{ type: "text", text: m.text }] }]);
      }
      if (!res.sent) {
        log.warn({ waId: m.waId, reason: res.reason }, "catchup_failed");
        continue;
      }
      core.messages.insert(m.waId, "assistant", canal === "template" ? `[Relance automatique par template] ${m.text}` : m.text, res.messageId ?? null);
      log.info({ waId: m.waId, canal }, "catchup_sent");
    } catch (err) {
      log.error({ waId: m.waId, err: String(err) }, "catchup_error");
    }
  }
}
