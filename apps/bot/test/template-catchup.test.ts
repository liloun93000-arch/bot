import { describe, expect, it } from "vitest";
import { testCore } from "./helpers";
import { templateCatchup } from "../src/template-catchup";

const H = 3600_000;
function setup() {
  const core = testCore();
  const now = Date.now();
  const sent: Array<[string, string]> = [];
  const log = { info: () => {}, warn: () => {} };
  const failMsg = (wa: string, text: string, wamid: string, ts: number, code = 131047) => {
    core.contacts.upsert(wa);
    core.messages.insert(wa, "assistant", text, wamid, ts);
    core.delivery.record({ wamid, status: "failed", ts, waId: wa, errorCode: code, errorMessage: "x" });
  };
  const deps = (over: object = {}) => ({
    core, now, log, templateName: "relance_client", isDirector: (w: string) => w === "DIR", pauseMs: 0, probeWaitMs: 0,
    sendTemplate: async (w: string, _n: string, _l: string, c: unknown[]) => {
      sent.push([w, (c as any)[0].parameters[0].text]);
      return { sent: true, messageId: `new-${sent.length}` };
    },
    ...over,
  });
  return { core, now, sent, failMsg, deps };
}

describe("Relance par modèle des réponses jamais livrées", () => {
  it("un message par client (le plus récent), texte aplati, ignore désinscrits/humain/directeur/trop long, une seule fois", async () => {
    const t = setup();
    t.failMsg("A", "ancienne", "a1", t.now - 5 * H);
    t.failMsg("A", "dernière réponse\navec saut", "a2", t.now - 4 * H);
    t.failMsg("B", "pour B", "b1", t.now - 3 * H, 131042);
    t.failMsg("C", "désinscrit", "c1", t.now - 3 * H); t.core.contacts.setOptOut("C", true);
    t.failMsg("D", "humain", "d1", t.now - 3 * H); t.core.contacts.setModeHumain("D", true);
    t.failMsg("DIR", "jacob", "g1", t.now - 3 * H);
    t.failMsg("E", "x".repeat(950), "e1", t.now - 3 * H);
    t.failMsg("F", "périmé", "f0", t.now - 4 * H);
    t.core.messages.insert("F", "assistant", "livré", "f1", t.now - 3 * H);
    t.core.delivery.record({ wamid: "f1", status: "delivered", ts: t.now, waId: "F" });
    const r = await templateCatchup(t.deps());
    expect(t.sent.map((x) => x[0])).toEqual(["A", "B", "E"]);
    expect(t.sent[0]![1]).toBe("dernière réponse avec saut");
    expect(t.sent[2]![1].length).toBeLessThanOrEqual(900);
    expect(t.sent[2]![1]).toContain("Réponds ici pour recevoir la suite");
    expect(r.tronques).toBe(1);
    await templateCatchup(t.deps());
    expect(t.sent).toHaveLength(3);
  });

  it("s'arrête après le test si Meta refuse le premier envoi", async () => {
    const t = setup();
    t.failMsg("A", "a", "a1", t.now - 3 * H);
    t.failMsg("B", "b", "b1", t.now - 2 * H);
    const deps = t.deps({
      sendTemplate: async (w: string) => {
        t.sent.push([w, ""]);
        t.core.delivery.record({ wamid: "new-1", status: "failed", ts: Date.now(), waId: w, errorCode: 131042, errorMessage: "pay" });
        return { sent: true, messageId: "new-1" };
      },
    });
    const r = await templateCatchup(deps);
    expect(r.arret_test).toBe(true);
    expect(t.sent).toHaveLength(1);
  });
});
