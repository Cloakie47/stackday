import Anthropic from "@anthropic-ai/sdk";
import type { Rule } from "../server/rate-limit.ts";
import type { CreateFn } from "./agent.ts";

/**
 * Server only: the real model call for the chat assistant. The SDK reads ANTHROPIC_API_KEY from the
 * environment (already set for research); it is never logged or sent to the browser. Tests use a
 * fake CreateFn instead and never reach this file's client.
 */

let client: Anthropic | undefined;

/**
 * One chat step, limited to the time left in the turn (at most 45 s) and never retried by the SDK, so
 * a turn cannot outrun the route's 60 s function limit.
 */
export const createMessage: CreateFn = (params, opts) => {
  client ??= new Anthropic();
  return client.beta.messages.create(params, { timeout: Math.min(45_000, opts?.timeoutMs ?? 45_000), maxRetries: 0 });
};

export type ChatError = { status: number; code: string; message: string };

/** What still works when the model does not. */
const COMMANDS_WORK = "Commands such as /send, /buy and /balance still work.";
const err = (status: number, code: string, message: string): ChatError => ({ status, code, message });

/** "45 seconds", "20 minutes" or "2 hours", rounded up. */
function inWords(seconds: number): string {
  const [n, unit] = seconds < 100 ? [Math.max(1, Math.ceil(seconds)), "second"] : seconds < 5400 ? [Math.ceil(seconds / 60), "minute"] : [Math.ceil(seconds / 3600), "hour"];
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
}

/** Out of credit or over a spending limit: a 402, a billing error, or a 400, 403 or 429 that says so. */
function isBilling(e: InstanceType<typeof Anthropic.APIError>): boolean {
  if (e.status === 402 || e.type === "billing_error") return true;
  return [400, 403, 429].includes(e.status ?? 0) && /credit balance|usage limits?\b|spend(ing)? limit|billing/i.test(e.message);
}

/** Plain words for a failed model call, most specific first. Never includes the error body. */
export function chatError(e: unknown): ChatError {
  if (e instanceof Anthropic.APIConnectionTimeoutError) return err(504, "timeout", "The assistant took too long. Try again.");
  if (e instanceof Anthropic.APIConnectionError) return err(502, "unreachable", `Could not reach the assistant. Try again. ${COMMANDS_WORK}`);
  if (e instanceof Anthropic.APIError) {
    if (isBilling(e)) return err(503, "billing", `The assistant is out of credit. This is on Stackday's side: nothing is wrong with your chat or your money. ${COMMANDS_WORK}`);
    if (e.type === "overloaded_error" || e.status === 529 || e.status === 503) return err(503, "overloaded", `The assistant's service is overloaded right now. Try again in a few minutes. ${COMMANDS_WORK}`);
    switch (e.status) {
      case 401:
      case 403:
      case 404:
        return err(503, "setup", `The assistant is not set up correctly on Stackday's side. ${COMMANDS_WORK}`);
      case 408:
      case 504:
        return err(504, "timeout", "The assistant took too long. Try again.");
      case 413:
        return err(502, "too_long", "This conversation is too long for the assistant. Clear the chat and ask again.");
      case 429: {
        const wait = Number(e.headers?.get("retry-after") ?? 0);
        return wait > 120
          ? err(429, "busy_long", `The assistant has reached its usage limit. Try again in about ${inWords(wait)}. ${COMMANDS_WORK}`)
          : err(429, "busy", `The assistant is busy. Try again in a minute. ${COMMANDS_WORK}`);
      }
      case 400:
      case 422:
        return err(502, "bad_request", "The assistant could not read that request. Try again. If it keeps happening, clear the chat.");
      default:
        return err(502, "problem", "The assistant had a problem. Try again.");
    }
  }
  // The SDK itself refused before any call: no key, or a bad setting.
  if (e instanceof Anthropic.AnthropicError) return err(503, "setup", `The assistant is not set up correctly on Stackday's side. ${COMMANDS_WORK}`);
  return err(500, "problem", "Something went wrong. Try again.");
}

/** Plain words for Stackday's own chat limit. `outage`: the counter could not be reached, so nothing was counted. */
export function limitError(p: { rule: Rule; retryAfter: number; outage: boolean }): ChatError {
  if (p.outage) return err(503, "limit_outage", `The assistant cannot check its message limit right now, so it is paused. Try again in a minute. ${COMMANDS_WORK}`);
  if (p.rule.name === "chat-wallet-day") return err(429, "limit_day", `You have used today's ${p.rule.limit} assistant messages. They come back in ${inWords(p.retryAfter)}. ${COMMANDS_WORK}`);
  return err(429, "limit_minute", `That is more than ${p.rule.limit} messages in a minute. Wait ${inWords(p.retryAfter)} and try again.`);
}
