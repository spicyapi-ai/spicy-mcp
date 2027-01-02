import { SpicyApiError } from "@spicyapi/sdk";

/**
 * SpicyAPI keeps an idempotency key for 24 hours from its first use, and a repeat does not extend
 * that. After that the same key creates, and bills, a second task, so stop relying on it earlier.
 */
const KEY_LIFETIME_MS = 23 * 60 * 60_000;
const MAX_REQUESTS = 1_000;
const MAX_KEYS_PER_REQUEST = 16;

interface RememberedKey {
  /** When the key was first sent. */
  since: number;
  /** An attempt under this key may have created a task. A later refusal does not change that. */
  open: boolean;
}

/** An unresolved key that SpicyAPI may have dropped by now. */
export interface LapsedKey {
  key: string;
  since: number;
}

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
  readonly #keys = new Map<string, Map<string, RememberedKey>>();
  /** Keys in use by a call that is still running, with the number of holders. */
  readonly #held = new Map<string, number>();
  readonly #now: () => number;

  constructor(now: () => number = () => Date.now()) {
    this.#now = now;
  }

  /**
   * The key to send this request under, if an earlier attempt is unresolved, held until `release`.
   * A held key is skipped, so two identical calls made at once stay two tasks. With several
   * candidates each call gets the next one, so every lost task can be collected. When all that is
   * left is an unresolved key that is too old to lead back to its task, that one is reported: going
   * on under a new key could pay twice, which is for the user to decide.
   */
  claim(request: string): { key: string } | { lapsed: LapsedKey } | undefined {
    const keys = this.#keys.get(request);
    let lapsed: LapsedKey | undefined;
    for (const [key, remembered] of keys ?? []) {
      if (this.#isLapsed(remembered)) {
        if (remembered.open) lapsed ??= { key, since: remembered.since };
        else this.forget(request, key);
      } else if (!this.#held.has(key)) {
        keys?.delete(key);
        keys?.set(key, remembered);
        this.hold(key);
        return { key };
      }
    }
    return lapsed === undefined ? undefined : { lapsed };
  }

  /** The same for a key the caller named. */
  lapsed(request: string, key: string): LapsedKey | undefined {
    const remembered = this.#keys.get(request)?.get(key);
    return remembered?.open && this.#isLapsed(remembered)
      ? { key, since: remembered.since }
      : undefined;
  }

  /** The caller decided to go on without the tasks that lapsed keys may have created. */
  dismissLapsed(request: string): void {
    for (const [key, remembered] of this.#keys.get(request) ?? []) {
      if (this.#isLapsed(remembered)) this.forget(request, key);
    }
  }

  has(request: string, key: string): boolean {
    return this.#keys.get(request)?.has(key) ?? false;
  }

  /** Whether an earlier attempt under this key may have created a task. */
  isOpen(request: string, key: string): boolean {
    return this.#keys.get(request)?.get(key)?.open ?? false;
  }

  hold(key: string): void {
    this.#held.set(key, (this.#held.get(key) ?? 0) + 1);
  }

  release(key: string): void {
    const holders = (this.#held.get(key) ?? 0) - 1;
    if (holders > 0) this.#held.set(key, holders);
    else this.#held.delete(key);
  }

  /** `since` is when this attempt began; an earlier first use under the same key stays. */
  remember(request: string, key: string, { since, open }: RememberedKey): void {
    const keys = this.#keys.get(request) ?? new Map<string, RememberedKey>();
    const known = keys.get(key);
    keys.delete(key);
    keys.set(key, { since: known?.since ?? since, open: open || (known?.open ?? false) });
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

  #isLapsed({ since }: RememberedKey): boolean {
    return this.#now() - since >= KEY_LIFETIME_MS;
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
 * Whether SpicyAPI itself wrote this error. Its envelope always has a code, a message and a request
 * ID. A gateway in between may answer {"code": 403, "message": "Forbidden"} after the request has
 * gone through; the SDK then has no request ID, or puts its own message in place of the missing one.
 */
export function isPlatformAnswer(error: unknown): error is SpicyApiError & { code: number } {
  return (
    error instanceof SpicyApiError &&
    error.code !== undefined &&
    Boolean(error.requestId) &&
    !/^request failed with HTTP \d+/.test(error.message)
  );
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
  return isPlatformAnswer(error) && error.code === 409 && !isStillProcessing(error);
}

/** Whether the last answer was SpicyAPI itself declining to create a task. */
function isRefusal(error: unknown): boolean {
  if (error instanceof TypeError) return true; // Rejected by the SDK before anything was sent.
  return (
    isPlatformAnswer(error) &&
    ((error.status >= 400 && error.status < 500 && error.status !== 408) || error.code === 50301)
  );
}

/**
 * Whether a failed submission may have created a task: true, false, or undefined when only the last
 * of several attempts is known to have been refused. An SDK that saw every attempt says so itself,
 * but its "no" counts only for an answer SpicyAPI wrote.
 */
export function submissionOutcomeUnknown(error: unknown): boolean | undefined {
  if (isStillProcessing(error)) return true;
  if (error instanceof SpicyApiError && !isPlatformAnswer(error)) return true;
  const reported = errorField(error, "outcomeUnknown");
  if (typeof reported === "boolean") return reported;
  if (error instanceof TypeError) return false;
  return isRefusal(error) ? undefined : true;
}

/**
 * What to do about a failed create or retry, in terms of tool calls. `earlierUnknown`: a call before
 * this one, under the same key, may have created the task. `retryTool`: a 409 without Retry-After
 * is then about the task to be retried, which has to be finished, failed and settled, not about the
 * key.
 */
export function submissionRecovery(
  error: unknown,
  earlierUnknown = false,
  retryTool = false,
): string {
  const taskId = createdTaskId(error);
  if (taskId !== undefined) {
    return `Task ${taskId} was created and is billed normally. Follow it with spicyapi_task_wait or spicyapi_task_get; never create it again.`;
  }
  const code = error instanceof SpicyApiError ? error.code : undefined;
  if (isStillProcessing(error)) {
    return `An earlier call with this idempotencyKey is still being processed, and its task may exist in a moment. Wait ${String(Math.max(1, Math.ceil(error.retryAfterSeconds ?? 1)))} seconds, then call this tool again with this idempotencyKey and unchanged arguments: SpicyAPI then returns that task. Never use a new idempotencyKey for it, which would create and bill a second one.`;
  }
  if (keyIsTaken(error) && !retryTool) {
    return "This call created nothing: the idempotencyKey was already used, for different arguments or with another API key, and that earlier request may have created a billed task. If SPICY_API_KEY was changed since then, spicyapi_tasks_list does not show that task, because it lists only the tasks of the current key: switch back to the earlier API key and repeat the call unchanged, or ask the user to look at https://spicyapi.ai/console/logs, which covers every key. If the arguments were different, look for the earlier task with spicyapi_tasks_list. Use a new idempotencyKey only once it is clear that no such task exists, or that the user wants one more.";
  }
  if (submissionOutcomeUnknown(error) === true) {
    return "No usable answer came back, so the task may already exist and be billed. Call this tool again with this idempotencyKey and unchanged arguments: SpicyAPI then returns that task instead of creating a second one. Never use a new idempotencyKey for it. spicyapi_tasks_list also shows whether the task exists.";
  }
  const earlier = earlierUnknown
    ? "This call was refused, but an earlier one with this idempotencyKey got no usable answer, so its task may already exist and be billed. "
    : "";
  if (code === 40901) {
    return `${earlier}The price moved or the quote expired. Call this tool again with this idempotencyKey and without confirmation_token to get a new quote and a new approval from the user.`;
  }
  if (keyIsTaken(error)) {
    const first = earlierUnknown
      ? `${earlier}Look for it with spicyapi_tasks_list first. `
      : "This call created nothing. ";
    return `${first}The message above says why this task cannot be retried. If it has not finished or settled yet, follow it with spicyapi_task_get and call this tool again with this idempotencyKey afterwards. If it succeeded or its input is no longer kept, a retry is not possible: use spicyapi_task_create if the user wants another paid task.`;
  }
  if (earlierUnknown) {
    return `${earlier}Once the cause of the refusal is resolved, call this tool again with this idempotencyKey and unchanged arguments: if the task exists, SpicyAPI returns it instead of creating a second one. Never use a new idempotencyKey for it. spicyapi_tasks_list also shows whether the task exists.`;
  }
  return "Once the cause is resolved, call this tool again with this idempotencyKey, also when the arguments had to change. Keeping the key can never charge twice; a new one can.";
}

/**
 * What the user has to do about a refusal that no repeat of the call will change. Decided by code:
 * messages follow the account's language.
 */
export function refusalAction(error: SpicyApiError): string | undefined {
  // Five-digit codes are SpicyAPI's own; 401, 403 or 429 can be anybody's.
  if (error.code !== undefined && error.code < 10_000 && !isPlatformAnswer(error)) {
    return "This answer did not come from SpicyAPI itself but from something in between, such as a proxy, firewall or CDN. It says nothing about the API key or the balance.";
  }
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

/** What newer SDK releases add to a message: advice in terms of SDK methods, which are not tools. */
const SDK_ADVICE =
  /\s*(?:The task may already have been created\.|Task \S+ was created and is billed normally\.).*$/s;

export function withoutSdkAdvice(message: string): string {
  return message.replace(SDK_ADVICE, "");
}
