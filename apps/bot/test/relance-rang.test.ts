import { describe, it, expect } from "vitest";
import { dueRelances, evaluateRelanceEligibility, planRelances, relanceConfig, recordRelanceSent } from "@arbi/core";
import { testCore } from "./helpers";

const H = 3_600_000;
const WA = "33611111111";
function setup() {
  const core = testCore();
  core.settings.set("relance_auto_actif", true);
  core.settings.set("relance_auto_heure_debut", 0);
  core.settings.set("relance_auto_heure_fin", 0);
  core.contacts.upsert(WA);
  return core;
}

describe("relances : 2e relance et reprise après Jacob", () => {
  it("1re relance puis 2e relance ~48 h plus tard, jamais une 3e", () => {
    const core = setup();
    const t0 = Date.now() - 100 * H;
    core.messages.insert(WA, "user", "Salut je veux le fournisseur Apple, c'est combien ?", undefined, t0);
    core.messages.insert(WA, "assistant", "Salut ! L'accès est à 250 €. Tu veux revendre ou acheter pour toi ?", undefined, t0 + 60_000);
    const cfg = relanceConfig(core);
    // 1re relance due après 12 h
    const v1 = evaluateRelanceEligibility(core, WA, t0 + 13 * H, cfg);
    expect(v1.ok && v1.candidate?.rang).toBe("premiere");
    // relance envoyée : message sortant marqué comme relance
    const relId = core.messages.insert(WA, "assistant", "Tu y réfléchis encore ?", undefined, t0 + 13 * H);
    core.sqlite.prepare(`INSERT INTO auto_relances (wa_id, base_msg_id, base_ts, scheduled_for, statut, created_at, msg_id) VALUES (?, ?, ?, ?, 'envoyee', ?, ?)`).run(WA, 1, t0, t0 + 12 * H, t0, (relId as unknown as { id?: number }).id ?? relId);
    expect(evaluateRelanceEligibility(core, WA, t0 + 20 * H, cfg).reason).toBe("pas_encore");
    const v2 = evaluateRelanceEligibility(core, WA, t0 + 62 * H, cfg);
    expect(v2.ok).toBe(true);
    expect(v2.candidate?.rang).toBe("seconde");
    // 2e relance envoyée → plus rien
    const rel2 = core.messages.insert(WA, "assistant", "Pas de souci si ce n'est plus d'actualité 🙂 Tu veux que je te laisse tranquille ?", undefined, t0 + 62 * H);
    core.sqlite.prepare(`INSERT INTO auto_relances (wa_id, base_msg_id, base_ts, scheduled_for, statut, created_at, msg_id) VALUES (?, ?, ?, ?, 'envoyee', ?, ?)`).run(WA, 2, t0, t0 + 60 * H, t0, (rel2 as unknown as { id?: number }).id ?? rel2);
    expect(evaluateRelanceEligibility(core, WA, t0 + 120 * H, cfg).ok).toBe(false);
    core.close();
  });

  it("client en mode humain, Jacob a écrit en dernier : UNE relance après 48 h, pas avant", () => {
    const core = setup();
    const t0 = Date.now() - 80 * H;
    core.messages.insert(WA, "user", "Je veux une LLC", undefined, t0);
    core.messages.insert(WA, "human", "Je te laisse me relancer quand tu veux qu'on lance la machine", undefined, t0 + 60_000);
    core.contacts.setModeHumain(WA, true);
    const cfg = relanceConfig(core);
    expect(evaluateRelanceEligibility(core, WA, t0 + 30 * H, cfg).reason).toBe("pas_encore");
    const v = evaluateRelanceEligibility(core, WA, t0 + 50 * H, cfg);
    expect(v.ok && v.candidate?.rang).toBe("apres_jacob");
    core.close();
  });

  it("mode humain mais le CLIENT a écrit en dernier : jamais de relance (c'est à Jacob de répondre)", () => {
    const core = setup();
    const t0 = Date.now() - 80 * H;
    core.messages.insert(WA, "human", "Salut", undefined, t0);
    core.messages.insert(WA, "user", "Ok je veux avancer", undefined, t0 + 60_000);
    core.contacts.setModeHumain(WA, true);
    expect(evaluateRelanceEligibility(core, WA, t0 + 50 * H, relanceConfig(core)).ok).toBe(false);
    core.close();
  });

  it("désinscrit (STOP) : jamais, même en mode humain", () => {
    const core = setup();
    const t0 = Date.now() - 80 * H;
    core.messages.insert(WA, "user", "Salut, prix ?", undefined, t0);
    core.messages.insert(WA, "human", "250 €", undefined, t0 + 1000);
    core.contacts.setModeHumain(WA, true);
    core.contacts.setOptOut(WA, true);
    expect(evaluateRelanceEligibility(core, WA, t0 + 60 * H, relanceConfig(core)).reason).toBe("opt_out");
    core.close();
  });
});
