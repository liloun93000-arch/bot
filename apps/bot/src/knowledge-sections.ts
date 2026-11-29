/**
 * Découpe de la base de connaissances en un NOYAU permanent + des sections consultables à la demande.
 *
 * Rien n'est supprimé ni résumé : chaque section « à la demande » est conservée mot pour mot et se récupère avec
 * l'outil `consulter_connaissances` (plusieurs à la fois, ou toutes). `expandKnowledge(split)` reconstitue exactement
 * le catalogue d'origine (vérifié par test). Si le catalogue ne se découpe pas comme prévu (script modifié au
 * back-office, section absente…), `splitKnowledge` renvoie null et le bot garde l'ancien fonctionnement (script complet).
 */

/** Sections lourdes et thématiques (fournisseurs, formations, offres personnelles, logistique, affiliés). */
export const ON_DEMAND_SECTIONS: readonly number[] = [
  31, 32, 33, 34, 35, 36, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 64,
];

export interface KnowledgeSection {
  n: number;
  title: string;
  text: string;
}

export interface KnowledgeSplit {
  /** Script sans les sections à la demande ; une ligne repère les remplace. */
  core: string;
  sections: Map<number, KnowledgeSection>;
}

const pointerLine = (n: number, title: string): string => `[Section ${n} — ${title} : texte intégral disponible avec l'outil consulter_connaissances]`;
const POINTER_RE = /^\[Section (\d+) — .* : texte intégral disponible avec l'outil consulter_connaissances\]$/;

function headerAt(lines: string[], i: number): { n: number; title: string } | null {
  if (!lines[i]?.startsWith("====") || !lines[i + 2]?.startsWith("====")) return null;
  const m = /^(\d+)\.\s+(.*)$/.exec(lines[i + 1] ?? "");
  return m ? { n: Number(m[1]), title: (m[2] ?? "").trim() } : null;
}

export function splitKnowledge(catalogue: string): KnowledgeSplit | null {
  const lines = catalogue.split("\n");
  const starts: Array<{ i: number; n: number; title: string }> = [];
  for (let i = 0; i < lines.length; i++) {
    const h = headerAt(lines, i);
    if (h) starts.push({ i, ...h });
  }
  // Fin d'une section : début de la section suivante, ou début de la bannière du BLOC suivant (ligne « ##### » qui précède « #   BLOC n »).
  const bannerStart = (from: number): number => {
    for (let i = from; i < lines.length; i++) {
      if (/^#   BLOC \d+/.test(lines[i] ?? "")) {
        let j = i;
        while (j > from && (lines[j - 1] ?? "").startsWith("#")) j--;
        return j;
      }
    }
    return lines.length;
  };
  const sections = new Map<number, KnowledgeSection>();
  const cut: Array<{ from: number; to: number; n: number; title: string }> = [];
  for (let k = 0; k < starts.length; k++) {
    const s = starts[k]!;
    if (!ON_DEMAND_SECTIONS.includes(s.n)) continue;
    if (sections.has(s.n)) return null;
    const nextHeader = starts[k + 1]?.i ?? lines.length;
    const to = Math.min(nextHeader, bannerStart(s.i + 3));
    sections.set(s.n, { n: s.n, title: s.title, text: lines.slice(s.i, to).join("\n") });
    cut.push({ from: s.i, to, n: s.n, title: s.title });
  }
  for (const n of ON_DEMAND_SECTIONS) if (!sections.get(n)?.text.trim()) return null;

  const out: string[] = [];
  let pos = 0;
  for (const c of cut) {
    out.push(...lines.slice(pos, c.from), pointerLine(c.n, c.title));
    pos = c.to;
  }
  out.push(...lines.slice(pos));
  return { core: out.join("\n"), sections };
}

/** Reconstitue le catalogue d'origine (preuve qu'aucune connaissance n'est perdue). */
export function expandKnowledge(split: KnowledgeSplit): string {
  return split.core
    .split("\n")
    .map((l) => {
      const m = POINTER_RE.exec(l);
      return m ? split.sections.get(Number(m[1]))!.text : l;
    })
    .join("\n");
}

/** Index des sections à la demande, ajouté à la fin du script permanent, avec les règles de consultation. */
export function knowledgeIndex(split: KnowledgeSplit): string {
  const list = [...split.sections.values()]
    .sort((a, b) => a.n - b.n)
    .map((s) => `- ${s.n}. ${s.title} (≈ ${Math.max(1, Math.round(s.text.length / 3500))} k tokens)`)
    .join("\n");
  return `

==============================================================
SECTIONS DU SCRIPT CONSULTABLES À LA DEMANDE
==============================================================

Le script ci-dessus est complet pour tout ce qui est règles, ton, parcours d'achat, tarifs, méthode de vente, FAQ, routage et exemples. Le détail des fournisseurs, formations, agents, offres personnelles de Jacob, logistique et affiliés est dans les sections ci-dessous : leur texte intégral (prix, conditions, procédures, avertissements) te sera fourni par l'outil consulter_connaissances, et il fait foi exactement comme s'il était ici.

${list}

RÈGLES DE CONSULTATION (impératives) :
- Dès que la conversation touche à un sujet de cette liste, consulte la ou les sections concernées AVANT de répondre. Ne réponds JAMAIS de mémoire ni par approximation sur un fournisseur, une formation, une offre personnelle, une expédition ou les affiliés.
- Tu peux demander plusieurs sections en un seul appel (client qui hésite entre plusieurs prestations, question qui croise plusieurs sujets).
- Si le client change de sujet, consulte les sections du nouveau sujet. Les sections déjà chargées pour cette conversation sont rappelées dans ton contexte : ne les redemande pas.
- Si tu n'es pas certain de la section utile, ou si la section obtenue ne suffit pas, consulte-en d'autres, ou demande tout (tout = true). Mieux vaut consulter trop que répondre de façon incomplète.
- Les sections de l'index de routage (section 61) indiquent quel sujet mène à quelle section.
`;
}

/** Indices (jamais une règle) : sections probablement utiles, préchargées pour gagner un aller-retour. Kimi reste libre d'en demander d'autres. */
const HINTS: Array<[RegExp, number[]]> = [
  [/\b(apple|iphone|ipad|macbook|airpods?|apple watch|samsung|galaxy|multimarque|smartphone|t[ée]l[ée]phone)\b/i, [38]],
  [/\b(surron|sur-ron|talaria|trottinette|v[ée]lo [ée]lectrique|moto [ée]lectrique|dirt ?bike|segway)\b/i, [39]],
  [/\b(sneakers?|baskets?|chaussures?|jordan|dunk|yeezy|air max|new balance)\b/i, [40]],
  [/\bcrocs?\b/i, [41]],
  [/\b(akrapovi[cč]|[ée]chappement|pot d'[ée]chappement)\b/i, [42]],
  [/\b(bijoux?|or 18|chaine|cha[iî]ne|bracelet|bague|collier)\b/i, [43, 52]],
  [/\b(running|surv[eê]tement|nike tech|tech fleece)\b/i, [44]],
  [/\b(arai|casque)\b/i, [45]],
  [/\b(volants?|sim ?racing|simracing)\b/i, [46]],
  [/\b(drones?|dji|mavic)\b/i, [47]],
  [/\bnfc\b/i, [48]],
  [/\bcasquettes?\b/i, [49]],
  [/\b(swatch|montres?)\b/i, [50]],
  [/\b(v[ée]hicules?|voitures?|bmw|audi|mercedes|porsche)\b/i, [51, 53]],
  [/\b(snap|snapchat)\b/i, [54]],
  [/\b(llc|ltd|soci[ée]t[ée]|hong ?kong|entreprise|company)\b/i, [55]],
  [/\b(ghost|site|application|appli|e-?commerce|boutique en ligne|digital|bot whatsapp|automatisation)\b/i, [56]],
  [/\b(formation|china access|packs?)\b/i, [31]],
  [/\btrafic\b/i, [32]],
  [/\bvinted\b/i, [33]],
  [/\bshopper\b/i, [34]],
  [/\b(agents?|maye|zyra|cheng)\b/i, [35, 36]],
  [/\b(transporteur|exp[ée]di|livraison|douane|transitaire|andy)\b/i, [57, 58, 59]],
  [/\b(affili[ée]s?|commission|parrainage)\b/i, [64]],
];

export function hintSections(text: string, split: KnowledgeSplit): number[] {
  const found: number[] = [];
  for (const [re, nums] of HINTS) if (re.test(text)) for (const n of nums) if (split.sections.has(n) && !found.includes(n)) found.push(n);
  return found;
}

/** Sections déjà consultées pour un client : mémoire des sujets abordés, conservée d'un tour à l'autre. */
export interface ConsultStore {
  recent(waId: string, sinceMs: number, limit: number): number[];
  remember(waId: string, sections: number[]): void;
}

export function sqliteConsultStore(sqlite: { prepare(sql: string): { run(...a: unknown[]): unknown; all(...a: unknown[]): unknown[] } }, now: () => number = Date.now): ConsultStore {
  sqlite.prepare(`CREATE TABLE IF NOT EXISTS knowledge_consulted (wa_id TEXT NOT NULL, section INTEGER NOT NULL, ts INTEGER NOT NULL, PRIMARY KEY (wa_id, section))`).run();
  return {
    recent: (waId, sinceMs, limit) =>
      (sqlite.prepare(`SELECT section FROM knowledge_consulted WHERE wa_id = ? AND ts >= ? ORDER BY ts DESC LIMIT ?`).all(waId, now() - sinceMs, limit) as Array<{ section: number }>).map((r) => r.section),
    remember: (waId, sections) => {
      for (const s of sections) sqlite.prepare(`INSERT OR REPLACE INTO knowledge_consulted (wa_id, section, ts) VALUES (?, ?, ?)`).run(waId, s, now());
    },
  };
}

/** Sections à précharger pour ce tour : indices du message + sujets déjà abordés (plafonné pour rester économe). */
export function planPreload(split: KnowledgeSplit, text: string, previous: number[], maxSections = 5, maxChars = 60_000): number[] {
  const wanted: number[] = [];
  for (const n of [...hintSections(text, split), ...previous]) if (!wanted.includes(n) && split.sections.has(n)) wanted.push(n);
  const kept: number[] = [];
  let chars = 0;
  for (const n of wanted) {
    const len = split.sections.get(n)!.text.length;
    if (kept.length >= maxSections || (kept.length > 0 && chars + len > maxChars)) continue;
    kept.push(n);
    chars += len;
  }
  return kept;
}

export function renderSections(split: KnowledgeSplit, nums: number[]): string {
  return nums
    .map((n) => split.sections.get(n))
    .filter((s): s is KnowledgeSection => !!s)
    .map((s) => s.text)
    .join("\n\n");
}
