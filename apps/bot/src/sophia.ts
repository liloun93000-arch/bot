import type Anthropic from "@anthropic-ai/sdk";
import { confirmLeadWon, type Core, type Logger } from "@arbi/core";
import { pairingCode } from "./monitoring";

/**
 * SOPHIA — comptable d'ARBI JACOB (Telegram). Elle lit les captures de paiement et les rapproche des prix ANNONCÉS aux clients.
 * Règles (reprises d'OG Factory) :
 *  - une capture ne vaut jamais encaissement : par défaut Sophia PROPOSE, et seul un humain valide d'un bouton
 *    (SOPHIA_AUTO=1 permet de marquer « gagné » seule sur correspondance exacte et unique) ;
 *  - rien n'est inventé : montant illisible ou sans correspondance → question, jamais de fiche forcée ;
 *  - toute décision est tracée (table sophia_preuves) ; un seul humain appairé (/start <code>) peut valider.
 */

export interface PaymentRead {
  preuve: boolean;
  lisible: boolean;
  montant: number | null;
  devise: string;
  date: string;
  beneficiaire: string;
  reference: string;
  statut: string;
}

export const PAYMENT_PROOF_SYSTEM = `Tu lis une capture d'écran ou une photo qui est peut-être la preuve d'un paiement (virement bancaire, Revolut, PayPal, Wise, crypto, reçu…). Réponds UNIQUEMENT par un objet JSON, sans texte autour :
{"preuve":true|false,"lisible":true|false,"montant":nombre ou null,"devise":"EUR|USD|CNY|USDT|…","date":"jj/mm/aaaa hh:mm ou vide","beneficiaire":"nom lu ou vide","reference":"référence/ID lu ou vide","statut":"reussi|en_cours|echec|inconnu"}
"preuve" = true seulement si l'image montre réellement une opération de paiement. Ne devine JAMAIS un montant : s'il n'est pas clairement lisible, mets "montant":null et "lisible":false. Une seule opération : celle qui apparaît en grand ; s'il y en a plusieurs, prends la plus récente et mets "statut":"inconnu".`;

export function parsePaymentRead(text: string): PaymentRead | null {
  const m = /\{[\s\S]*\}/.exec(text);
  if (!m) return null;
  try {
    const o = JSON.parse(m[0]) as Record<string, unknown>;
    const n = typeof o.montant === "number" ? o.montant : typeof o.montant === "string" ? Number(o.montant.replace(/\s/g, "").replace(",", ".")) : NaN;
    const montant = Number.isFinite(n) && n > 0 && n < 1_000_000 ? Math.round(n * 100) / 100 : null;
    return {
      preuve: o.preuve === true,
      lisible: o.lisible === true && montant !== null,
      montant,
      devise: String(o.devise ?? "").toUpperCase().slice(0, 8),
      date: String(o.date ?? "").slice(0, 30),
      beneficiaire: String(o.beneficiaire ?? "").slice(0, 80),
      reference: String(o.reference ?? "").slice(0, 60),
      statut: ["reussi", "en_cours", "echec", "inconnu"].includes(String(o.statut)) ? String(o.statut) : "inconnu",
    };
  } catch {
    return null;
  }
}

export async function readPaymentProof(
  client: Anthropic,
  model: string,
  image: { data: Buffer; mime: string },
  log: Logger,
): Promise<PaymentRead | null> {
  const mime = image.mime.split(";")[0]?.trim() ?? "";
  if (!["image/jpeg", "image/png", "image/webp", "image/gif"].includes(mime) || image.data.byteLength > 4 * 1024 * 1024) return null;
  try {
    const r = await client.messages.create({
      model,
      max_tokens: 2500,
      system: PAYMENT_PROOF_SYSTEM,
      ...({ output_config: { effort: "low" } } as Record<string, unknown>),
      messages: [{ role: "user", content: [
        { type: "image", source: { type: "base64", media_type: mime as "image/jpeg", data: image.data.toString("base64") } },
        { type: "text", text: "Lis cette capture." },
      ] }],
    });
    const text = r.content.filter((b): b is Anthropic.Messages.TextBlock => b.type === "text").map((b) => b.text).join("\n");
    return parsePaymentRead(text);
  } catch (err) {
    log.warn(`sophia_lecture_echec ${String(err).slice(0, 200)}`);
    return null;
  }
}

/** Description vision qui ressemble à une preuve de paiement : seul cas où Sophia fait un second appel (coût maîtrisé). */
export const LOOKS_LIKE_PAYMENT = /(virement|paiement|transaction|re[cç]u de paiement|revolut|paypal|wise|montant|transfert|relev[ée] bancaire|usdt|crypto|iban|op[ée]ration)/i;

/** Montants en euros ANNONCÉS dans la conversation (messages du bot ou de Jacob). */
export function announcedAmounts(core: Core, waId: string): number[] {
  const rows = core.sqlite.prepare(`SELECT contenu FROM messages WHERE wa_id = ? AND role IN ('assistant','human')`).all(waId) as Array<{ contenu: string }>;
  const out = new Set<number>();
  for (const r of rows) {
    for (const m of r.contenu.matchAll(/(\d{1,3}(?:[  .]\d{3})+(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?)\s?(?:€|eur(?:os?)?\b)|€\s?(\d+(?:[.,]\d{1,2})?)/gi)) {
      const raw = (m[1] ?? m[2] ?? "").replace(/[  ](?=\d{3}\b)/g, "").replace(/\.(?=\d{3}\b)/g, "").replace(",", ".");
      const n = Number(raw);
      if (Number.isFinite(n) && n > 0 && n < 100_000) out.add(Math.round(n * 100) / 100);
    }
  }
  return [...out];
}

export function amountMatches(amount: number | null, announced: number[]): boolean {
  return amount !== null && announced.some((a) => Math.abs(a - amount) < 0.51);
}

export interface Candidate { leadId: number; waId: string; offre: string; statut: string; nom: string }

/** Fiches non gagnées dont la conversation a annoncé ce montant (ou, sans montant, la fiche de la conversation donnée). */
export function findCandidates(core: Core, amount: number | null, waId?: string): Candidate[] {
  const leads = core.sqlite
    .prepare(`SELECT l.id AS leadId, l.wa_id AS waId, l.offre AS offre, l.statut AS statut, COALESCE(c.nom, '') AS nom
                FROM leads l LEFT JOIN contacts c ON c.wa_id = l.wa_id
               WHERE l.statut <> 'gagne' ${waId ? "AND l.wa_id = ?" : ""} ORDER BY l.ts DESC LIMIT 400`)
    .all(...(waId ? [waId] : [])) as Candidate[];
  if (waId) return leads.slice(0, 1);
  const seen = new Set<string>();
  const hits: Candidate[] = [];
  for (const l of leads) {
    if (seen.has(l.waId)) continue;
    seen.add(l.waId);
    if (amountMatches(amount, announcedAmounts(core, l.waId))) hits.push(l);
    if (hits.length >= 3) break;
  }
  return hits;
}

const masked = (waId: string): string => `…${waId.slice(-4)}`;

export function formatReport(read: PaymentRead, cands: Candidate[], opts: { waId?: string; announced?: number[]; auto?: boolean }): string {
  const lines = ["🧾 SOPHIA — CAPTURE DE PAIEMENT", ""];
  lines.push(`Montant lu : ${read.montant !== null ? `${read.montant} ${read.devise || "?"}` : "illisible"}`);
  if (read.date) lines.push(`Date : ${read.date}`);
  if (read.beneficiaire) lines.push(`Bénéficiaire : ${read.beneficiaire}`);
  if (read.reference) lines.push(`Référence : ${read.reference}`);
  lines.push(`Statut lu : ${read.statut}`);
  if (read.devise && read.devise !== "EUR") lines.push(`⚠️ Devise ${read.devise} : ce n'est pas de l'euro, à vérifier.`);
  if (read.statut === "echec") lines.push("⚠️ L'opération semble en échec ou refusée.");
  lines.push("");
  if (!read.lisible) lines.push("Je n'arrive pas à lire le montant avec certitude : je ne propose rien. Envoyez une capture plus nette.");
  else if (cands.length === 0) lines.push(opts.waId ? "Aucune fiche commerciale ouverte pour ce client." : `Aucune conversation n'a annoncé ${read.montant} €. Je ne rapproche rien sans correspondance.`);
  else {
    if (opts.announced?.length && read.montant !== null && opts.announced.every((a) => a - read.montant! > 0.51)) lines.push(`ℹ️ Montant inférieur à tous les prix annoncés (${opts.announced.join(" / ")} €) : acompte ou paiement partiel ?`, "");
    for (const c of cands) lines.push(`• ${c.nom || masked(c.waId)} (${masked(c.waId)}) — ${c.offre}${amountMatches(read.montant, announcedAmounts0(c, opts.announced)) ? " — montant annoncé identique ✅" : " — ⚠️ montant différent de ceux annoncés"}`);
    lines.push("");
    lines.push(opts.auto ? "Marqué « gagné » automatiquement (SOPHIA_AUTO)." : "Je ne valide jamais seule : vérifiez que l'argent est bien arrivé, puis validez.");
  }
  lines.push("", "Une capture n'est pas un encaissement : seule la réception réelle l'est.");
  return lines.join("\n");
}
const announcedAmounts0 = (_c: Candidate, a?: number[]): number[] => a ?? [];

export interface SophiaDeps {
  core: Core;
  log: Logger;
  token: string;
  llm: Anthropic;
  model: string;
  auto?: boolean;
  fetchFn?: typeof fetch;
}

export function createSophia(deps: SophiaDeps) {
  const { core, log, token } = deps;
  const f = deps.fetchFn ?? fetch;
  const api = (m: string): string => `https://api.telegram.org/bot${token}/${m}`;
  core.sqlite.prepare(`CREATE TABLE IF NOT EXISTS monitor_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)`).run();
  const get = (k: string): string | null => (core.sqlite.prepare(`SELECT value FROM monitor_state WHERE key = ?`).get(k) as { value: string } | undefined)?.value ?? null;
  const set = (k: string, v: string): void => void core.sqlite.prepare(`INSERT OR REPLACE INTO monitor_state (key, value) VALUES (?, ?)`).run(k, v);
  core.sqlite.prepare(`CREATE TABLE IF NOT EXISTS sophia_preuves (
    id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, wa_id TEXT NOT NULL DEFAULT '', lead_id INTEGER,
    montant REAL, devise TEXT NOT NULL DEFAULT '', lecture TEXT NOT NULL DEFAULT '', source TEXT NOT NULL DEFAULT '',
    statut TEXT NOT NULL DEFAULT 'en_attente', decide_ts INTEGER)`).run();
  const chat = (): string => get("sophia_chat") ?? "";
  /** Plafond de lectures par jour (protège le crédit Kimi) : SOPHIA_MAX_LECTURES_JOUR, 30 par défaut. */
  const maxReads = Number(process.env.SOPHIA_MAX_LECTURES_JOUR ?? "30") || 30;
  function takeRead(): boolean {
    const key = `sophia_lectures_${new Date().toISOString().slice(0, 10)}`;
    const n = Number(get(key) ?? "0");
    if (n >= maxReads) return false;
    set(key, String(n + 1));
    return true;
  }

  async function send(text: string, keyboard?: Array<Array<{ text: string; callback_data: string }>>): Promise<boolean> {
    const id = chat();
    if (!id) { log.warn("sophia_sans_conversation (appairage /start non fait)"); return false; }
    try {
      const r = await f(api("sendMessage"), { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: id, text, ...(keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {}) }) });
      if (!r.ok) log.warn(`sophia_envoi_echec http=${r.status} ${(await r.text().catch(() => "")).slice(0, 120)}`);
      return r.ok;
    } catch (e) { log.warn(`sophia_envoi_erreur ${String(e).slice(0, 120)}`); return false; }
  }

  /** Rapproche une lecture, enregistre la preuve et prévient l'humain. */
  async function report(read: PaymentRead, source: string, waId?: string): Promise<void> {
    const cands = read.lisible && read.preuve ? findCandidates(core, read.montant, waId) : [];
    const dup = read.lisible && read.reference
      ? (core.sqlite.prepare(`SELECT id, statut FROM sophia_preuves WHERE montant = ? AND lecture LIKE ? AND statut IN ('en_attente','valide','valide_auto') ORDER BY id DESC LIMIT 1`).get(read.montant, `%"reference":${JSON.stringify(read.reference)}%`) as { id: number; statut: string } | undefined)
      : undefined;
    const announced = waId ? announcedAmounts(core, waId) : read.montant !== null ? [read.montant] : [];
    const id = Number((core.sqlite.prepare(`INSERT INTO sophia_preuves (ts, wa_id, lead_id, montant, devise, lecture, source) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(Date.now(), waId ?? cands[0]?.waId ?? "", cands[0]?.leadId ?? null, read.montant, read.devise, JSON.stringify(read), source) as { lastInsertRowid: number | bigint }).lastInsertRowid);
    const exact = !dup && cands.length === 1 && read.statut !== "echec" && (!read.devise || read.devise === "EUR") && (waId ? amountMatches(read.montant, announced) : true);
    if (deps.auto && exact && cands[0]) {
      const ok = confirmLeadWon(core, cands[0].leadId, "sophia", `Capture lue : ${read.montant} ${read.devise} ${read.reference}`.trim());
      core.sqlite.prepare(`UPDATE sophia_preuves SET statut = ?, decide_ts = ? WHERE id = ?`).run(ok ? "valide_auto" : "refuse", Date.now(), id);
      await send(formatReport(read, cands, { ...(waId ? { waId } : {}), announced, auto: ok }));
      return;
    }
    const kb = cands.length && !dup
      ? [...cands.map((c) => [{ text: `✅ Reçu — gagné : ${c.nom || masked(c.waId)}`.slice(0, 60), callback_data: `ok:${id}:${c.leadId}` }]), [{ text: "❌ Pas reçu / ignorer", callback_data: `no:${id}` }]]
      : [[{ text: "Ignorer", callback_data: `no:${id}` }]];
    await send((dup ? `⚠️ Cette référence a déjà été vue (preuve n°${dup.id}, ${dup.statut}) : je ne propose pas de nouvelle validation.\n\n` : "") + formatReport(read, cands, { ...(waId ? { waId } : {}), announced }), kb);
    log.info(`sophia_preuve id=${id} source=${source} montant=${read.montant ?? "?"} candidats=${cands.length}`);
  }

  async function handleCallback(cb: { id: string; data?: string; from?: { id?: number }; message?: { chat?: { id?: number } } }): Promise<void> {
    const answer = (text: string): Promise<unknown> => f(api("answerCallbackQuery"), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ callback_query_id: cb.id, text }) }).catch(() => undefined);
    if (String(cb.message?.chat?.id ?? "") !== chat()) { await answer("Non autorisé."); return; }
    const [kind, pid, lid] = (cb.data ?? "").split(":");
    const row = core.sqlite.prepare(`SELECT id, statut, lecture FROM sophia_preuves WHERE id = ?`).get(Number(pid)) as { id: number; statut: string; lecture: string } | undefined;
    if (!row || row.statut !== "en_attente") { await answer("Déjà traité."); return; }
    if (kind === "ok" && lid) {
      const read = JSON.parse(row.lecture) as PaymentRead;
      const ok = confirmLeadWon(core, Number(lid), "sophia", `Capture lue : ${read.montant} ${read.devise} ${read.reference} — validée par l'humain`.trim());
      core.sqlite.prepare(`UPDATE sophia_preuves SET statut = ?, lead_id = ?, decide_ts = ? WHERE id = ?`).run(ok ? "valide" : "refuse", Number(lid), Date.now(), row.id);
      await answer(ok ? "Fiche passée en « gagné »." : "Impossible de mettre à jour la fiche.");
      await send(ok ? `✅ Preuve n°${row.id} validée : fiche passée en « gagné ».` : `⚠️ Preuve n°${row.id} : la fiche n'a pas pu être mise à jour.`);
    } else {
      core.sqlite.prepare(`UPDATE sophia_preuves SET statut = 'ignore', decide_ts = ? WHERE id = ?`).run(Date.now(), row.id);
      await answer("Ignoré.");
    }
  }

  async function download(fileId: string): Promise<{ data: Buffer; mime: string } | null> {
    const r = await f(api(`getFile?file_id=${encodeURIComponent(fileId)}`));
    const j = (await r.json()) as { result?: { file_path?: string } };
    if (!j.result?.file_path) return null;
    const d = await f(`https://api.telegram.org/file/bot${token}/${j.result.file_path}`);
    if (!d.ok) return null;
    const path = j.result.file_path.toLowerCase();
    return { data: Buffer.from(await d.arrayBuffer()), mime: path.endsWith(".png") ? "image/png" : path.endsWith(".webp") ? "image/webp" : "image/jpeg" };
  }

  type Update = { update_id: number; message?: { text?: string; caption?: string; photo?: Array<{ file_id: string }>; document?: { file_id: string; mime_type?: string }; chat?: { id?: number; type?: string } }; callback_query?: Parameters<typeof handleCallback>[0] };

  async function handleMessage(m: NonNullable<Update["message"]>): Promise<void> {
    const text = (m.text ?? "").trim();
    const chatId = m.chat?.id;
    if (!chatId || m.chat?.type !== "private") return;
    if (!chat()) {
      if (text.toLowerCase() === `/start ${pairingCode(token)}`) {
        set("sophia_chat", String(chatId));
        await send("✅ SOPHIA — ARBI JACOB\n\nEnvoyez-moi ici une capture de paiement (avec, si possible, le numéro du client en légende) : je lis le montant, je le rapproche des prix annoncés et je vous demande de valider. Je ne marque rien « gagné » sans votre accord.");
      }
      return;
    }
    if (String(chatId) !== chat()) return;
    const fileId = m.photo?.at(-1)?.file_id ?? (m.document?.mime_type?.startsWith("image/") ? m.document.file_id : undefined);
    if (/^\/preuves\b/i.test(text)) {
      const rows = core.sqlite.prepare(`SELECT id, montant, devise, statut, wa_id FROM sophia_preuves ORDER BY id DESC LIMIT 10`).all() as Array<{ id: number; montant: number | null; devise: string; statut: string; wa_id: string }>;
      await send(rows.length ? "🧾 Dernières preuves :\n" + rows.map((r) => `n°${r.id} — ${r.montant ?? "?"} ${r.devise} — ${r.statut}${r.wa_id ? " — " + masked(r.wa_id) : ""}`).join("\n") : "Aucune preuve enregistrée.");
      return;
    }
    if (/^\/(aide|help|start)\b/i.test(text)) { await send("Envoyez-moi une capture de paiement (photo ; légende facultative : le numéro du client). Je lis le montant, je le rapproche des prix annoncés et vous validez d'un bouton.\n/preuves : les 10 dernières preuves."); return; }
    if (!fileId) { if (text) await send("Envoyez-moi une capture de paiement (photo). Légende facultative : le numéro du client. /aide pour le détail."); return; }
    const img = await download(fileId);
    if (img && !takeRead()) { await send(`Limite de ${maxReads} lectures par jour atteinte (protection du crédit Kimi). Réessayez demain ou relevez SOPHIA_MAX_LECTURES_JOUR.`); return; }
    const read = img ? await readPaymentProof(deps.llm, deps.model, img, log) : null;
    if (!read) { await send("Je n'ai pas pu lire cette image. Réessayez avec une capture plus nette."); return; }
    if (!read.preuve) { await send("Cette image ne ressemble pas à une preuve de paiement."); return; }
    const digits = (m.caption ?? "").replace(/\D/g, "");
    const waId = digits.length >= 6 ? (core.sqlite.prepare(`SELECT wa_id FROM contacts WHERE wa_id LIKE ? ORDER BY rowid DESC LIMIT 1`).get(`%${digits.slice(-9)}`) as { wa_id: string } | undefined)?.wa_id : undefined;
    await report(read, "telegram", waId);
  }

  let offset = Number(get("sophia_offset") ?? "0");
  let stopped = false;
  async function loop(): Promise<void> {
    while (!stopped) {
      try {
        const r = await f(api(`getUpdates?timeout=20&offset=${offset}`), { signal: AbortSignal.timeout(30_000) });
        if (!r.ok) { log.warn(`sophia_getupdates http=${r.status}`); await new Promise((res) => setTimeout(res, 15_000)); continue; }
        const body = (await r.json()) as { result?: Update[] };
        for (const u of body.result ?? []) {
          offset = u.update_id + 1;
          set("sophia_offset", String(offset));
          try {
            await api2.processUpdate(u);
          } catch (e) { log.warn(`sophia_message_echec ${String(e).slice(0, 200)}`); }
        }
      } catch (e) {
        if (!/abort|timeout/i.test(String(e))) log.warn(`sophia_boucle ${String(e).slice(0, 160)}`);
        await new Promise((res) => setTimeout(res, 5_000));
      }
    }
  }

  const api2 = {
    /** Vérifie le jeton et l'accès à Telegram, sans rien écouter ni envoyer. */
    async diagnose(): Promise<boolean> {
      try {
        const r = await f(api("getMe"), { signal: AbortSignal.timeout(10_000) });
        const j = (await r.json().catch(() => ({}))) as { ok?: boolean; result?: { username?: string }; description?: string };
        log.info(`sophia_diagnostic http=${r.status} ok=${String(j.ok)} bot=${j.result?.username ?? "?"} ${j.description ?? ""}`.trim());
        return j.ok === true;
      } catch (e) {
        const c = (e as { cause?: { code?: string; message?: string } }).cause;
        log.warn(`sophia_diagnostic_echec ${String(e).slice(0, 80)} cause=${c?.code ?? c?.message ?? "?"}`);
        return false;
      }
    },
    /** Traite une mise à jour Telegram (utilisé par la boucle et par les tests). */
    async processUpdate(u: Update): Promise<void> {
      if (u.callback_query) await handleCallback(u.callback_query);
      else if (u.message) await handleMessage(u.message);
    },
    start(): void { void loop(); log.info(`sophia_demarree appairee=${chat() ? "oui" : "non (/start " + pairingCode(token) + ")"} auto=${deps.auto ? "oui" : "non"}`); },
    stop(): void { stopped = true; },
    report,
    /** Capture reçue d'un client sur WhatsApp : lue seulement si la description vision évoque un paiement. */
    async onClientImage(waId: string, description: string, image: { data: Buffer; mime: string }): Promise<void> {
      if (!chat() || !LOOKS_LIKE_PAYMENT.test(description)) return;
      if (!takeRead()) { log.warn("sophia_limite_jour_atteinte"); return; }
      const read = await readPaymentProof(deps.llm, deps.model, image, log);
      if (read?.preuve) await report(read, "whatsapp", waId);
    },
  };
  return api2;
}
