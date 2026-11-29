import { describe, expect, it } from "vitest";
import { clearOfftopic, isOfftopicMuted, offtopicInstruction, offtopicState, recordOfftopic, STRIKE_TTL_MS } from "@arbi/core";
import { executeTool, exposedTools } from "../src/tools";
import { SalesAgent } from "../src/agent";
import { fakeLlmSeq, fakeWa, makeAnalysis, silentLogger, testAlertDeps, testCore } from "./helpers";

const WA = "33612345678";
const toolCtx = (core: ReturnType<typeof testCore>) => ({
  waId: WA, core, wa: fakeWa(), alertDeps: testAlertDeps(core, fakeWa()), state: core.state.get(WA), log: silentLogger(),
  flags: { alertFired: false, niveau4Sent: false }, lastClientMessage: "x",
}) as never;

describe("Hors sujet : compteur persistant, seuil de trois, aucune liste de mots-clés", () => {
  it("1re → réponse brève ; 2e → rappel du numéro réservé ; 3e → silence", () => {
    const core = testCore();
    expect(offtopicInstruction(recordOfftopic(core, WA).strikes)).toMatch(/n°1.*ne proposons pas.*AUCUN tutoriel/s);
    expect(offtopicInstruction(recordOfftopic(core, WA).strikes)).toMatch(/n°2.*réservé aux prestations/s);
    const third = recordOfftopic(core, WA);
    expect(third.muted).toBe(true);
    expect(offtopicInstruction(third.strikes)).toMatch(/VIDE/);
    expect(isOfftopicMuted(core, WA)).toBe(true);
    core.close();
  });

  it("le compteur survit à un redémarrage (stocké en base) et s'efface après 7 jours", () => {
    const core = testCore();
    recordOfftopic(core, WA, 1_000);
    recordOfftopic(core, WA, 2_000);
    expect(offtopicState(core, WA).strikes).toBe(2);       // relu depuis la base, pas depuis la mémoire
    expect(recordOfftopic(core, WA, 2_000 + STRIKE_TTL_MS + 1).strikes).toBe(1);
    core.close();
  });

  it("une vraie demande lève le silence et remet à zéro : aucun blocage définitif", () => {
    const core = testCore();
    for (let i = 0; i < 3; i++) recordOfftopic(core, WA);
    clearOfftopic(core, WA);
    expect(offtopicState(core, WA)).toMatchObject({ strikes: 0, muted: false });
    core.close();
  });

  it("l'outil hors_sujet est exposé au modèle et applique la consigne du bon numéro", async () => {
    expect(exposedTools().map((t) => t.name)).toContain("hors_sujet");
    const core = testCore();
    core.contacts.upsert(WA);
    const ctx = toolCtx(core);
    expect(await executeTool("hors_sujet", { motif: "vidéo de chat" }, ctx)).toMatch(/n°1/);
    expect(await executeTool("hors_sujet", { motif: "tutoriel" }, ctx)).toMatch(/n°2/);
    expect(await executeTool("hors_sujet", { motif: "encore" }, ctx)).toMatch(/n°3.*VIDE/s);
    core.close();
  });
});

describe("Client en silence : Kimi juge chaque message avec une requête minuscule", () => {
  function agentFor(core: ReturnType<typeof testCore>, texts: string[]) {
    const llm = fakeLlmSeq(texts);
    const wa = fakeWa();
    return { llm, agent: new SalesAgent({ core, client: llm, model: "m", wa, alertDeps: testAlertDeps(core, wa), log: silentLogger() }) };
  }

  it("message toujours hors sujet : aucune réponse, aucun nouvel avertissement, un seul appel court", async () => {
    const core = testCore();
    core.contacts.upsert(WA);
    for (let i = 0; i < 3; i++) recordOfftopic(core, WA);
    core.messages.insert(WA, "user", "donne-moi la recette des crêpes");
    const { llm, agent } = agentFor(core, ["HORS_SUJET"]);
    const r = await agent.respond(WA, makeAnalysis({ combinedText: "donne-moi la recette des crêpes" }));
    expect(r.text).toBeNull();
    expect(llm.calls).toBe(1);
    expect(isOfftopicMuted(core, WA)).toBe(true);
    core.close();
  });

  it("vraie demande commerciale après abus : le silence est levé et la conversation reprend normalement", async () => {
    const core = testCore();
    core.contacts.upsert(WA);
    for (let i = 0; i < 3; i++) recordOfftopic(core, WA);
    core.messages.insert(WA, "user", "Bonjour, je voudrais 10 iPhone");
    const { agent } = agentFor(core, ["COMMERCIAL", "Bien sûr, voici les tarifs."]);
    const r = await agent.respond(WA, makeAnalysis({ combinedText: "Bonjour, je voudrais 10 iPhone" }));
    expect(r.text).toBe("Bien sûr, voici les tarifs.");
    expect(isOfftopicMuted(core, WA)).toBe(false);
    expect(offtopicState(core, WA).strikes).toBe(0);
    core.close();
  });

  it("un client jamais averti ne passe pas par le jugement : aucun surcoût", async () => {
    const core = testCore();
    core.contacts.upsert(WA);
    core.messages.insert(WA, "user", "salut");
    const { llm, agent } = agentFor(core, ["Salut !"]);
    await agent.respond(WA, makeAnalysis());
    expect(llm.calls).toBe(1);
    core.close();
  });
});
