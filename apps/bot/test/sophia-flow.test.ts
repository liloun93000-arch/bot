import { describe, it, expect, vi } from "vitest";
import { createSophia } from "../src/sophia";
import { pairingCode } from "../src/monitoring";
import { silentLogger, testCore } from "./helpers";

const TOKEN = "123:TEST";
const CHAT = 4242;

function setup(opts: { reads?: object[]; auto?: boolean; env?: Record<string, string> } = {}) {
  for (const [k, v] of Object.entries(opts.env ?? {})) process.env[k] = v;
  const core = testCore();
  const sent: Array<{ text: string; kb?: unknown }> = [];
  const answers: string[] = [];
  let llmCalls = 0;
  const reads = [...(opts.reads ?? [{ preuve: true, lisible: true, montant: 690, devise: "EUR", statut: "reussi", reference: "REF1" }])];
  const llm = { messages: { create: async () => { llmCalls++; return { content: [{ type: "text", text: JSON.stringify(reads.length > 1 ? reads.shift() : reads[0]) }] }; } } } as never;
  const fetchFn = vi.fn(async (url: string, init?: { body?: string }) => {
    const body = init?.body ? JSON.parse(init.body) : {};
    if (url.includes("/sendMessage")) { sent.push({ text: body.text, kb: body.reply_markup?.inline_keyboard }); return new Response("{}"); }
    if (url.includes("/answerCallbackQuery")) { answers.push(body.text); return new Response("{}"); }
    if (url.includes("/getFile")) return new Response(JSON.stringify({ result: { file_path: "photos/a.jpg" } }));
    if (url.includes("/file/bot")) return new Response(new Uint8Array([1, 2, 3]));
    if (url.includes("/getMe")) return new Response(JSON.stringify({ ok: true, result: { username: "sophia_test_bot" } }));
    return new Response("{}", { status: 404 });
  });
  const sophia = createSophia({ core, log: silentLogger(), token: TOKEN, llm, model: "m", ...(opts.auto ? { auto: true } : {}), fetchFn: fetchFn as never });
  const pair = () => sophia.processUpdate({ update_id: 1, message: { text: `/start ${pairingCode(TOKEN)}`, chat: { id: CHAT, type: "private" } } });
  const photo = (caption?: string, chat = CHAT) => sophia.processUpdate({ update_id: 2, message: { photo: [{ file_id: "f1" }], ...(caption ? { caption } : {}), chat: { id: chat, type: "private" } } });
  const click = (data: string, chat = CHAT) => sophia.processUpdate({ update_id: 3, callback_query: { id: "c1", data, message: { chat: { id: chat } } } });
  const lead = (wa: string, text: string) => {
    core.contacts.upsert(wa);
    core.messages.insert(wa, "assistant", text);
    core.leads.insert(wa, { offre: "societe_llc_usa", besoin: "", budget: "", delai: "", score: 0 });
    return (core.sqlite.prepare(`SELECT id FROM leads WHERE wa_id = ?`).get(wa) as { id: number }).id;
  };
  const statut = (id: number) => (core.sqlite.prepare(`SELECT statut FROM leads WHERE id = ?`).get(id) as { statut: string }).statut;
  return { core, sophia, sent, answers, pair, photo, click, lead, statut, calls: () => llmCalls };
}

describe("Sophia — parcours complet (sans aucun appel réel)", () => {
  it("appairage : mauvais code ignoré, bon code accepté, étranger refusé ensuite", async () => {
    const t = setup();
    await t.sophia.processUpdate({ update_id: 1, message: { text: "/start nimportequoi", chat: { id: 9, type: "private" } } });
    expect(t.sent).toHaveLength(0);
    await t.pair();
    expect(t.sent[0]!.text).toContain("SOPHIA");
    await t.photo(undefined, 777);
    expect(t.calls()).toBe(0);
    expect(t.sent).toHaveLength(1);
  });

  it("photo + bouton : propose, ne valide rien seule, puis passe « gagné » au clic (une seule fois)", async () => {
    const t = setup();
    const id = t.lead("33611111111", "La formule est à 690 €.");
    await t.pair();
    await t.photo("client 33611111111");
    const last = t.sent.at(-1)!;
    expect(last.text).toContain("jamais seule");
    expect(t.statut(id)).not.toBe("gagne");
    const pid = (t.core.sqlite.prepare(`SELECT id FROM sophia_preuves ORDER BY id DESC LIMIT 1`).get() as { id: number }).id;
    await t.click(`ok:${pid}:${id}`);
    expect(t.statut(id)).toBe("gagne");
    await t.click(`ok:${pid}:${id}`);
    expect(t.answers.at(-1)).toBe("Déjà traité.");
  });

  it("un clic venant d'une autre conversation est refusé", async () => {
    const t = setup();
    const id = t.lead("33611111111", "690 €");
    await t.pair();
    await t.photo("33611111111");
    const pid = (t.core.sqlite.prepare(`SELECT id FROM sophia_preuves ORDER BY id DESC LIMIT 1`).get() as { id: number }).id;
    await t.click(`ok:${pid}:${id}`, 999);
    expect(t.answers.at(-1)).toBe("Non autorisé.");
    expect(t.statut(id)).not.toBe("gagne");
  });

  it("montant illisible ou sans correspondance : aucune validation proposée", async () => {
    const t = setup({ reads: [{ preuve: true, lisible: false, montant: null, devise: "", statut: "inconnu" }, { preuve: true, lisible: true, montant: 123, devise: "EUR", statut: "reussi" }] });
    t.lead("33611111111", "690 €");
    await t.pair();
    await t.photo();
    expect(t.sent.at(-1)!.text).toContain("ne propose rien");
    await t.photo();
    expect(t.sent.at(-1)!.text).toContain("Aucune conversation n'a annoncé 123");
    expect(JSON.stringify(t.sent.at(-1)!.kb)).not.toContain("ok:");
  });

  it("image qui n'est pas un paiement : message clair, aucune trace de fiche", async () => {
    const t = setup({ reads: [{ preuve: false, lisible: false, montant: null, devise: "", statut: "inconnu" }] });
    await t.pair();
    await t.photo();
    expect(t.sent.at(-1)!.text).toContain("ne ressemble pas");
  });

  it("référence déjà vue : pas de seconde validation ; mode auto seulement sur correspondance exacte et unique", async () => {
    const t = setup({ auto: true });
    const id = t.lead("33611111111", "690 €");
    await t.pair();
    await t.photo("33611111111");
    expect(t.statut(id)).toBe("gagne");
    expect(t.sent.at(-1)!.text).toContain("automatiquement");
    const id2 = t.lead("33622222222", "690 €");
    await t.photo("33622222222");
    expect(t.sent.at(-1)!.text).toContain("déjà été vue");
    expect(t.statut(id2)).not.toBe("gagne");
  });

  it("devise étrangère ou opération en échec : jamais d'automatisme", async () => {
    const t = setup({ auto: true, reads: [{ preuve: true, lisible: true, montant: 690, devise: "USD", statut: "reussi", reference: "X" }] });
    const id = t.lead("33611111111", "690 €");
    await t.pair();
    await t.photo("33611111111");
    expect(t.statut(id)).not.toBe("gagne");
    expect(t.sent.at(-1)!.text).toContain("USD");
  });

  it("plafond quotidien : au-delà, plus aucun appel Kimi", async () => {
    const t = setup({ env: { SOPHIA_MAX_LECTURES_JOUR: "1" } });
    await t.pair();
    await t.photo();
    await t.photo();
    expect(t.calls()).toBe(1);
    expect(t.sent.at(-1)!.text).toContain("Limite");
    delete process.env.SOPHIA_MAX_LECTURES_JOUR;
  });

  it("image d'un client sur WhatsApp : lue seulement si la description évoque un paiement", async () => {
    const t = setup();
    const id = t.lead("33611111111", "690 €");
    await t.pair();
    await t.sophia.onClientImage("33611111111", "Photo d'un sac noir", { data: Buffer.from([1]), mime: "image/jpeg" });
    expect(t.calls()).toBe(0);
    await t.sophia.onClientImage("33611111111", "Capture d'un virement Revolut", { data: Buffer.from([1]), mime: "image/jpeg" });
    expect(t.calls()).toBe(1);
    expect(JSON.stringify(t.sent.at(-1)!.kb)).toContain(`ok:`);
    expect(t.statut(id)).not.toBe("gagne");
  });

  it("sans appairage, rien n'est lu ni envoyé ; /preuves liste l'historique ; diagnostic du jeton", async () => {
    const t = setup();
    await t.sophia.onClientImage("33611111111", "virement", { data: Buffer.from([1]), mime: "image/jpeg" });
    expect(t.calls()).toBe(0);
    expect(await t.sophia.diagnose()).toBe(true);
    await t.pair();
    await t.sophia.processUpdate({ update_id: 5, message: { text: "/preuves", chat: { id: CHAT, type: "private" } } });
    expect(t.sent.at(-1)!.text).toContain("Aucune preuve");
  });
});
