import { copyFile, mkdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { NIVEAU4_MESSAGE, NIVEAU4_MESSAGE_V8, isRealQuestion, type Core, type Logger } from "@arbi/core";

/**
 * Les 6 PDF China Access (V9.2) installés automatiquement dans « Fichiers du bot » : 4 catalogues + 2 kits
 * affiliés. À l'installation V9.2 (une seule fois), les anciennes fiches de ces clés sont remplacées par
 * les nouveaux fichiers, et tous les anciens PDF périmés (CATALOGUE_…, « ARBI JACOB ») sont désactivés.
 */
export const CHINA_ACCESS_CATALOGUES = [
  { cle: "catalogue_apple", fichier: "CA_APPLE_TECH_V93.pdf", nom: "Catalogue Apple & Tech — China Access", description: "Grille Apple, consoles et reconditionné (section 38). À envoyer si le client choisit le PDF plutôt que la réponse modèle par modèle." },
  { cle: "catalogue_vehicules", fichier: "CA_VEHICULES_V92.pdf", nom: "Catalogue Véhicules électriques — China Access", description: "31 véhicules électriques, deux prix par modèle (section 39). À envoyer si le client choisit le PDF." },
  { cle: "catalogue_drones", fichier: "CA_DRONES_V92.pdf", nom: "Catalogue Drones DJI — China Access", description: "Les références DJI par gamme (section 47). À envoyer si le client choisit le PDF." },
  { cle: "catalogue_volants", fichier: "CA_VOLANTS_V92.pdf", nom: "Catalogue Volants auto sport — China Access", description: "Les familles de volants par marque (section 46). À envoyer si le client choisit le PDF." },
  { cle: "kit_affilie", fichier: "CA_KIT_AFFILIE_V93.pdf", nom: "Kit affilié — China Access", description: "Pour un nouvel affilié : fonctionnement du programme et offres (section 64)." },
  { cle: "info_formation_china_access", fichier: "CA_INFO_FORMATION_CHINA_ACCESS_V1.pdf", nom: "[INFO] Formation China Access - Programme - CHINA ACCESS", description: "Programme de la Formation China Access et du pack complet avec les 3 agents. À envoyer quand le client hésite sur cette formation ou demande ce qu'elle contient. Un seul PDF à la fois, celui de l'offre discutée." },
  { cle: "info_trafic_pro", fichier: "CA_INFO_TRAFIC_PRO_V1.pdf", nom: "[INFO] Trafic Pro - Programme - CHINA ACCESS", description: "Programme de Trafic Pro. À envoyer quand le client hésite sur Trafic Pro ou demande ce qu'il contient. Un seul PDF à la fois, celui de l'offre discutée." },
  { cle: "info_vinted_pro", fichier: "CA_INFO_VINTED_PRO_V1.pdf", nom: "[INFO] Vinted Pro - Programme - CHINA ACCESS", description: "Programme de Vinted Pro. À envoyer quand le client hésite sur Vinted Pro ou demande ce qu'il contient. Un seul PDF à la fois, celui de l'offre discutée." },
  { cle: "info_shopper_pro", fichier: "CA_INFO_SHOPPER_PRO_V1.pdf", nom: "[INFO] Shopper Pro - Programme - CHINA ACCESS", description: "Présentation de Shopper Pro. À envoyer quand le client hésite sur Shopper Pro ou demande ce qu'il contient. Un seul PDF à la fois, celui de l'offre discutée." },
  { cle: "info_fournisseurs_agents", fichier: "CA_INFO_FOURNISSEURS_AGENTS_V1.pdf", nom: "[INFO] Accès fournisseurs et agents - CHINA ACCESS", description: "Les accès fournisseurs (Apple, DJI, Bijoux 18K, Surron, Volants, NFC, Transporteur) et les 3 agents avec leurs tarifs. À envoyer quand le client demande ce que vous proposez en fournisseurs ou en agents, au lieu d'un long message." },
  { cle: "kit_vente", fichier: "CA_KIT_VENTE_V94.pdf", nom: "Kit de vente affilié — China Access", description: "Pour un affilié qui veut vendre : méthode TikTok, Snap et lives, messages types, objections (section 64)." },
] as const;

const NEW_KEYS = new Set<string>(CHINA_ACCESS_CATALOGUES.map((c) => c.cle));

export async function installCatalogues(core: Core, seedDir: string, mediaDir: string, log: Logger): Promise<void> {
  await mkdir(mediaDir, { recursive: true }).catch(() => undefined);
  // V9.2, une seule fois : les fiches existantes de ces clés pointent vers les anciens PDF → retirées pour être recréées,
  // et les autres anciens catalogues / kits périmés sont désactivés (pas supprimés).
  if (core.sends.claim("seed:catalogues:v9.2")) {
    for (const c of CHINA_ACCESS_CATALOGUES) {
      const old = core.botFiles.byCle(c.cle);
      if (old && old.fichier !== c.fichier) core.botFiles.remove(old.id);
    }
    for (const f of core.botFiles.list()) {
      if (NEW_KEYS.has(f.cle) || f.actif !== 1) continue;
      if (/catalogue|kit|drone|volant|moto|surron|talaria|v[ée]hicule|apple|arbi jacob/i.test(`${f.cle} ${f.nom} ${f.fichier}`)) {
        core.botFiles.toggle(f.id);
        log.info({ cle: f.cle }, "old_catalogue_disabled_v92");
      }
    }
  }
  // V9.3, une seule fois : catalogue Apple sans la ligne « Quantité minimum » (décision de Jacob : le bot ne parle
  // jamais du minimum de lui-même). L'ancienne fiche est retirée pour être recréée avec le nouveau PDF.
  if (core.sends.claim("seed:catalogue_apple:v9.3")) {
    const apple = CHINA_ACCESS_CATALOGUES.find((c) => c.cle === "catalogue_apple");
    const old = core.botFiles.byCle("catalogue_apple");
    if (apple && old && old.fichier !== apple.fichier) core.botFiles.remove(old.id);
  }
  // Kits affiliés V9.3, une seule fois : plus de « 20 pièces » pour Apple (Jacob confirme le minimum au cas par cas).
  if (core.sends.claim("seed:kits_affilies:v9.3")) {
    for (const cle of ["kit_affilie", "kit_vente"]) {
      const neuf = CHINA_ACCESS_CATALOGUES.find((c) => c.cle === cle);
      const old = core.botFiles.byCle(cle);
      if (neuf && old && old.fichier !== neuf.fichier) core.botFiles.remove(old.id);
    }
  }
  // Kit de vente V9.4, une seule fois : retour à la réponse « 20 pièces par commande, mélangeables » à la
  // question « Il y a un minimum ? » (décision de Jacob : réponse claire quand on la pose).
  if (core.sends.claim("seed:kit_vente:v9.4")) {
    const neuf = CHINA_ACCESS_CATALOGUES.find((c) => c.cle === "kit_vente");
    const old = core.botFiles.byCle("kit_vente");
    if (neuf && old && old.fichier !== neuf.fichier) core.botFiles.remove(old.id);
  }
  for (const c of CHINA_ACCESS_CATALOGUES) {
    if (core.botFiles.byCle(c.cle)) continue;
    const src = join(seedDir, c.fichier);
    try {
      const info = await stat(src);
      await copyFile(src, join(mediaDir, c.fichier));
      core.botFiles.create({ cle: c.cle, nom: c.nom, description: c.description, fichier: c.fichier, mime: "application/pdf", kind: "document", taille: info.size });
      log.info({ cle: c.cle }, "catalogue_pdf_installed");
    } catch (err) {
      log.error({ err: String(err), cle: c.cle }, "catalogue_pdf_install_failed");
    }
  }
  // Message niveau 4 : l'ancien texte est remplacé par le message de secours paiement, sauf s'il a été personnalisé.
  if (String(core.settings.get("niveau4_message")) === NIVEAU4_MESSAGE_V8) core.settings.set("niveau4_message", NIVEAU4_MESSAGE);
}

/**
 * Script China Access V9.1 : remplace ENTIÈREMENT le catalogue en place (notice : « on ne fusionne
 * pas, on écrase »), une seule fois, et seulement si le fichier livré est complet (« FIN DU SCRIPT
 * V9.1 » tout en bas). L'ancienne version reste dans l'historique des versions du back-office.
 */
export const SCRIPT_END_MARKER = "FIN DU SCRIPT V9.2";

export async function installScript(core: Core, path: string, log: Logger): Promise<boolean> {
  let content: string;
  try {
    content = await readFile(path, "utf8");
  } catch (err) {
    log.error({ err: String(err), path }, "script_v91_read_failed");
    return false;
  }
  if (!content.trimEnd().split("\n").slice(-3).join("\n").includes(SCRIPT_END_MARKER)) {
    log.error({ path }, "script_v91_incomplete");
    return false;
  }
  if (core.catalogue.current().contenu === content) return false;
  if (!core.sends.claim("seed:catalogue:v9.2")) return false; // déjà installé une fois : Jacob garde la main ensuite
  core.catalogue.save(content, "Script V9.2 (secrétariat de Jacob + affiliés) — remplace entièrement l'ancien");
  log.info({ chars: content.length }, "script_v91_installed");
  return true;
}

/**
 * Correction ponctuelle demandée par Lilou (15/11/2026) : le fournisseur casquettes vend environ 18 €
 * la casquette hors envoi, pas 31 €. Appliquée une seule fois au catalogue EN LIGNE (les autres
 * modifications faites depuis le dashboard sont conservées).
 */
export function fixCasquettesPrice(core: Core, log: Logger): boolean {
  const cur = core.catalogue.current().contenu;
  const old = /PRIX PRODUIT : environ 31 € la casquette à l.unité \(hors expédition\)\./;
  if (!old.test(cur)) return false;
  if (!core.sends.claim("fix:casquettes:18eur")) return false;
  core.catalogue.save(cur.replace(old, "PRIX PRODUIT : environ 18 € la casquette (hors expédition)."), "Correction : fournisseur casquettes ≈ 18 € la casquette hors envoi (au lieu de 31 €)");
  log.info({}, "fix_casquettes_price_applied");
  return true;
}

/**
 * Vérification + nettoyage casquettes (rejoué à chaque démarrage, sans effet s'il n'y a rien) :
 * toute connaissance apprise de Jacob qui donne 31 € pour les casquettes est retirée (historique gardé),
 * et le journal confirme ce que le bot lit réellement sur les casquettes.
 */
export function auditCasquettes(core: Core, log: Logger): void {
  const retirees: Array<{ id: number; sujet: string }> = [];
  for (const e of core.knowledge.entries.active()) {
    const t = JSON.stringify(e);
    if (/casquette/i.test(t) && /\b31\s*(€|euros?\b)/i.test(t)) {
      core.knowledge.entries.remove(e.id, "admin", "Prix casquettes faux (31 €) — le bon prix est d'environ 18 € hors envoi");
      retirees.push({ id: e.id, sujet: String(e.sujet) });
    }
  }
  const cat = core.catalogue.current().contenu;
  const casq = core.knowledge.entries.active().filter((e) => /casquette/i.test(JSON.stringify(e)));
  const MOQ_RE = /(minimum de 20|20 pi[eè]ces|MOQ de 20|20 pièces mixables)/i;
  const moqCat = cat.split("\n").map((l, i) => ({ l, i })).filter((x) => MOQ_RE.test(x.l));
  const moqEntries = core.knowledge.entries.active().filter((e) => MOQ_RE.test(JSON.stringify(e)));
  log.info(
    `audit_moq blocApple=${cat.includes("ARBI:APPLE-NOMOQ-V1")} lignesCatalogue=${moqCat.length}${moqCat.length ? ` [${moqCat.slice(0, 6).map((x) => `L${x.i + 1}: ${x.l.trim().slice(0, 110)}`).join(" | ")}]` : ""} entreesConnaissances=${moqEntries.length}${moqEntries.length ? ` [${moqEntries.slice(0, 6).map((e) => `#${e.id} ${String(e.sujet).slice(0, 40)}: ${String(e.reponse).slice(0, 110)}`).join(" | ")}]` : ""}`,
  );
  log.info(
    {
      catalogue18: /environ 18 € la casquette/.test(cat),
      catalogue31: /31 € la casquette/.test(cat),
      connaissancesRetirees: retirees,
      connaissancesCasquettesRestantes: casq.map((e) => ({ id: e.id, extrait: JSON.stringify(e).slice(0, 300) })),
    },
    `audit_casquettes catalogue18=${/environ 18 € la casquette/.test(cat)} retirees=${retirees.length}${retirees.length ? ` [${retirees.map((r) => `#${r.id} ${r.sujet}`).join(" | ")}]` : ""} restantes=${casq.length}${casq.length ? ` [${casq.map((e) => `#${e.id} ${e.sujet}: ${e.reponse.slice(0, 120)}`).join(" | ")}]` : ""}`,
  );
}

/**
 * Nettoyage : alertes / demandes Jacob ouvertes à cause d'une simple formule de conversation
 * (« salut ça va », « ça va et toi », « hmdl »…). Elles sont closes, le client n'est plus « en alerte »
 * et ses questions de ce type sortent de « sans réponse ». Idempotent (rejoué à chaque démarrage).
 */
export function cleanupSmallTalkAlerts(core: Core, log: Logger): string[] {
  // Correction ponctuelle : l'alerte 22 de cette vague (« Les dernier ») était une vraie réponse
  // client fermée à tort par la 1re version du filtre → rouverte, une seule fois.
  if (core.sends.claim("fix:reopen-alert-les-dernier")) {
    core.sqlite.prepare(`UPDATE alerts SET statut = 'ouverte', treated_at = NULL WHERE statut <> 'ouverte' AND dernier_message = 'Les dernier'`).run();
    core.sqlite.prepare(`UPDATE contacts SET statut = 'alerte' WHERE wa_id IN (SELECT wa_id FROM alerts WHERE statut = 'ouverte' AND dernier_message = 'Les dernier')`).run();
  }
  const closed: string[] = [];
  for (const a of core.alerts.open()) {
    if (a.categorie === "Réservation d'appel") continue; // une réservation n'est jamais de la politesse
    // Ce que le client a VRAIMENT écrit : le motif (« Jacob doit reprendre la conversation : … »),
    // sinon le dernier message reçu avant l'alerte, sinon le texte enregistré dans l'alerte.
    const fromMotif = /^Jacob doit reprendre la conversation : (.*?)(?: — |$)/.exec(a.motif)?.[1] ?? "";
    const lastBefore = (
      core.sqlite
        .prepare(`SELECT contenu FROM messages WHERE wa_id = ? AND role = 'user' AND ts <= ? ORDER BY id DESC LIMIT 1`)
        .get(a.waId, a.createdAt + 60_000) as { contenu: string } | undefined
    )?.contenu.replace(/^\[[^\]]*\]\s*/, "");
    const txt = fromMotif || lastBefore || a.dernierMessage || "";
    log.info(`cleanup_check alerte ${a.id} : « ${txt.slice(0, 80)} » → ${isRealQuestion(txt) ? "vraie demande" : "politesse"}`);
    if (txt && !isRealQuestion(txt)) {
      core.alerts.markTreated(a.id);
      if (!core.alerts.hasOpenFor(a.waId)) core.contacts.setStatut(a.waId, "en_cours");
      closed.push(`alerte ${a.id} (+${a.waId}) « ${txt.slice(0, 60)} »`);
    }
  }
  for (const e of core.knowledge.escalations.open()) {
    if (!isRealQuestion(e.question)) {
      core.knowledge.escalations.cancel(e.id);
      closed.push(`demande ${e.id} (+${e.waId}) « ${e.question.slice(0, 60)} »`);
    }
  }
  for (const q of core.questions.unanswered(500)) {
    if (!isRealQuestion(q.texte)) core.sqlite.prepare(`UPDATE questions SET repondue = 1 WHERE id = ?`).run(q.id);
  }
  log.info(`cleanup_small_talk: ${closed.length} fermée(s)${closed.length ? " — " + closed.join(" | ") : ""}`);
  return closed;
}
