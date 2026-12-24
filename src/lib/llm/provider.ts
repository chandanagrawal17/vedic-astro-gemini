import { z } from "zod";

export class LlmProviderError extends Error {
  constructor(
    message: string,
    public readonly statusCode = 502,
    public readonly isTimeout = false,
    public readonly isZodValidation = false
  ) {
    super(message);
    this.name = "LlmProviderError";
  }
}

export interface GenerateStructuredJsonOptions {
  temperature?: number;
  maxOutputTokens?: number;
  timeoutMs?: number;
}

export interface LlmProvider {
  readonly providerName: string;
  readonly modelName: string;

  generateStructuredJson<T>(
    systemPrompt: string,
    userPayload: unknown,
    schema: z.ZodType<T>,
    options?: GenerateStructuredJsonOptions
  ): Promise<T>;
}
