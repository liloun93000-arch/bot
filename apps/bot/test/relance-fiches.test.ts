import { describe, expect, it } from "vitest";
import { parseDecision } from "../src/relance-fiches";

describe("relance des fiches : lecture de la décision IA", () => {
  it("relance valide avec lien de la boutique", () => {
    const d = parseDecision("RELANCE: Salut Mb, tes 20 iPhone 18 Pro t'attendent : tu prends l'accès par carte ici https://chinacces.com/products/fournisseur-apple ?");
    expect(d.kind).toBe("relance");
  });
  it("GAGNE et PERDU", () => {
    expect(parseDecision("GAGNE").kind).toBe("gagne");
    expect(parseDecision("PERDU").kind).toBe("perdu");
  });
  it("refuse prix, numéro de Jacob, lien étranger, absence de question", () => {
    expect(parseDecision("RELANCE: L'accès est à 250 €, tu le prends ?").kind).toBe("aucune");
    expect(parseDecision("RELANCE: Écris à Jacob sur wa.me/33778783701, ok ?").kind).toBe("aucune");
    expect(parseDecision("RELANCE: Regarde https://exemple.com, ça te va ?").kind).toBe("aucune");
    expect(parseDecision("RELANCE: Salut, l'accès Apple est toujours dispo pour toi.").kind).toBe("aucune");
  });
});
