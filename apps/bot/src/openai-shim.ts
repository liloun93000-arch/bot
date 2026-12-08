import type Anthropic from "@anthropic-ai/sdk";

/**
 * Compatibilité OpenAI : reçoit les appels au format Anthropic (celui que tout le bot utilise avec Kimi) et les envoie à
 * l'API Chat Completions d'OpenAI, puis renvoie une réponse au format Anthropic (texte, outils, usage, arrêt).
 * Le reste du bot ne sait pas quel fournisseur répond.
 */

type Block = { type: string; [k: string]: unknown };
type AMsg = { role: "user" | "assistant"; content: string | Block[] };
type OMsg = Record<string, unknown>;

export function toOpenAiMessages(system: unknown, messages: AMsg[]): OMsg[] {
  const out: OMsg[] = [];
  const sys = typeof system === "string" ? system : Array.isArray(system) ? (system as Block[]).map((b) => String(b.text ?? "")).filter(Boolean).join("\n\n") : "";
  if (sys) out.push({ role: "system", content: sys });
  for (const m of messages) {
    const blocks: Block[] = typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content;
    if (m.role === "assistant") {
      const text = blocks.filter((b) => b.type === "text").map((b) => String(b.text ?? "")).join("\n");
      const calls = blocks.filter((b) => b.type === "tool_use").map((b) => ({ id: String(b.id), type: "function", function: { name: String(b.name), arguments: JSON.stringify(b.input ?? {}) } }));
      if (!text && !calls.length) continue;
      out.push({ role: "assistant", content: text || null, ...(calls.length ? { tool_calls: calls } : {}) });
      continue;
    }
    for (const b of blocks.filter((x) => x.type === "tool_result")) {
      const c = b.content;
      const content = typeof c === "string" ? c : Array.isArray(c) ? (c as Block[]).map((x) => String(x.text ?? "")).join("\n") : "";
      out.push({ role: "tool", tool_call_id: String(b.tool_use_id), content: content || "(vide)" });
    }
    const parts: unknown[] = [];
    for (const b of blocks) {
      if (b.type === "text" && String(b.text ?? "").length) parts.push({ type: "text", text: String(b.text) });
      else if (b.type === "image") {
        const s = b.source as { type?: string; media_type?: string; data?: string; url?: string } | undefined;
        if (s?.type === "base64") parts.push({ type: "image_url", image_url: { url: `data:${s.media_type};base64,${s.data}` } });
        else if (s?.url) parts.push({ type: "image_url", image_url: { url: s.url } });
      }
    }
    if (parts.length) out.push({ role: "user", content: parts.length === 1 && (parts[0] as { type: string }).type === "text" ? (parts[0] as { text: string }).text : parts });
  }
  return out;
}

export function toOpenAiTools(tools: Array<{ name: string; description?: string; input_schema?: unknown }> | undefined) {
  return tools?.length ? tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description ?? "", parameters: t.input_schema ?? { type: "object", properties: {} } } })) : undefined;
}

export function fromOpenAiResponse(r: {
  id?: string; model?: string;
  choices?: Array<{ finish_reason?: string; message?: { content?: string | null; tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }> } }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
}) {
  const ch = r.choices?.[0];
  const content: Block[] = [];
  if (ch?.message?.content) content.push({ type: "text", text: ch.message.content });
  for (const t of ch?.message?.tool_calls ?? []) {
    let input: unknown = {};
    try { input = JSON.parse(t.function.arguments || "{}"); } catch { input = {}; }
    content.push({ type: "tool_use", id: t.id, name: t.function.name, input });
  }
  const cached = r.usage?.prompt_tokens_details?.cached_tokens ?? 0;
  const fr = ch?.finish_reason;
  return {
    id: r.id ?? "openai",
    type: "message",
    role: "assistant",
    model: r.model ?? "openai",
    content,
    stop_reason: fr === "tool_calls" ? "tool_use" : fr === "length" ? "max_tokens" : "end_turn",
    stop_sequence: null,
    usage: { input_tokens: Math.max(0, (r.usage?.prompt_tokens ?? 0) - cached), output_tokens: r.usage?.completion_tokens ?? 0, cache_read_input_tokens: cached, cache_creation_input_tokens: 0 },
  };
}

export interface OpenAiOptions { apiKey: string; model: string; baseUrl?: string; reasoningEffort?: string; fetchFn?: typeof fetch }

export function createOpenAiCreate(o: OpenAiOptions) {
  const f = o.fetchFn ?? fetch;
  const base = (o.baseUrl || "https://api.openai.com/v1").replace(/\/$/, "");
  return async (params: Record<string, unknown>, options?: { signal?: AbortSignal }): Promise<unknown> => {
    const tools = toOpenAiTools(params.tools as never);
    const tc = params.tool_choice as { type?: string; name?: string } | undefined;
    const body: Record<string, unknown> = {
      model: o.model,
      messages: toOpenAiMessages(params.system, params.messages as AMsg[]),
      max_completion_tokens: Number(params.max_tokens ?? 1500),
      ...(tools ? { tools } : {}),
      ...(tools && tc ? { tool_choice: tc.type === "any" ? "required" : tc.type === "tool" ? { type: "function", function: { name: tc.name } } : "auto" } : {}),
      ...(o.reasoningEffort ? { reasoning_effort: o.reasoningEffort } : {}),
    };
    const res = await f(`${base}/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${o.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    const text = await res.text();
    if (!res.ok) {
      const e = new Error(`OpenAI ${res.status}: ${text.slice(0, 300)}`) as Error & { status?: number };
      e.status = res.status;
      throw e;
    }
    return fromOpenAiResponse(JSON.parse(text));
  };
}

/** Une erreur Kimi qui signifie « plus de crédit » (et non une panne passagère). */
export function isKimiOutOfCredit(err: unknown): boolean {
  const e = err as { status?: number; message?: string };
  const msg = String(e?.message ?? "");
  if (e?.status === 402) return true;
  return /(insufficient|balance|quota|arrears|recharge|exceeded.*(limit|quota)|余额|欠费)/i.test(msg) && [400, 401, 403, 429, undefined].includes(e?.status);
}

export type Provider = "kimi" | "openai";

/**
 * Pose le basculement sur le client Anthropic/Kimi existant :
 *  - LLM_PROVIDER=openai  : tout passe par OpenAI ;
 *  - LLM_PROVIDER=kimi    : Kimi uniquement (retour arrière immédiat) ;
 *  - sinon (auto)         : Kimi jusqu'à épuisement du crédit, puis OpenAI définitivement (état conservé en base).
 */
export function installFailover(
  client: Anthropic,
  deps: {
    openai: ReturnType<typeof createOpenAiCreate>;
    mode: string;
    getState: () => string | null;
    setState: (v: string) => void;
    log: { info(m: string): void; warn(m: string): void };
    notify?: (text: string) => void;
  },
): Anthropic {
  const kimi = client.messages.create.bind(client.messages) as (p: unknown, o?: unknown) => Promise<unknown>;
  const mode = deps.mode.toLowerCase();
  (client.messages as unknown as { create: unknown }).create = async (params: unknown, options?: unknown) => {
    const onOpenAi = mode === "openai" || (mode !== "kimi" && deps.getState() === "openai");
    if (onOpenAi) return deps.openai(params as Record<string, unknown>, options as never);
    try {
      return await kimi(params, options);
    } catch (err) {
      if (mode === "kimi" || !isKimiOutOfCredit(err)) throw err;
      deps.log.warn(`llm_bascule_openai raison=${String((err as Error)?.message).slice(0, 160)}`);
      try {
        const r = await deps.openai(params as Record<string, unknown>, options as never);
        deps.setState("openai");
        deps.notify?.("🔁 JACOB — BASCULE SUR OPENAI\n\nLe crédit Kimi est épuisé : le bot répond désormais avec OpenAI, sans interruption. Pour revenir à Kimi après une recharge : variable LLM_PROVIDER=kimi.");
        return r;
      } catch (e2) {
        deps.log.warn(`llm_bascule_openai_echec ${String((e2 as Error)?.message).slice(0, 200)}`);
        throw err;
      }
    }
  };
  return client;
}
