import { SpicyApiError } from "@spicyapi/sdk";

/** SpicyAPI keeps an idempotency key for a day; remembering one for longer would be pointless. */
const REMEMBER_MS = 24 * 60 * 60_000;
const MAX_REQUESTS = 1_000;
const MAX_KEYS_PER_REQUEST = 16;

/**
 * Idempotency keys of paid requests whose outcome never reached the caller.
 *
 * An MCP client that gives up waiting discards the answer, and with it the only copy of a key this
 * server generated. The model then calls the tool again with the same arguments and no key; under a
 * fresh key that is a second task and a second charge. A request found here is sent under its
 * earlier key instead, and SpicyAPI answers with the task that key already created.
 *
 * Kept in memory: after a restart the key printed in an error, or a confirmation_token, still leads
 * back to the task.
 */
export class UnansweredRequests {
  readonly #keys = new Map<string, Map<string, number>>();
  readonly #inFlight = new Set<string>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  /**
   * The key to send this request under, if an earlier attempt is unresolved. A key that is being
   * sent right now is skipped, so two identical calls made at once stay two tasks. With several
   * candidates each call gets the next one, so every lost task can be collected.
   */
  next(request: string): string | undefined {
    const keys = this.#keys.get(request);
    if (keys === undefined) return undefined;
    for (const [key, expiresAt] of keys) {
      if (expiresAt <= this.#now()) {
        keys.delete(key);
      } else if (!this.#inFlight.has(key)) {
        keys.delete(key);
        keys.set(key, expiresAt);
        return key;
      }
    }
    if (keys.size === 0) this.#keys.delete(request);
    return undefined;
  }

  has(request: string, key: string): boolean {
    return this.#keys.get(request)?.has(key) ?? false;
  }

  begin(key: string): void {
    this.#inFlight.add(key);
  }

  end(key: string): void {
    this.#inFlight.delete(key);
  }

  remember(request: string, key: string): void {
    const keys = this.#keys.get(request) ?? new Map<string, number>();
    keys.delete(key);
    keys.set(key, this.#now() + REMEMBER_MS);
    for (const oldest of keys.keys()) {
      if (keys.size <= MAX_KEYS_PER_REQUEST) break;
      keys.delete(oldest);
    }
    this.#keys.delete(request);
    this.#keys.set(request, keys);
    for (const oldest of this.#keys.keys()) {
      if (this.#keys.size <= MAX_REQUESTS) break;
      this.#keys.delete(oldest);
    }
  }

  forget(request: string, key: string): void {
    const keys = this.#keys.get(request);
    keys?.delete(key);
    if (keys?.size === 0) this.#keys.delete(request);
  }
}

/** A create or retry that SpicyAPI accepted, with an answer that does not describe a task. */
export class UnreadableTaskError extends Error {
  readonly taskId: string | undefined;

  constructor(taskId: unknown) {
    super("SpicyAPI accepted the request but its answer does not describe a task");
    this.name = "UnreadableTaskError";
    this.taskId = typeof taskId === "string" && taskId !== "" ? taskId : undefined;
  }
}

/** A field newer SDK releases attach to their errors; the minimum supported one does not. */
function errorField(error: unknown, field: string): unknown {
  return error !== null && typeof error === "object"
    ? (error as Record<string, unknown>)[field]
    : undefined;
}

/** The task a failed submission is known to have created, if the SDK could tell. */
export function createdTaskId(error: unknown): string | undefined {
  const taskId = errorField(error, "taskId");
  return typeof taskId === "string" && taskId !== "" ? taskId : undefined;
}

/**
 * A 409 with Retry-After: an earlier call under the same key is still being processed, and its task
 * may exist in a moment. Without Retry-After the key belongs to a different request.
 */
function isStillProcessing(error: unknown): error is SpicyApiError {
  return (
    error instanceof SpicyApiError && error.code === 409 && error.retryAfterSeconds !== undefined
  );
}

/** Whether the key is taken by a different request, so that sending it again cannot succeed. */
export function keyIsTaken(error: unknown): boolean {
  return error instanceof SpicyApiError && error.code === 409 && !isStillProcessing(error);
}

/**
 * Whether the last answer was SpicyAPI itself declining to create a task. An answer without a
 * business code was written by something in between, and says nothing about what happened upstream.
 */
function isRefusal(error: unknown): boolean {
  if (error instanceof TypeError) return true; // Rejected by the SDK before anything was sent.
  return (
    error instanceof SpicyApiError &&
    error.code !== undefined &&
    ((error.status >= 400 && error.status < 500 && error.status !== 408) || error.code === 50301)
  );
}

/**
 * Whether a failed submission may have created a task: true, false, or undefined when only the last
 * of several attempts is known to have been refused. An SDK that saw every attempt says so itself.
 */
export function submissionOutcomeUnknown(error: unknown): boolean | undefined {
  if (isStillProcessing(error)) return true;
  const reported = errorField(error, "outcomeUnknown");
  if (typeof reported === "boolean") return reported;
  if (error instanceof TypeError) return false;
  return isRefusal(error) ? undefined : true;
}

/** What to do about a failed create or retry, in terms of tool calls. */
export function submissionRecovery(error: unknown): string {
  const taskId = createdTaskId(error);
  if (taskId !== undefined) {
    return `Task ${taskId} was created and is billed normally. Follow it with spicyapi_task_wait or spicyapi_task_get; never create it again.`;
  }
  const code = error instanceof SpicyApiError ? error.code : undefined;
  if (isStillProcessing(error)) {
    return `An earlier call with this idempotencyKey is still being processed, and its task may exist in a moment. Wait ${String(Math.max(1, Math.ceil(error.retryAfterSeconds ?? 1)))} seconds, then call this tool again with this idempotencyKey and unchanged arguments: SpicyAPI then returns that task. Never use a new idempotencyKey for it, which would create and bill a second one.`;
  }
  if (keyIsTaken(error)) {
    return "Nothing new was created by this call. If this idempotencyKey was used before, for different arguments or with another API key, a task of that earlier request may exist and be billed: look for it with spicyapi_tasks_list before using a new idempotencyKey.";
  }
  if (submissionOutcomeUnknown(error) === true) {
    return "No usable answer came back, so the task may already exist and be billed. Call this tool again with this idempotencyKey and unchanged arguments: SpicyAPI then returns that task instead of creating a second one. Never use a new idempotencyKey for it. spicyapi_tasks_list also shows whether the task exists.";
  }
  if (code === 40901) {
    return "The price moved or the quote expired. Call this tool again with this idempotencyKey and without confirmation_token to get a new quote and a new approval from the user.";
  }
  return "Once the cause is resolved, call this tool again with this idempotencyKey, also when the arguments had to change. Keeping the key can never charge twice; a new one can.";
}

/**
 * What the user has to do about a refusal that no repeat of the call will change. Decided by code:
 * messages follow the account's language.
 */
export function refusalAction(error: SpicyApiError): string | undefined {
  switch (error.code) {
    case 402:
    case 40201:
      return "The balance is too low for this request. Ask the user to add funds at https://spicyapi.ai/console/billing.";
    case 40202:
      return "A spending limit set for this API key or workspace is reached. Ask the user to raise it at https://spicyapi.ai/console/keys or wait until it resets; adding funds does not help.";
    case 40301:
      return "This API key is not allowed to use this model. Choose a model the key allows, or ask the user to change the key at https://spicyapi.ai/console/keys.";
    case 40302:
      return "This API key does not accept requests from this computer's IP address. Ask the user to update the key's IP allowlist at https://spicyapi.ai/console/keys.";
    case 40303:
      return "SpicyAPI is not offered in the region this request came from. Another model or API key does not change that.";
    case 40309:
      return "The account owner has to confirm on https://spicyapi.ai that they are 18 or older before this request is accepted.";
    case 40310:
      return "The account's email address is not verified, and the API refuses every call until it is. Ask the user to open the verification link sent at sign-up or request a new one at https://spicyapi.ai/console.";
    case 429:
      return "Too many requests. Wait for retryAfterSeconds, or a few seconds, then call again with the same idempotencyKey if the call has one.";
    case 42901:
      return "Too many tasks of this account are running at once. Wait for one to finish, then call again with the same idempotencyKey.";
    case 403:
      // The asset library explains its own refusals through `reason`.
      return error.reason === undefined
        ? "This API key lacks the permission for this operation, or the account cannot call the API right now. Ask the user to check the key at https://spicyapi.ai/console/keys; adding funds does not help."
        : undefined;
    default:
      return undefined;
  }
}
