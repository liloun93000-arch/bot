import { describe, it, expect } from "vitest";
import { runAuditDump } from "../src/audit-dump";
import { testCore } from "./helpers";
describe("audit commercial : lecture seule, anonymisé", () => {
  it("produit entonnoir et condensés sans numéro ni e-mail, et n'écrit rien", async () => {
    const core = testCore();
    core.contacts.upsert("33612345678");
    core.messages.insert("33612345678", "user", "Salut, mon mail test@exemple.com et mon num +33 6 12 34 56 78, vous avez des sneakers ?");
    core.messages.insert("33612345678", "assistant", "Oui, à partir de 150 € chez notre fournisseur. Boutique : https://www.ogfactory.shop/x");
    const before = (core.sqlite.prepare(`SELECT COUNT(*) n FROM messages`).get() as { n: number }).n;
    const lines: string[] = [];
    await runAuditDump(core, { info: (s: string) => lines.push(s) } as never);
    const all = lines.join("\n");
    expect(all).toContain("audit_entonnoir");
    expect(all).toContain("silence_apres_prix=1");
    expect(all).not.toMatch(/test@exemple|33612345678|6 12 34/);
    expect(all).toContain("[email]");
    expect((core.sqlite.prepare(`SELECT COUNT(*) n FROM messages`).get() as { n: number }).n).toBe(before);
    core.close();
  });
});
