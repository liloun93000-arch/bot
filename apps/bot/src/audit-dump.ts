import { createHash } from "node:crypto";
import type { Core, Logger } from "@arbi/core";

/**
 * Audit commercial : LECTURE SEULE de la base, anonymisé (identifiant client haché, numéros et e-mails masqués),
 * sans aucun appel à Kimi ni envoi de message. Ne s'exécute que si AUDIT_DUMP=1 (variable temporaire),
 * et écrit dans les journaux du serveur un résumé statistique puis un condensé par conversation.
 */
const redact = (t: string): string =>
  t
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "[email]")
    .replace(/\+?\d[\d .-]{7,}\d/g, "[num]")
    .replace(/https?:\/\/\S+/g, (u) => `[lien:${u.replace(/^https?:\/\//, "").split(/[/?#]/)[0]}]`)
    .replace(/\s+/g, " ")
    .trim();

const cut = (t: string, n: number): string => (t.length > n ? `${t.slice(0, n)}…` : t);
const hid = (id: string): string => createHash("sha256").update(`audit:${id}`).digest("hex").slice(0, 6);
const day = (ts: number): string => new Date(ts).toISOString().slice(0, 10);

interface Msg { role: string; contenu: string; ts: number; media_type: string }

export async function runAuditDump(core: Core, log: Logger): Promise<void> {
  const q = <T>(sql: string, ...a: unknown[]): T[] => core.sqlite.prepare(sql).all(...a) as T[];
  const out = (s: string): Promise<void> => new Promise((r) => { log.info(s); setTimeout(r, 15); });
  const one = <T>(sql: string): T => core.sqlite.prepare(sql).get() as T;

  const range = one<{ a: number; b: number; n: number }>(`SELECT MIN(ts) a, MAX(ts) b, COUNT(*) n FROM messages`);
  const byRole = q<{ role: string; n: number }>(`SELECT role, COUNT(*) n FROM messages GROUP BY role`);
  const contactsByStatut = q<{ statut: string; n: number }>(`SELECT statut, COUNT(*) n FROM contacts GROUP BY statut`);
  const leadsByStatut = q<{ statut: string; n: number }>(`SELECT statut, COUNT(*) n FROM leads GROUP BY statut`);
  const alertsBy = q<{ categorie: string; statut: string; n: number }>(`SELECT categorie, statut, COUNT(*) n FROM alerts GROUP BY categorie, statut`);
  const relances = q<{ statut: string; n: number }>(`SELECT statut, COUNT(*) n FROM auto_relances GROUP BY statut`);
  await out(`audit_debut messages=${range.n} du=${day(range.a)} au=${day(range.b)} roles=${byRole.map((r) => `${r.role}:${r.n}`).join(",")}`);
  await out(`audit_contacts_statuts ${contactsByStatut.map((r) => `${r.statut}:${r.n}`).join(",")} | leads ${leadsByStatut.map((r) => `${r.statut}:${r.n}`).join(",") || "aucun"} | relances_auto ${relances.map((r) => `${r.statut}:${r.n}`).join(",") || "aucune"}`);
  await out(`audit_alertes ${alertsBy.map((r) => `${r.categorie}/${r.statut}:${r.n}`).join(", ") || "aucune"}`);

  const ids = q<{ wa_id: string }>(`SELECT wa_id FROM messages GROUP BY wa_id ORDER BY MAX(id) DESC`).map((r) => r.wa_id);
  const PRICE = /\d\s?(?:€|eur(?:os?)?\b)|€\s?\d/i;
  const LINK = /ogfactory|boutique|https?:\/\/|lien/i;
  let nConv = 0, withUser = 0, price = 0, priceThenSilent = 0, priceThenReply = 0, link = 0, linkThenSilent = 0, lastIsUser = 0, human = 0, longReplies = 0, botReplies = 0, questionEnd = 0;
  const lines: string[] = [];
  for (const id of ids) {
    const m = q<Msg>(`SELECT role, contenu, ts, media_type FROM messages WHERE wa_id = ? ORDER BY id`, id);
    nConv++;
    const u = m.filter((x) => x.role === "user");
    if (u.length === 0) continue;
    withUser++;
    const lastPriceIdx = m.reduce((acc, x, i) => (x.role !== "user" && PRICE.test(x.contenu) ? i : acc), -1);
    const lastLinkIdx = m.reduce((acc, x, i) => (x.role !== "user" && LINK.test(x.contenu) ? i : acc), -1);
    const userAfter = (idx: number): boolean => idx >= 0 && m.slice(idx + 1).some((x) => x.role === "user");
    if (lastPriceIdx >= 0) { price++; userAfter(lastPriceIdx) ? priceThenReply++ : priceThenSilent++; }
    if (lastLinkIdx >= 0) { link++; if (!userAfter(lastLinkIdx)) linkThenSilent++; }
    if (m.at(-1)?.role === "user") lastIsUser++;
    if (m.some((x) => x.role === "human")) human++;
    for (const x of m) if (x.role === "assistant") { botReplies++; if (x.contenu.length > 500) longReplies++; if (/\?\s*$/.test(x.contenu.trim())) questionEnd++; }
    const c = one<{ statut: string } | undefined>(`SELECT statut FROM contacts WHERE wa_id = '${id.replace(/'/g, "")}'`);
    const l = q<{ statut: string; offre: string }>(`SELECT statut, offre FROM leads WHERE wa_id = ? ORDER BY id DESC LIMIT 1`, id)[0];
    const st = one<{ s: string | null } | undefined>(`SELECT service_en_cours s FROM conversation_state WHERE wa_id = '${id.replace(/'/g, "")}'`);
    // Condensé : début de la conversation, passages avec prix/lien, fin.
    const keep = new Set<number>([0, 1, 2, m.length - 3, m.length - 2, m.length - 1]);
    if (lastPriceIdx >= 0) { keep.add(lastPriceIdx); keep.add(lastPriceIdx + 1); }
    if (lastLinkIdx >= 0) keep.add(lastLinkIdx);
    const tr = [...keep].filter((i) => i >= 0 && i < m.length).sort((a, b) => a - b)
      .map((i) => `${m[i]!.role === "user" ? "C" : m[i]!.role === "human" ? "J" : "B"}${m[i]!.media_type ? `[${m[i]!.media_type}]` : ""}:${cut(redact(m[i]!.contenu), 170)}`)
      .join(" ¦ ");
    lines.push(`audit_conv id=${hid(id)} du=${day(m[0]!.ts)} au=${day(m.at(-1)!.ts)} msgs=${u.length}c/${m.filter((x) => x.role === "assistant").length}b/${m.filter((x) => x.role === "human").length}j statut=${c?.statut ?? "?"} lead=${l ? `${l.statut}(${cut(redact(l.offre), 30)})` : "-"} service=${cut(redact(st?.s ?? "-"), 30)} prix=${lastPriceIdx >= 0 ? "oui" : "non"} lien=${lastLinkIdx >= 0 ? "oui" : "non"} dernier=${m.at(-1)!.role} :: ${tr}`);
  }
  await out(`audit_entonnoir conversations=${nConv} avec_message_client=${withUser} prix_annonce=${price} (client_a_reecrit_apres=${priceThenReply}, silence_apres_prix=${priceThenSilent}) lien_envoye=${link} (silence_apres_lien=${linkThenSilent}) dernier_message_est_client=${lastIsUser} jacob_intervenu=${human} reponses_bot=${botReplies} (plus_de_500_car=${longReplies}, finissant_par_question=${questionEnd})`);
  for (const l of lines) await out(l);
  await out(`audit_fin conversations_ecrites=${lines.length}`);
}
