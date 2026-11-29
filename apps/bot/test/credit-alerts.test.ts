import { describe, it, expect } from "vitest";
import { evaluateCredit, saveKimiSnap, type KimiSnap } from "@arbi/core";
import { testCore } from "./helpers";

function mk() {
  const core = testCore();
  const st = new Map<string, string>();
  const sent: string[] = [];
  return { core, store: { get: (k: string) => st.get(k) ?? null, set: (k: string, v: string) => void st.set(k, v) }, sent, send: async (t: string) => (sent.push(t), true) };
}
const snap = (available: number, ts = Date.now()): KimiSnap => ({ ts, available, voucher: 0, cash: available });

describe("alertes crédit Kimi", () => {
  it("10 USD : une seule alerte, pas de répétition, puis 5 USD urgente", async () => {
    const t = mk();
    await evaluateCredit(t.core, t.store, snap(11), null, t.send);
    expect(t.sent).toHaveLength(0);
    await evaluateCredit(t.core, t.store, snap(10), snap(11), t.send);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toContain("préventif");
    expect(t.sent[0]).toContain("10.00 USD");
    await evaluateCredit(t.core, t.store, snap(9), snap(10), t.send);
    await evaluateCredit(t.core, t.store, snap(8), snap(9), t.send);
    expect(t.sent).toHaveLength(1);
    await evaluateCredit(t.core, t.store, snap(5), snap(8), t.send);
    expect(t.sent).toHaveLength(2);
    expect(t.sent[1]).toContain("URGENT");
    await evaluateCredit(t.core, t.store, snap(4), snap(5), t.send);
    expect(t.sent).toHaveLength(2);
  });
  it("recharge : seuils réinitialisés, nouvelle alerte possible ensuite", async () => {
    const t = mk();
    await evaluateCredit(t.core, t.store, snap(4), null, t.send);
    await evaluateCredit(t.core, t.store, snap(50), snap(4), t.send);
    expect(t.sent[1]).toContain("RÉTABLI");
    await evaluateCredit(t.core, t.store, snap(9), snap(50), t.send);
    expect(t.sent).toHaveLength(3);
    expect(t.sent[2]).toContain("préventif");
  });
  it("recharge partielle sous le seuil urgent : pas de ré-alerte inutile", async () => {
    const t = mk();
    await evaluateCredit(t.core, t.store, snap(4), null, t.send);
    await evaluateCredit(t.core, t.store, snap(8), snap(4), t.send);
    expect(t.sent).toHaveLength(1);
  });
  it("zéro : pas de doublon (l'incident critique du moniteur s'en charge), puis alerte si recharge insuffisante", async () => {
    const t = mk();
    await evaluateCredit(t.core, t.store, snap(0), snap(3), t.send);
    expect(t.sent).toHaveLength(0);
    await evaluateCredit(t.core, t.store, snap(8), snap(0), t.send);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toContain("Projet : ARBI JACOB");
    const u = mk();
    await evaluateCredit(u.core, u.store, snap(0), snap(3), u.send);
    await evaluateCredit(u.core, u.store, snap(60), snap(0), u.send);
    expect(u.sent).toHaveLength(0);
  });
  it("échec d'envoi : on retentera au relevé suivant", async () => {
    const t = mk();
    let ok = false;
    const send = async (x: string) => (ok ? (t.sent.push(x), true) : false);
    await evaluateCredit(t.core, t.store, snap(9), null, send);
    expect(t.sent).toHaveLength(0);
    ok = true;
    await evaluateCredit(t.core, t.store, snap(9), snap(9), send);
    expect(t.sent).toHaveLength(1);
  });
  it("autonomie : uniquement avec ≥ 6 h de relevés réels", async () => {
    const t = mk();
    const now = Date.now();
    saveKimiSnap(t.core, snap(30, now - 12 * 3_600_000));
    saveKimiSnap(t.core, snap(10, now));
    await evaluateCredit(t.core, t.store, snap(10, now), snap(30, now - 12 * 3_600_000), t.send);
    expect(t.sent[0]).toContain("Autonomie estimée");
    expect(t.sent[0]).toContain("Consommation récente");
    const u = mk();
    saveKimiSnap(u.core, snap(10, now));
    await evaluateCredit(u.core, u.store, snap(10, now), null, u.send);
    expect(u.sent[0]).not.toContain("Autonomie");
  });
});
