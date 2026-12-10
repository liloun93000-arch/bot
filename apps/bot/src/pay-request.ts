import { logDecision, normalizeText, notifyAdmins, type AlertDeps, type Core, type Logger, type PayRequestType } from "@arbi/core";

/**
 * Case « Veulent payer » (décision de Jacob, 8 décembre 2026) : un client qui veut clairement payer, ou qui
 * demande un appel, crée une fiche dans le tableau de bord ET une notification WhatsApp à Jacob.
 * Le bot continue la conversation (ce n'est pas une alerte, rien n'est mis en pause).
 */

/** Le client demande à appeler / être appelé / joindre Jacob au téléphone. */
export function isCallRequest(text: string): boolean {
  const t = normalizeText(text);
  return /\b(appel|appeler|appelle|appelez|rappel|rappeler|telephone|call|facetime|visio|s appeler|on s appelle|joindre jacob|parler a jacob|parler avec jacob|numero de jacob|son numero|ton numero|votre numero|humain|un vrai|une vraie personne|quelqu un de reel|personne reelle|jacob en direct)\b/.test(t);
}

export async function recordPayRequest(
  deps: { core: Core; log: Logger; alertDeps: AlertDeps },
  p: { waId: string; type: PayRequestType; offre?: string; detail?: string; dernierMessage: string },
): Promise<{ created: boolean }> {
  const { core, log } = deps;
  const r = core.payRequests.add({ waId: p.waId, type: p.type, offre: p.offre, detail: p.detail });
  if (r.deduped) {
    logDecision(log, "pay_request_deduped", { waId: p.waId, type: p.type });
    return { created: false };
  }
  const contact = core.contacts.get(p.waId);
  const clientLabel = contact?.nom ? `${contact.nom} (+${p.waId})` : `+${p.waId}`;
  const titre = p.type === "appel" ? "📞 APPEL" : "💶 VENTE";
  const offre = p.offre?.trim() || core.state.get(p.waId).serviceEnCours || "offre non précisée";
  try {
    const channels = await notifyAdmins(deps.alertDeps, {
      waId: p.waId,
      clientLabel,
      categorie: titre,
      intention: offre,
      resume:
        p.type === "appel"
          ? `Pourquoi : ${p.detail?.trim() || "il veut te parler"} (${offre}). À faire : contacte-le, le bot lui a dit que tu l'appelles ou lui écris sur son WhatsApp.`
          : `Pourquoi : ${p.detail?.trim() || `il veut payer ${offre}`}. À faire : contacte-le pour finaliser le paiement (PayPal, virement ou lien de la boutique).`,
      motif: p.type === "appel" ? "Client chaud : il veut te parler" : "Vente : le client veut payer",
      dernierMessage: p.dernierMessage,
      logRef: `pay-${r.id}`,
    });
    logDecision(log, "pay_request_created", { waId: p.waId, type: p.type, id: r.id, notifiedVia: channels.join(",") || "aucune" });
  } catch (err) {
    log.error({ waId: p.waId, err: String(err) }, "pay_request_notify_failed");
  }
  return { created: true };
}
