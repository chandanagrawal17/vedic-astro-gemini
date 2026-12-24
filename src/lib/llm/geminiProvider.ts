import { GoogleGenAI } from "@google/genai";
import { z } from "zod";
import { readCleanEnv } from "@/lib/env";
import {
  GenerateStructuredJsonOptions,
  LlmProvider,
  LlmProviderError,
} from "@/lib/llm/provider";
import { zodToJsonSchema } from "@/lib/llm/zodToJsonSchema";

export { LlmProviderError };

function isRateLimitError(err: unknown, message: string): boolean {
  const errObj = err as { status?: number; statusCode?: number; code?: number } | null;
  if (errObj?.status === 429 || errObj?.statusCode === 429 || errObj?.code === 429) {
    return true;
  }
  return (
    message.includes("429") ||
    message.includes("RESOURCE_EXHAUSTED") ||
    message.toLowerCase().includes("rate limit") ||
    message.toLowerCase().includes("quota")
  );
}

const DEFAULT_GEMINI_FALLBACK_MODELS = [
  "gemini-3.6-flash",
  "gemini-3.1-flash-lite",
  "gemini-3.7-flash",
  "gemini-3.5-flash",
];

function parseFallbackModels(
  primaryModel: string,
  options?: { fallbackModel?: string | null; fallbackModels?: string[] }
): string[] {
  let rawList: string[];
  if (options?.fallbackModels !== undefined) {
    rawList = options.fallbackModels;
  } else if (options?.fallbackModel !== undefined) {
    rawList = options.fallbackModel ? [options.fallbackModel] : [];
  } else {
    const envMulti = readCleanEnv("GEMINI_FALLBACK_MODELS");
    const envSingle = readCleanEnv("GEMINI_FALLBACK_MODEL");
    if (envMulti) {
      rawList = envMulti.split(",").map((s) => s.trim()).filter(Boolean);
    } else if (envSingle) {
      rawList = [envSingle, ...DEFAULT_GEMINI_FALLBACK_MODELS];
    } else {
      rawList = DEFAULT_GEMINI_FALLBACK_MODELS;
    }
  }

  const seen = new Set<string>([primaryModel]);
  const deduped: string[] = [];
  for (const model of rawList) {
    if (model && !seen.has(model)) {
      seen.add(model);
      deduped.push(model);
    }
  }
  return deduped;
}

export class GeminiLlmProvider implements LlmProvider {
  public readonly providerName = "gemini";
  public modelName: string;
  private readonly primaryModel: string;
  private readonly fallbackModels: string[];
  private readonly apiKey: string;
  private readonly rateLimitBackoffMs: number;
  private readonly defaultTimeoutMs: number;

  constructor(options?: {
    apiKey?: string;
    modelName?: string;
    fallbackModel?: string | null;
    fallbackModels?: string[];
    rateLimitBackoffMs?: number;
    timeoutMs?: number;
  }) {
    if (typeof window !== "undefined") {
      throw new Error("GeminiLlmProvider must only run on the server.");
    }
    const key = options?.apiKey || readCleanEnv("GEMINI_API_KEY");
    if (!key) {
      throw new LlmProviderError(
        "Missing GEMINI_API_KEY environment variable.",
        500
      );
    }
    this.apiKey = key;
    this.primaryModel =
      options?.modelName || readCleanEnv("GEMINI_MODEL") || "gemini-3.8-flash";
    this.modelName = this.primaryModel;
    this.fallbackModels = parseFallbackModels(this.primaryModel, options);
    this.rateLimitBackoffMs = options?.rateLimitBackoffMs ?? 3000;
    this.defaultTimeoutMs = options?.timeoutMs ?? 20000;
  }

  private async invokeModel<T>(
    ai: GoogleGenAI,
    model: string,
    systemPrompt: string,
    userContent: string,
    jsonSchema: Record<string, unknown>,
    schema: z.ZodType<T>,
    options: GenerateStructuredJsonOptions | undefined,
    timeoutMs: number
  ): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await ai.models.generateContent({
        model,
        contents: userContent,
        config: {
          systemInstruction: systemPrompt,
          temperature: options?.temperature ?? 0.35,
          maxOutputTokens: options?.maxOutputTokens,
          responseMimeType: "application/json",
          responseJsonSchema: jsonSchema,
          abortSignal: controller.signal,
        },
      });

      const rawText = response.text?.trim();
      if (!rawText) {
        throw new LlmProviderError(
          `Gemini (${model}) returned an empty response.`,
          502
        );
      }

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawText);
      } catch (parseErr) {
        throw new LlmProviderError(
          `Gemini (${model}) returned invalid JSON: ${
            parseErr instanceof Error ? parseErr.message : String(parseErr)
          }`,
          502
        );
      }

      const validated = schema.safeParse(parsedJson);
      if (!validated.success) {
        const issues = validated.error.issues
          .slice(0, 5)
          .map((i) => `${i.path.join(".")}: ${i.message}`)
          .join("; ");
        throw new LlmProviderError(
          `Gemini (${model}) output failed Zod validation (${issues}).`,
          502,
          false,
          true
        );
      }

      this.modelName = model;
      return validated.data;
    } catch (err) {
      if (err instanceof LlmProviderError) {
        throw err;
      }
      if (err instanceof Error && err.name === "AbortError") {
        throw new LlmProviderError(
          `Blueprint synthesis timed out after ${timeoutMs}ms.`,
          504,
          true
        );
      }
      const msg = err instanceof Error ? err.message : String(err);

      if (isRateLimitError(err, msg)) {
        throw new LlmProviderError(
          "Our synthesis engine hit a brief rate limit. Please tap Retry in a few seconds.",
          429,
          false
        );
      }

      const isTransient =
        msg.includes("503") || msg.includes("UNAVAILABLE");

      if (isTransient) {
        console.warn(`[GeminiLlmProvider] ${model} 503 UNAVAILABLE:`, msg);
        throw new LlmProviderError(
          "Our synthesis engine is experiencing brief high demand. Please tap Retry in a few seconds.",
          503,
          false
        );
      }

      throw new LlmProviderError(
        `Gemini API error: ${msg}`,
        502,
        false
      );
    } finally {
      clearTimeout(timer);
    }
  }

  async generateStructuredJson<T>(
    systemPrompt: string,
    userPayload: unknown,
    schema: z.ZodType<T>,
    options?: GenerateStructuredJsonOptions
  ): Promise<T> {
    const ai = new GoogleGenAI({ apiKey: this.apiKey });
    const jsonSchema = zodToJsonSchema(schema);
    const timeoutMs = options?.timeoutMs ?? this.defaultTimeoutMs;

    const userContent =
      typeof userPayload === "string"
        ? userPayload
        : JSON.stringify(userPayload, null, 2);

    const runAttempt = (
      model: string,
      promptContent: string,
      attemptTimeout: number
    ) =>
      this.invokeModel(
        ai,
        model,
        systemPrompt,
        promptContent,
        jsonSchema,
        schema,
        options,
        attemptTimeout
      );

    const invokeWithRetries = async (
      model: string,
      attemptTimeout: number
    ): Promise<T> => {
      try {
        return await runAttempt(model, userContent, attemptTimeout);
      } catch (err) {
        if (err instanceof LlmProviderError && err.statusCode === 429) {
          console.warn(
            `[GeminiLlmProvider] HTTP 429 on ${model}; backing off ${this.rateLimitBackoffMs}ms and retrying 1x.`
          );
          await new Promise((r) => setTimeout(r, this.rateLimitBackoffMs));
          return await runAttempt(model, userContent, attemptTimeout);
        }
        if (err instanceof LlmProviderError && err.statusCode === 503) {
          const backoffMs = 1500 + Math.floor(Math.random() * 750);
          console.warn(
            `[GeminiLlmProvider] HTTP 503 on ${model}; backing off ${backoffMs}ms and retrying 1x.`
          );
          await new Promise((r) => setTimeout(r, backoffMs));
          return await runAttempt(model, userContent, attemptTimeout);
        }
        if (err instanceof LlmProviderError && err.isZodValidation) {
          console.warn(
            `[GeminiLlmProvider] Schema validation failed on ${model}; retrying 1x with repair hint: ${err.message}`
          );
          const repairedUserContent = `${userContent}\n\nSCHEMA VALIDATION REPAIR INSTRUCTION (CRITICAL):\nYour previous JSON response failed strict schema validation:\n${err.message}\nRegenerate the complete valid JSON fixing every reported field count/constraint while keeping all telemetry IDs, scores, and date strings verbatim.`;
          return await runAttempt(model, repairedUserContent, attemptTimeout);
        }
        throw err;
      }
    };

    const modelsToTry =
      this.fallbackModels.length > 0
        ? [this.primaryModel, ...this.fallbackModels]
        : [this.primaryModel, this.primaryModel];

    let lastErr: unknown;
    for (let i = 0; i < modelsToTry.length; i++) {
      const model = modelsToTry[i];
      const isLastAttempt = i === modelsToTry.length - 1;
      const attemptTimeout = !isLastAttempt
        ? timeoutMs
        : Math.max(timeoutMs, this.defaultTimeoutMs);
      try {
        return await invokeWithRetries(model, attemptTimeout);
      } catch (err) {
        lastErr = err;
        const canFallback =
          err instanceof LlmProviderError &&
          (err.statusCode === 503 || err.statusCode === 429 || err.isTimeout);
        if (!canFallback || i === modelsToTry.length - 1) {
          throw err;
        }
        if (model === modelsToTry[i + 1]) {
          await new Promise((r) => setTimeout(r, 800));
        } else {
          console.warn(
            `[GeminiLlmProvider] ${model} unavailable (${err.message}); falling back to ${modelsToTry[i + 1]}`
          );
        }
      }
    }

    throw lastErr instanceof Error
      ? lastErr
      : new LlmProviderError("Gemini API request failed.", 502);
  }
}

export function getLlmProvider(): LlmProvider {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { createResilientLlmProvider } = require("@/lib/llm/resilientProvider") as {
    createResilientLlmProvider: () => LlmProvider;
  };
  return createResilientLlmProvider();
}
