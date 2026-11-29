import { describe, expect, it, afterEach } from "vitest";
import { join } from "node:path";
import { createCore } from "@arbi/core";
import { SalesAgent } from "../src/agent";
import { fakeWa, makeAnalysis, silentLogger, testAlertDeps } from "./helpers";

const WA = "33612345678";
const REAL = join(__dirname, "..", "..", "..", "data", "catalogue.md");

function setup() {
  const core = createCore({ dbPath: ":memory:", catalogueSeedPath: REAL, dashboardUrl: "http://localhost:3001" });
  core.contacts.upsert(WA);
  const seen: Array<{ system: string; tools: string[]; lastUser: unknown }> = [];
  let script: Array<(i: number) => unknown> = [];
  let n = 0;
  const client = {
    messages: {
      create: async (req: { system: Array<{ text: string }>; tools: Array<{ name: string }>; messages: Array<{ content: unknown }> }) => {
        seen.push({ system: req.system.map((b) => b.text).join("\n"), tools: req.tools.map((t) => t.name), lastUser: req.messages.at(-1)?.content });
        return script[Math.min(n++, script.length - 1)]!(n);
      },
    },
  };
  const wa = fakeWa();
  const agent = new SalesAgent({ core, client: client as never, model: "m", wa, alertDeps: testAlertDeps(core, wa), log: silentLogger() });
  return { core, agent, seen, setScript: (s: typeof script) => { script = s; n = 0; seen.length = 0; } };
}
const text = (t: string) => () => ({ stop_reason: "end_turn", content: [{ type: "text", text: t }], usage: {} });
const tool = (sections: number[]) => () => ({ stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "consulter_connaissances", input: { sections } }], usage: {} });

afterEach(() => { delete process.env.KNOWLEDGE_MODE; });

describe("Mode sections : connaissances complètes, chargées à la demande", () => {
  it("noyau seul au départ ; l'outil fournit le texte intégral de PLUSIEURS sections ; la mémoire des sujets recharge ensuite", async () => {
    const { core, agent, seen, setScript } = setup();
    core.messages.insert(WA, "user", "Bonjour");
    setScript([tool([38, 40]), text("Voici ce que je peux vous proposer.")]);
    await agent.respond(WA, makeAnalysis({ combinedText: "Bonjour" }));
    expect(seen[0]!.tools).toContain("consulter_connaissances");
    expect(seen[0]!.system).toContain("SECTIONS DU SCRIPT CONSULTABLES À LA DEMANDE");
    expect(seen[0]!.system).not.toContain("38. FOURNISSEUR APPLE & MULTIMARQUES (HONG KONG)\n=====");
    const result = JSON.stringify(seen[1]!.lastUser);
    expect(result).toContain("FOURNISSEUR APPLE");
    expect(result).toContain("FOURNISSEUR SNEAKERS");
    // Tour suivant, sujet nouveau (crocs) : crocs préchargé par indice ET apple/sneakers rappelés par la mémoire.
    core.messages.insert(WA, "assistant", "Voici ce que je peux vous proposer.");
    core.messages.insert(WA, "user", "Et vous avez des crocs ?");
    setScript([text("Oui bien sûr.")]);
    await agent.respond(WA, makeAnalysis({ combinedText: "Et vous avez des crocs ?" }));
    expect(seen[0]!.system).toContain("Sections du script déjà chargées pour cette conversation");
    expect(seen[0]!.system).toContain("FOURNISSEUR CROCS");
    expect(seen[0]!.system).toContain("FOURNISSEUR APPLE");
    expect(seen[0]!.system).toContain("FOURNISSEUR SNEAKERS");
    core.close();
  });

  it("section déjà fournie : l'outil ne renvoie pas deux fois le même texte ; tout = true disponible", async () => {
    const { core, agent, seen, setScript } = setup();
    core.messages.insert(WA, "user", "Je veux un iphone");
    setScript([tool([38]), text("ok")]);
    await agent.respond(WA, makeAnalysis({ combinedText: "Je veux un iphone" }));
    expect(JSON.stringify(seen[1]!.lastUser)).toContain("déjà dans ton contexte");
    core.close();
  });

  it("KNOWLEDGE_MODE=full : retour immédiat à l'ancien fonctionnement (script complet, pas d'outil)", async () => {
    process.env.KNOWLEDGE_MODE = "full";
    const { core, agent, seen, setScript } = setup();
    core.messages.insert(WA, "user", "Bonjour");
    setScript([text("Bonjour !")]);
    await agent.respond(WA, makeAnalysis({ combinedText: "Bonjour" }));
    expect(seen[0]!.tools).not.toContain("consulter_connaissances");
    expect(seen[0]!.system).toContain("38. FOURNISSEUR APPLE");
    core.close();
  });
});
