import { describe, it, expect } from "vitest";
import { amountMatches, announcedAmounts, findCandidates, formatReport, parsePaymentRead, LOOKS_LIKE_PAYMENT } from "../src/sophia";
import { testCore } from "./helpers";

describe("Sophia — lecture et rapprochement des paiements", () => {
  it("lit le JSON, refuse un montant incertain, ignore le bruit", () => {
    const r = parsePaymentRead('Voici : {"preuve":true,"lisible":true,"montant":"1 250,50","devise":"eur","statut":"reussi"}');
    expect(r).toMatchObject({ preuve: true, lisible: true, montant: 1250.5, devise: "EUR", statut: "reussi" });
    expect(parsePaymentRead('{"preuve":true,"lisible":true,"montant":null}')?.lisible).toBe(false);
    expect(parsePaymentRead("rien")).toBeNull();
  });
  it("rapproche le montant des prix annoncés, jamais sans correspondance", () => {
    const core = testCore();
    core.contacts.upsert("A"); core.contacts.upsert("B");
    core.messages.insert("A", "assistant", "La formule Prestige est à 690 € (ou 1 250 € en premium).");
    core.messages.insert("B", "assistant", "250 € à vie.");
    core.leads.insert("A", { offre: "societe_llc_usa", besoin: "", budget: "", delai: "", score: 0 });
    core.leads.insert("B", { offre: "china_acces", besoin: "", budget: "", delai: "", score: 0 });
    expect(announcedAmounts(core, "A").sort((a, b) => a - b)).toEqual([690, 1250]);
    expect(amountMatches(690, announcedAmounts(core, "A"))).toBe(true);
    expect(amountMatches(null, [690])).toBe(false);
    expect(findCandidates(core, 690).map((c) => c.waId)).toEqual(["A"]);
    expect(findCandidates(core, 999)).toEqual([]);
    core.close();
  });
  it("le rapport rappelle qu'une capture n'est pas un encaissement et signale une devise étrangère", () => {
    const t = formatReport({ preuve: true, lisible: true, montant: 690, devise: "USD", date: "", beneficiaire: "", reference: "", statut: "reussi" },
      [{ leadId: 1, waId: "33600000001", offre: "llc", statut: "devis_envoye", nom: "Marc" }], { announced: [690] });
    expect(t).toContain("pas un encaissement");
    expect(t).toContain("USD");
    expect(t).toContain("jamais seule");
  });
  it("seule une description évoquant un paiement déclenche la lecture", () => {
    expect(LOOKS_LIKE_PAYMENT.test("Capture d'un virement Revolut de 690 €")).toBe(true);
    expect(LOOKS_LIKE_PAYMENT.test("Photo d'un sac noir matelassé")).toBe(false);
  });
});
