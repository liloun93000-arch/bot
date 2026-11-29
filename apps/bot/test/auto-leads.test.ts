import { describe, it, expect } from "vitest";
import { autoCreateLeads } from "../src/auto-leads";
import { testCore } from "./helpers";

describe("fiches commerciales automatiques", () => {
  it("crée une fiche seulement si prestation identifiée ET prix annoncé ; jamais deux fois ; jamais pour un STOP", () => {
    const core = testCore();
    for (const w of ["A", "B", "C", "D"]) core.contacts.upsert(w);
    const st = (w: string, svc: string) => core.state.save({ ...core.state.get(w), serviceEnCours: svc });
    st("A", "societe_llc_usa"); core.messages.insert("A", "user", "LLC ?"); core.messages.insert("A", "assistant", "La formule Prestige est à 690 €.");
    st("B", "societe_llc_usa"); core.messages.insert("B", "user", "LLC ?"); core.messages.insert("B", "assistant", "Dis-moi ton projet.");
    st("C", "china_acces_formation"); core.messages.insert("C", "user", "Apple ?"); core.messages.insert("C", "assistant", "250 € à vie."); core.contacts.setOptOut("C", true);
    expect(autoCreateLeads(core)).toBe(1);
    expect(autoCreateLeads(core)).toBe(0);
    const leads = core.sqlite.prepare(`SELECT wa_id, offre FROM leads`).all();
    expect(leads).toEqual([{ wa_id: "A", offre: "societe_llc_usa" }]);
    core.close();
  });
});
