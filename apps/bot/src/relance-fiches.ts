import type Anthropic from "@anthropic-ai/sdk";
import { REASONING_HEADROOM, type Core, type Logger, type WhatsAppClient } from "@arbi/core";

/**
 * « Gère les 91 » (Jacob, 15 décembre 2026) : passe UNE fois sur toutes les fiches « Clients prêts à acheter ».
 * Pour chaque client, l'IA lit la vraie conversation et décide :
 *   - RELANCE : un message personnalisé qui rouvre son sujet précis avec la prochaine étape concrète ;
 *   - GAGNE : il a déjà payé → la fiche passe en « Gagné » ;
 *   - PERDU : pas un vrai prospect (litige de marchandise chez un vendeur tiers, hors sujet, refus net…) → « Perdu ».
 * Envoi entre 10 h et 20 h (Paris), quelques clients par passage, texte libre si la fenêtre 24 h est ouverte,
 * sinon le modèle de relance. Un client n'est traité qu'une fois (verrou), jamais Jacob lui-même ni un désinscrit,
 * jamais un client qui a écrit dans les dernières 24 h (le bot lui répond déjà en direct).
 */

export interface RelanceFichesDeps {
  core: Core;
  wa: Pick<WhatsAppClient, "sendText" | "sendTemplate">;
  llm: Anthropic;
  model: string;
  log: Logger;
}

const KEY = "relance-fiches-2026-12-15";
const PAR_PASSAGE = 8;
const WINDOW_MS = 24 * 3600_000 - 10 * 60_000;
const DIRECTEUR = "33778783701";

const SYSTEM =
  "Tu es le secrétariat WhatsApp de Jacob (offres China Access et offres de Jacob). On reprend contact avec un client qui s'était montré intéressé il y a quelques jours ou semaines, et qui n'a pas acheté. " +
  "Lis la vraie conversation et réponds sur UNE seule ligne, dans l'un de ces trois formats exacts : " +
  "« GAGNE » si le client a déjà payé son offre ; " +
  "« PERDU » si ce n'est pas un vrai prospect (litige ou commande de marchandise chez un vendeur tiers comme OG Factory, demande hors de nos offres, refus net, client agressif, simple curiosité sans aucun projet) ; " +
  "« RELANCE: <message> » sinon. " +
  "Le message : tutoiement (vouvoiement si le client vouvoyait), 2 ou 3 phrases courtes, chaleureux et direct, ancré dans SA demande précise (son produit, son projet), sans rien redire de ce qu'on lui a déjà expliqué en détail. " +
  "Il apporte une prochaine étape concrète et se termine par UNE question simple qui appelle un oui. " +
  "Si son offre est en vente sur la boutique, propose-lui de la prendre tout de suite par carte avec le lien de la fiche (Apple https://chinacces.com/products/fournisseur-apple · Sur-Ron https://chinacces.com/products/fournisseur-surron · DJI https://chinacces.com/products/fournisseur-drone-dji · Bijoux 18K https://chinacces.com/products/fournisseur-bijoux-18k · Volants https://chinacces.com/products/fournisseur-volants · NFC https://chinacces.com/products/fournisseur-nfc · Transporteur https://chinacces.com/products/transporteur-chine-europe · Shopper Pro https://chinacces.com/products/shopper-pro · Vinted Pro https://chinacces.com/products/vinted-pro · Trafic Pro https://chinacces.com/products/trafic-pro · Formation China Access https://chinacces.com/products/formation-china-access · agents ou pack : https://chinacces.com/collections/all), ou que Jacob le contacte directement s'il préfère payer par virement ou PayPal. " +
  "Pour une offre hors boutique (LLC, société, offres personnelles de Jacob, location), propose que Jacob le contacte directement pour lancer son projet. " +
  "Repères pour orienter : un article de marque pour soi, à l'unité → OG Factory (vendeur indépendant, pas nous) ; à revendre → l'agent de la catégorie : Maye (maroquinerie, sacs, sneakers de luxe, ceintures, accessoires de luxe), Zyra (vêtements dont CP Company et Stone Island, doudounes, maillots, casquettes, lunettes, montres), Cheng (sneakers et baskets de sport) ; luxe 100 % authentique → Shopper Pro ; iPhone et Apple → fournisseur Apple ; motos électriques → Sur-Ron ; apprendre à importer de Chine → Formation China Access. " +
  "Si le dernier message du client est resté SANS RÉPONSE (indiqué dans la demande), commence par t'excuser en quelques mots pour le retard, réponds vraiment à ce dernier message, puis donne la prochaine étape. Si ce dernier message ne demande rien (merci, ok, au revoir), réponds PERDU s'il n'y a aucun projet, sinon relance normalement. " +
  "Pour le fournisseur Apple uniquement, tu peux dire qu'il ne reste que très peu de places avant que l'offre disparaisse : c'est vrai. " +
  "INTERDIT : inventer un prix, une remise, un cadeau, une promesse ; donner le numéro de Jacob ; dire « je reviens vers toi suite à notre échange » ; culpabiliser ; parler d'un produit qu'on n'a pas. " +
  "Réponds uniquement avec la ligne, sans guillemets.";

type Decision = { kind: "relance"; text: string } | { kind: "gagne" } | { kind: "perdu" } | { kind: "aucune"; motif: string };

const parisHour = (ts: number): number => Number(new Date(ts).toLocaleString("sv-SE", { timeZone: "Europe/Paris" }).slice(11, 13));
const flat = (t: string): string => t.replace(/[\r\n\t]+/g, " ").replace(/ {2,}/g, " ").trim();

export function parseDecision(raw: string): Decision {
  const t = raw.trim().replace(/^["«\s]+|["»\s]+$/g, "");
  if (/^GAGN[EÉ]\b/i.test(t)) return { kind: "gagne" };
  if (/^PERDU\b/i.test(t)) return { kind: "perdu" };
  const m = t.match(/^RELANCE\s*:\s*([\s\S]+)$/i);
  if (!m) return { kind: "aucune", motif: "réponse IA illisible" };
  const text = flat(m[1]!);
  if (text.length < 20 || text.length > 600) return { kind: "aucune", motif: "longueur hors limites" };
  if (!text.includes("?")) return { kind: "aucune", motif: "pas de question" };
  if (/€|\beuros?\b|\$/i.test(text)) return { kind: "aucune", motif: "prix dans la relance" };
  if (/778\s?78\s?37\s?01|wa\.me/i.test(text)) return { kind: "aucune", motif: "numéro de Jacob" };
  const links = text.match(/https?:\/\/\S+/g) ?? [];
  if (links.some((l) => !/^https:\/\/chinacces\.com\//.test(l))) return { kind: "aucune", motif: "lien non autorisé" };
  return { kind: "relance", text };
}

async function decide(deps: RelanceFichesDeps, waId: string, offres: string[], sansReponse = false): Promise<Decision> {
  const { core, llm, model } = deps;
  const hist = core.messages.history(waId, 40) as Array<{ role: string; contenu?: string; content?: string }>;
  const lines = hist
    .map((m) => `${m.role === "user" ? "Client" : m.role === "human" ? "Jacob" : "Bot"} : ${String(m.contenu ?? m.content ?? "").slice(0, 600)}`)
    .join("\n");
  const nom = (core.contacts.get(waId)?.nom ?? "").trim().split(/\s+/)[0] ?? "";
  const user = `Prénom : ${nom && !/^\d/.test(nom) ? nom : "(inconnu)"}\nIntérêt noté : ${offres.join(" ; ") || "—"}${sansReponse ? "\nATTENTION : le dernier message du client est resté SANS RÉPONSE (panne du bot)." : ""}\n\nConversation (du plus ancien au plus récent) :\n${lines}`;
  const r = await llm.messages.create({ model, max_tokens: REASONING_HEADROOM + 400, system: SYSTEM, messages: [{ role: "user", content: user }] });
  const raw = r.content.filter((b): b is Anthropic.Messages.TextBlock => b.type === "text").map((b) => b.text).join(" ");
  return parseDecision(raw);
}

let running = false;

/** Un passage : traite au plus PAR_PASSAGE clients. Ne lève jamais. */
export async function relanceFichesTick(deps: RelanceFichesDeps, now: number = Date.now()): Promise<void> {
  const { core, wa, log } = deps;
  if (running) return;
  const h = parisHour(now);
  if (h < 10 || h >= 20) return;
  running = true;
  try {
    const leads = core.leads.list() as Array<{ id: number; waId: string; offre: string; statut: string }>;
    const byClient = new Map<string, Array<{ id: number; offre: string; statut: string }>>();
    for (const l of leads) {
      const arr = byClient.get(l.waId) ?? [];
      arr.push({ id: l.id, offre: l.offre, statut: l.statut });
      byClient.set(l.waId, arr);
    }
    // Clients dont le dernier message est resté sans réponse depuis le 25 novembre (panne du 9 au 11 décembre…),
    // même sans fiche : ils sont traités de la même façon.
    const sansReponse = new Set(
      (core.sqlite
        .prepare(
          `SELECT m.wa_id AS waId FROM messages m
            WHERE m.id = (SELECT MAX(id) FROM messages WHERE wa_id = m.wa_id)
              AND m.role = 'user' AND m.ts >= ?`,
        )
        .all(Date.parse("2026-11-25T00:00:00Z")) as Array<{ waId: string }>).map((r) => r.waId),
    );
    for (const w of sansReponse) if (!byClient.has(w)) byClient.set(w, []);
    const template = String(core.settings.get("relance_template_name") ?? "").trim();
    let traites = 0;
    for (const [waId, fiches] of byClient) {
      if (traites >= PAR_PASSAGE) break;
      const key = `${KEY}:${waId}`;
      const setStatut = (statut: string): void => {
        for (const f of fiches) if (f.statut !== "gagne") core.leads.setStatut(f.id, statut);
      };
      const contact = core.contacts.get(waId) as { optOut?: boolean | number; modeHumain?: boolean | number } | null | undefined;
      if (waId === DIRECTEUR) {
        if (core.sends.claim(key)) { setStatut("perdu"); log.info({ waId, decision: "perdu", motif: "numéro de Jacob" }, "relance_fiche"); }
        continue;
      }
      if (fiches.length > 0 && fiches.every((f) => f.statut === "gagne" || f.statut === "perdu")) { core.sends.claim(key); continue; }
      if (!contact || contact.optOut) { if (core.sends.claim(key)) log.info({ waId, decision: "ignore", motif: "désinscrit ou inconnu" }, "relance_fiche"); continue; }
      const last = core.sqlite.prepare(`SELECT role, ts FROM messages WHERE wa_id = ? ORDER BY id DESC LIMIT 1`).get(waId) as { role: string; ts: number } | undefined;
      // Conversation active dans les dernières 24 h : le bot (ou Jacob) y répond déjà ; on repassera plus tard.
      if (last && now - last.ts < 24 * 3600_000) continue;
      if (!core.sends.claim(key)) continue;
      traites++;
      let d: Decision;
      try {
        d = await decide(deps, waId, [...new Set(fiches.map((f) => f.offre))], sansReponse.has(waId));
      } catch (err) {
        log.error({ waId, err: String(err) }, "relance_fiche_ia_echec");
        continue;
      }
      if (d.kind === "gagne" || d.kind === "perdu") {
        setStatut(d.kind);
        log.info({ waId, decision: d.kind }, "relance_fiche");
        continue;
      }
      if (d.kind === "aucune") {
        log.info({ waId, decision: "aucune", motif: d.motif }, "relance_fiche");
        continue;
      }
      const lastUser = core.sqlite.prepare(`SELECT MAX(ts) AS t FROM messages WHERE wa_id = ? AND role = 'user'`).get(waId) as { t: number | null };
      const fenetreOuverte = lastUser.t !== null && now - lastUser.t < WINDOW_MS;
      let canal = "libre";
      let res = fenetreOuverte ? await wa.sendText(waId, d.text) : { sent: false, reason: "outside_24h_window" as string | undefined, messageId: undefined as string | undefined };
      if (!res.sent && res.reason === "outside_24h_window" && template) {
        canal = "template";
        const lang = (core.contacts.get(waId) as { langue?: string } | undefined)?.langue || "fr";
        res = await wa.sendTemplate(waId, template, lang, [{ type: "body", parameters: [{ type: "text", text: d.text.slice(0, 900) }] }]);
      }
      if (!res.sent) {
        log.warn({ waId, reason: res.reason }, "relance_fiche_echec_envoi");
        continue;
      }
      core.messages.insert(waId, "assistant", canal === "template" ? `[Relance automatique par template] ${d.text}` : d.text, res.messageId ?? null);
      for (const f of fiches) if (f.statut === "nouveau") core.leads.setStatut(f.id, "en_cours");
      log.info({ waId, decision: "relance", canal }, "relance_fiche");
    }
  } catch (err) {
    log.error({ err: String(err) }, "relance_fiches_tick_failed");
  } finally {
    running = false;
  }
}
