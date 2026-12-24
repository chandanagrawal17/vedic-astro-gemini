import { z } from "zod";
import { readCleanEnv } from "@/lib/env";
import { GeminiLlmProvider } from "@/lib/llm/geminiProvider";
import { OpenAiLlmProvider } from "@/lib/llm/openaiProvider";
import {
  GenerateStructuredJsonOptions,
  LlmProvider,
  LlmProviderError,
} from "@/lib/llm/provider";

export type LlmProviderMode = "auto" | "gemini_only" | "openai_only";

export function getLlmProviderMode(): LlmProviderMode {
  const raw = readCleanEnv("LLM_PROVIDER_MODE").toLowerCase();
  if (raw === "gemini_only" || raw === "openai_only") return raw;
  return "auto";
}

function shouldFailOverToNextProvider(err: unknown): boolean {
  if (!(err instanceof LlmProviderError)) {
    return false;
  }
  return (
    err.statusCode === 503 ||
    err.statusCode === 429 ||
    err.statusCode === 402 ||
    err.statusCode === 502 ||
    err.statusCode === 504 ||
    err.isTimeout ||
    err.isZodValidation
  );
}

/**
 * Multi-provider LLM failover wrapper (Gemini Primary -> OpenAI Automatic Fallback).
 * Dynamically updates `modelName` to reflect whichever provider/model succeeded.
 */
export class ResilientLlmProvider implements LlmProvider {
  public readonly providerName = "resilient";
  public modelName: string;

  constructor(private readonly providers: LlmProvider[]) {
    if (providers.length === 0) {
      throw new LlmProviderError(
        "No LLM providers configured. Set GEMINI_API_KEY or OPENAI_API_KEY.",
        500
      );
    }
    this.modelName = providers[0].modelName;
  }

  async generateStructuredJson<T>(
    systemPrompt: string,
    userPayload: unknown,
    schema: z.ZodType<T>,
    options?: GenerateStructuredJsonOptions
  ): Promise<T> {
    let lastErr: unknown;

    for (let i = 0; i < this.providers.length; i++) {
      const provider = this.providers[i];
      try {
        const result = await provider.generateStructuredJson(
          systemPrompt,
          userPayload,
          schema,
          options
        );
        this.modelName =
          provider.providerName === "openai"
            ? `openai:${provider.modelName}`
            : provider.modelName;
        return result;
      } catch (err) {
        lastErr = err;
        const hasNext = i < this.providers.length - 1;
        if (!hasNext || !shouldFailOverToNextProvider(err)) {
          throw err;
        }
        const nextProvider = this.providers[i + 1];
        console.warn(
          `[ResilientLlmProvider] ${provider.providerName} (${provider.modelName}) failed (${
            err instanceof Error ? err.message : String(err)
          }); falling over to ${nextProvider.providerName} (${nextProvider.modelName}).`
        );
      }
    }

    throw lastErr instanceof Error
      ? lastErr
      : new LlmProviderError("All configured LLM providers failed.", 502);
  }
}

export function createResilientLlmProvider(options?: {
  mode?: LlmProviderMode;
}): LlmProvider {
  const mode = options?.mode ?? getLlmProviderMode();
  const hasGemini = Boolean(readCleanEnv("GEMINI_API_KEY"));
  const hasOpenAi = Boolean(readCleanEnv("OPENAI_API_KEY"));

  if (mode === "openai_only") {
    return new ResilientLlmProvider([new OpenAiLlmProvider()]);
  }

  if (mode === "gemini_only") {
    return new GeminiLlmProvider();
  }

  // "auto" mode: Gemini primary (includes fast gemini-3.1-flash-lite fallback) -> OpenAI fallback
  const chain: LlmProvider[] = [];
  if (hasGemini) {
    if (hasOpenAi) {
      const primaryFallback =
        readCleanEnv("GEMINI_FALLBACK_MODEL") || "gemini-3.6-flash";
      chain.push(
        new GeminiLlmProvider({
          fallbackModels: [primaryFallback, "gemini-3.1-flash-lite"],
          timeoutMs: 22000,
        })
      );
    } else {
      chain.push(new GeminiLlmProvider());
    }
  }

  if (hasOpenAi) {
    chain.push(new OpenAiLlmProvider({ timeoutMs: 25000 }));
  }

  if (chain.length === 0) {
    // Throws the standard missing GEMINI_API_KEY error cleanly
    return new GeminiLlmProvider();
  }

  if (chain.length === 1 && chain[0].providerName === "gemini") {
    return chain[0];
  }

  return new ResilientLlmProvider(chain);
}
