import { describe, it, expect, vi } from "vitest";
import { createOpenAiCreate, fromOpenAiResponse, installFailover, isKimiOutOfCredit, toOpenAiMessages } from "../src/openai-shim";

describe("compatibilité OpenAI", () => {
  it("traduit système, texte, image, appel d'outil et résultat d'outil", () => {
    const m = toOpenAiMessages(
      [{ type: "text", text: "A" }, { type: "text", text: "B" }],
      [
        { role: "user", content: [{ type: "text", text: "salut" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "QQ==" } }] },
        { role: "assistant", content: [{ type: "text", text: "je regarde" }, { type: "tool_use", id: "t1", name: "consulter_connaissances", input: { sections: [35] } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }, { type: "text", text: "suite" }] },
      ],
    );
    expect(m[0]).toEqual({ role: "system", content: "A\n\nB" });
    expect((m[1] as { content: unknown[] }).content).toHaveLength(2);
    expect(m[2]).toMatchObject({ role: "assistant", tool_calls: [{ id: "t1", type: "function", function: { name: "consulter_connaissances", arguments: '{"sections":[35]}' } }] });
    expect(m[3]).toEqual({ role: "tool", tool_call_id: "t1", content: "ok" });
    expect(m[4]).toEqual({ role: "user", content: "suite" });
  });
  it("renvoie une réponse au format Anthropic (outils, usage avec cache, arrêt)", () => {
    const r = fromOpenAiResponse({ choices: [{ finish_reason: "tool_calls", message: { content: null, tool_calls: [{ id: "c1", function: { name: "x", arguments: '{"a":1}' } }] } }], usage: { prompt_tokens: 1000, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 600 } } });
    expect(r.stop_reason).toBe("tool_use");
    expect(r.content[0]).toMatchObject({ type: "tool_use", name: "x", input: { a: 1 } });
    expect(r.usage).toMatchObject({ input_tokens: 400, cache_read_input_tokens: 600, output_tokens: 20 });
  });
  it("appelle chat/completions avec le modèle d'OpenAI, pas celui de Kimi", async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "Salut" } }], usage: {} })));
    const create = createOpenAiCreate({ apiKey: "k", model: "gpt-x", fetchFn: f as never });
    const r = (await create({ model: "kimi-k2.6", max_tokens: 100, system: "S", messages: [{ role: "user", content: "yo" }], tools: [{ name: "t", input_schema: { type: "object" } }], tool_choice: { type: "any" } })) as { content: Array<{ text: string }> };
    expect(r.content[0]!.text).toBe("Salut");
    const body = JSON.parse((f.mock.calls[0] as unknown as [string, { body: string }])[1].body);
    expect(body.model).toBe("gpt-x");
    expect(body.max_completion_tokens).toBe(100);
    expect(body.tool_choice).toBe("required");
  });
  it("ne reconnaît comme « plus de crédit » que les vraies erreurs de solde", () => {
    expect(isKimiOutOfCredit({ status: 402, message: "x" })).toBe(true);
    expect(isKimiOutOfCredit({ status: 429, message: "Your account balance is insufficient" })).toBe(true);
    expect(isKimiOutOfCredit({ status: 429, message: "rate limit reached, retry later" })).toBe(false);
    expect(isKimiOutOfCredit({ status: 500, message: "Internal error" })).toBe(false);
    expect(isKimiOutOfCredit(new Error("Request was aborted."))).toBe(false);
  });
  it("auto : Kimi tant qu'il répond ; crédit épuisé → OpenAI et on y reste ; kimi forcé → jamais OpenAI", async () => {
    const mk = (kimi: () => Promise<unknown>) => ({ messages: { create: vi.fn(kimi) } }) as never;
    let state: string | null = null;
    const openai = vi.fn(async () => ({ content: [{ type: "text", text: "openai" }] }));
    const deps = { openai, getState: () => state, setState: (v: string) => { state = v; }, log: { info() {}, warn() {} } };
    const ok = mk(async () => ({ content: [{ type: "text", text: "kimi" }] }));
    const c1 = installFailover(ok, { ...deps, mode: "" });
    expect(((await c1.messages.create({} as never)) as unknown as { content: Array<{ text: string }> }).content[0]!.text).toBe("kimi");
    expect(openai).not.toHaveBeenCalled();
    const dead = mk(async () => { throw Object.assign(new Error("insufficient balance"), { status: 402 }); });
    const c2 = installFailover(dead, { ...deps, mode: "" });
    expect(((await c2.messages.create({} as never)) as unknown as { content: Array<{ text: string }> }).content[0]!.text).toBe("openai");
    expect(state).toBe("openai");
    const c3 = installFailover(mk(async () => ({ content: [{ type: "text", text: "kimi" }] })), { ...deps, mode: "" });
    expect(((await c3.messages.create({} as never)) as unknown as { content: Array<{ text: string }> }).content[0]!.text).toBe("openai");
    state = null;
    const c4 = installFailover(mk(async () => { throw Object.assign(new Error("insufficient balance"), { status: 402 }); }), { ...deps, mode: "kimi" });
    await expect(c4.messages.create({} as never)).rejects.toThrow("insufficient");
  });
  it("si OpenAI échoue aussi, l'erreur d'origine remonte et on ne bascule pas", async () => {
    let state: string | null = null;
    const client = { messages: { create: async () => { throw Object.assign(new Error("insufficient balance"), { status: 402 }); } } } as never;
    const c = installFailover(client, { openai: async () => { throw new Error("401"); }, mode: "", getState: () => state, setState: (v) => { state = v; }, log: { info() {}, warn() {} } });
    await expect(c.messages.create({} as never)).rejects.toThrow("insufficient");
    expect(state).toBeNull();
  });
});
