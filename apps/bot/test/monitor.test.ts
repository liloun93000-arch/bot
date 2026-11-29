import { describe, expect, it } from "vitest";
import { classifyLlmError, classifyMetaError, createMonitor, formatAlert, sanitize } from "@arbi/core";
import { testCore } from "./helpers";

const log = { info: () => {}, warn: () => {} };
function setup() {
  const core = testCore();
  const sent: string[] = [];
  let t = 1_000_000_000_000;
  const monitor = createMonitor(core, { send: async (x) => (sent.push(x), true) }, log, () => t);
  return { core, sent, monitor, tick: (ms: number) => (t += ms) };
}

describe("Classement des erreurs réelles", () => {
  it("Kimi : crédits, clé, limite, indisponibilité, délai", () => {
    expect(classifyLlmError({ status: 402, message: "x" }).kind).toBe("kimi_credits");
    expect(classifyLlmError({ status: 429, message: "exceeded_current_quota_error insufficient balance" }).kind).toBe("kimi_credits");
    expect(classifyLlmError({ status: 429, message: "rate limit" }).kind).toBe("kimi_rate");
    expect(classifyLlmError({ status: 401, message: "invalid api key" }).kind).toBe("kimi_auth");
    expect(classifyLlmError({ status: 503, message: "overloaded" }).kind).toBe("kimi_down");
    expect(classifyLlmError({ name: "APIConnectionTimeoutError", message: "Request timed out." }).kind).toBe("kimi_timeout");
    expect(classifyLlmError(new Error("bizarre")).kind).toBe("traitement");
  });
  it("Meta : paiement, fenêtre 24 h, qualité, autre", () => {
    expect(classifyMetaError(131042).kind).toBe("meta_paiement");
    expect(classifyMetaError(131047).severity).toBe("info");
    expect(classifyMetaError("131049").kind).toBe("meta_qualite");
    expect(classifyMetaError(999, "Quelque chose").kind).toBe("meta_autre");
  });
  it("aucun jeton, clé ni numéro dans les alertes", () => {
    const s = sanitize("Bearer FAKEtoken12345678 jeton EAAfaketoken1234567890abcdef et +33 6 12 34 56 78 et sk-fakekey123456");
    expect(s).not.toMatch(/FAKEtoken|EAAfake|33 6 12|sk-fake/);
  });
});

describe("Incidents : première alerte immédiate, regroupement, rappel, rétablissement", () => {
  it("une seule alerte pour 50 erreurs identiques, mise à jour aux paliers, historique conservé", async () => {
    const { sent, monitor, tick, core } = setup();
    const c = classifyLlmError({ status: 402 });
    await monitor.fail(c);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("INCIDENT KIMI");
    expect(sent[0]).toContain("crédits Kimi");
    expect(sent[0]).toContain("recharger le compte Kimi");
    for (let i = 0; i < 4; i++) await monitor.fail(c);
    expect(sent).toHaveLength(1);
    tick(11 * 60_000);
    await monitor.fail(c);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain("mise à jour");
    for (let i = 0; i < 40; i++) await monitor.fail(c);
    expect(sent.length).toBeLessThanOrEqual(3);
    const rows = monitor.list();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.count).toBe(46);
    expect(core.sqlite.prepare(`SELECT COUNT(*) AS n FROM incidents`).get()).toEqual({ n: 1 });
  });

  it("des problèmes différents donnent des alertes distinctes", async () => {
    const { sent, monitor } = setup();
    await monitor.fail(classifyLlmError({ status: 402 }));
    await monitor.fail(classifyMetaError(131042));
    expect(sent).toHaveLength(2);
    expect(monitor.list()).toHaveLength(2);
  });

  it("les erreurs « info » (fenêtre 24 h) ne harcèlent pas : historique seul jusqu'à 10", async () => {
    const { sent, monitor } = setup();
    for (let i = 0; i < 9; i++) await monitor.fail(classifyMetaError(131047));
    expect(sent).toHaveLength(0);
    await monitor.fail(classifyMetaError(131047));
    expect(sent).toHaveLength(1);
  });

  it("rétablissement : message vert avec le nombre réel de messages en attente, incident clos", async () => {
    const { sent, monitor, tick } = setup();
    await monitor.fail(classifyLlmError({ status: 402 }));
    tick(90 * 60_000);
    await monitor.resolve("kimi_", () => 7, "Kimi répond de nouveau");
    expect(sent.at(-1)).toContain("SERVICE RÉTABLI");
    expect(sent.at(-1)).toContain("Messages en attente : 7");
    expect(monitor.list()[0]!.status).toBe("resolu");
    await monitor.resolve("kimi_", () => 7, "x");
    expect(sent.filter((m) => m.includes("RÉTABLI"))).toHaveLength(1);
  });

  it("rappel d'un incident critique non résolu, sans harcèlement", async () => {
    const { sent, monitor, tick } = setup();
    await monitor.fail(classifyLlmError({ status: 402 }));
    tick(60 * 60_000); await monitor.housekeeping();
    expect(sent).toHaveLength(1);
    tick(2.5 * 3600_000); await monitor.housekeeping();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain("toujours en cours");
  });

  it("sans bot Telegram configuré : incident enregistré, rien d'envoyé, aucune erreur", async () => {
    const core = testCore();
    const monitor = createMonitor(core, null, log);
    await monitor.fail(classifyLlmError({ status: 402 }));
    expect(monitor.list()).toHaveLength(1);
  });

  it("l'alerte se compose sans jamais appeler l'IA (texte entièrement déterministe)", () => {
    const text = formatAlert(classifyLlmError({ status: 402 }), 12);
    expect(text).toMatch(/^🔴 JACOB — INCIDENT KIMI/);
    expect(text).toContain("Messages concernés : 12");
  });
});

describe("Messages sans réponse : les silences voulus ne sont pas des pannes", () => {
  it("compte les clients en attente, ignore désinscrits et mode humain", () => {
    const { core, monitor } = setup();
    const now = 1_000_000_000_000;
    for (const w of ["A", "B", "C"]) core.contacts.upsert(w);
    core.messages.insert("A", "user", "q", "a1", now - 3_600_000);
    core.messages.insert("B", "user", "q", "b1", now - 3_600_000);
    core.contacts.setOptOut("B", true);
    core.messages.insert("C", "user", "q", "c1", now - 3_600_000);
    core.contacts.setModeHumain("C", true);
    expect(monitor.unanswered()).toBe(1);
  });
});
