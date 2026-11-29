import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expandKnowledge, hintSections, knowledgeIndex, ON_DEMAND_SECTIONS, planPreload, renderSections, splitKnowledge } from "../src/knowledge-sections";

const catalogue = readFileSync(join(__dirname, "..", "..", "..", "data", "catalogue.md"), "utf8");

describe("découpe de la base de connaissances", () => {
  const split = splitKnowledge(catalogue)!;
  it("se découpe et reconstitue EXACTEMENT le script d'origine (aucune connaissance perdue)", () => {
    expect(split).not.toBeNull();
    expect(expandKnowledge(split)).toBe(catalogue);
  });
  it("trouve les 29 sections à la demande, jamais vides", () => {
    expect([...split.sections.keys()].sort((a, b) => a - b)).toEqual([...ON_DEMAND_SECTIONS]);
    for (const s of split.sections.values()) expect(s.text.length).toBeGreaterThan(500);
  });
  it("le noyau garde règles, tarifs, méthode de vente, FAQ, routage, exemples", () => {
    for (const marker of ["BLOC 2  —  RÈGLES ABSOLUES", "BLOC 4  —  TOUS LES TARIFS", "BLOC 5  —  LA MÉTHODE DE VENTE", "BLOC 11  —  FAQ COMPLÈTE", "61. SYNONYMES ET ROUTAGE", "BLOC 13  —  EXEMPLES"]) expect(split.core).toContain(marker);
    expect(split.core).not.toContain("38. FOURNISSEUR APPLE");
    expect(split.core.length).toBeLessThan(catalogue.length * 0.6);
  });
  it("chaque section à la demande est signalée dans le noyau et dans l'index", () => {
    const idx = knowledgeIndex(split);
    for (const n of ON_DEMAND_SECTIONS) {
      expect(split.core).toContain(`[Section ${n} —`);
      expect(idx).toContain(`- ${n}. `);
    }
  });
  it("catalogue modifié ou inattendu → repli (null) sans rien casser", () => {
    expect(splitKnowledge("Un script sans sections.")).toBeNull();
    expect(splitKnowledge(catalogue.replace("38. FOURNISSEUR APPLE", "Fournisseur Apple"))).toBeNull();
  });
  it("indices de préchargement multiples, jamais exclusifs", () => {
    expect(hintSections("je veux des sneakers et un iphone", split).sort()).toEqual([38, 40]);
    expect(hintSections("bonjour", split)).toEqual([]);
  });
  it("mémoire des sujets : sections déjà abordées rechargées, plafonnées", () => {
    const p = planPreload(split, "et pour les crocs ?", [38, 56]);
    expect(p[0]).toBe(41);
    expect(p).toContain(38);
    expect(renderSections(split, p)).toContain("FOURNISSEUR CROCS");
    expect(planPreload(split, "", [31, 32, 33, 34, 35, 36, 38], 3).length).toBeLessThanOrEqual(3);
  });
});
