import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { SpicyApiError, SpicyClient, type SpicyClientOptions } from "@spicyapi/sdk";

import { startHttpServer } from "../src/mcp/http.js";
import { UnansweredRequests, withoutSdkAdvice } from "../src/mcp/paid-requests.js";
import { createSpicyMcpFactory, type SpicyMcpFactoryOptions } from "../src/mcp/server.js";

/* Each test here is about one thing: after a call went wrong, does the next call the agent makes
   lead back to the task that was already paid for? The API below keeps idempotency keys the way
   SpicyAPI does, so `creates` is the number of times the user would have been charged. */

const stateSecret = "0123456789abcdef0123456789abcdef";
const create = { model: "provider/model", input: { prompt: "a lighthouse at dusk" } };

type Route = "quote" | "create" | "retry" | "record";
/** Runs once the request was handled; returns or throws what the caller sees instead. */
type Fault = (answer: Response, init: RequestInit | undefined) => Response | Promise<Response>;

const lost: Fault = () => {
  throw new TypeError("fetch failed");
};

function refusal(
  status: number,
  code: number,
  data?: Record<string, unknown>,
  headers?: Record<string, string>,
): Response {
  return Response.json(
    { code, msg: "refused", request_id: "req_refused", ...(data === undefined ? {} : { data }) },
    { status, ...(headers === undefined ? {} : { headers }) },
  );
}

class FakeApi {
  creates = 0;
  readonly requests: Record<Route, number> = { quote: 0, create: 0, retry: 0, record: 0 };
  readonly keys: string[] = [];
  /** Consumed in order, one per request. `instead` answers without the request being handled. */
  readonly faults: Record<Route, ({ after: Fault } | { instead: () => Response })[]> = {
    quote: [],
    create: [],
    retry: [],
    record: [],
  };
  task: Record<string, unknown> = {};
  readonly #tasks = new Map<string, { request: string; taskId: string }>();

  readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const route = (
      {
        "/api/v1/jobs/quote": "quote",
        "/api/v1/jobs/createTask": "create",
        "/api/v1/jobs/retry": "retry",
        "/api/v1/jobs/recordInfo": "record",
      } as const
    )[url.pathname];
    if (route === undefined) throw new Error(`unexpected URL: ${url.href}`);
    this.requests[route] += 1;
    const fault = this.faults[route].shift();
    if (fault && "instead" in fault) return fault.instead();
    const answer = this.#answer(route, url, init);
    return fault ? fault.after(answer, init) : answer;
  };

  #answer(route: Route, url: URL, init: RequestInit | undefined): Response {
    const ok = (data: Record<string, unknown>) =>
      Response.json({ code: 200, msg: "success", request_id: "req_ok", data });
    if (route === "record") {
      return ok({
        taskId: url.searchParams.get("taskId"),
        model: create.model,
        state: "running",
        cost: "0.20",
        settled: false,
        createdAt: "2027-01-02T10:00:00Z",
        deadlineAt: "2027-01-02T10:15:00Z",
        contentState: "present",
        ...this.task,
      });
    }
    const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<
      string,
      unknown
    >;
    if (route === "quote") {
      return ok({
        quoteId: "quote_1",
        model: create.model,
        estimatedCost: "0.20",
        maxCharge: "0.25",
        currency: "USD",
        quantity: "1",
        unit: "per_image",
        expiresAt: "2027-01-02T10:05:00Z",
      });
    }
    const key = new Headers(init?.headers).get("idempotency-key") ?? "";
    this.keys.push(key);
    const request = JSON.stringify([route, body.taskId, body.model, body.input, body.callBackUrl]);
    let known = this.#tasks.get(key);
    if (known && known.request !== request) return refusal(409, 409);
    if (!known) {
      this.creates += 1;
      known = { request, taskId: `job_${String(this.creates)}` };
      this.#tasks.set(key, known);
    }
    return ok({
      taskId: known.taskId,
      state: "queued",
      estimatedCost: "0.20",
      ...(route === "retry" ? { sourceTaskId: body.taskId } : {}),
      ...this.task,
    });
  }

  clientOptions(maxRetries = 0): SpicyClientOptions {
    return {
      apiKey: "sk_mcp_secret",
      apiBaseUrl: "http://127.0.0.1:4030/api/v1",
      serviceBaseUrl: "http://127.0.0.1:4030",
      fetch: this.fetch,
      maxRetries,
    };
  }

  client(maxRetries = 0): SpicyClient {
    return new SpicyClient(this.clientOptions(maxRetries));
  }
}

/**
 * Reports failures the way SDK releases after 0.9.1 do: `outcomeUnknown` covers this call only, and
 * the message ends with advice in terms of SDK methods.
 */
class NewerSdkClient extends SpicyClient {
  override async createTask(...args: Parameters<SpicyClient["createTask"]>) {
    try {
      return await super.createTask(...args);
    } catch (error) {
      if (!(error instanceof Error) || "outcomeUnknown" in error) throw error;
      const refused = error instanceof SpicyApiError && error.status < 500;
      const advice =
        " The task may already have been created. Send the same request again, unchanged, with idempotencyKey to get that task back without paying twice.";
      if (!refused) error.message += `.${advice}`;
      throw Object.assign(error, { outcomeUnknown: !refused });
    }
  }
}

type ToolResult = Awaited<ReturnType<Client["callTool"]>>;
type Call = (
  name: string,
  args: Record<string, unknown>,
  options?: { timeout?: number },
) => Promise<ToolResult>;

async function connect(
  t: TestContext,
  api: FakeApi,
  options: SpicyMcpFactoryOptions & {
    onPrompt?: (message: string) => void;
    /** Leave the secret out, so that this process generates its own. */
    ownSecret?: boolean;
  } = {},
): Promise<Call> {
  const { onPrompt, ownSecret, ...factoryOptions } = options;
  const handler = createMcpHandler(
    createSpicyMcpFactory({
      client: api.client(),
      ...(ownSecret ? {} : { stateSecret }),
      ...factoryOptions,
    }),
    { legacy: "stateless", responseMode: "auto" },
  );
  const client = new Client(
    { name: "spicy-mcp-recovery-test", version: "1.0.0" },
    {
      ...(onPrompt ? { capabilities: { elicitation: {} } } : {}),
      versionNegotiation: { mode: { pin: "2026-07-28" } },
      inputRequired: { autoFulfill: true, maxRounds: 3 },
    },
  );
  if (onPrompt) {
    client.setRequestHandler("elicitation/create", (request) => {
      if (request.params.mode === "form") onPrompt(request.params.message);
      return { action: "accept", content: { confirm: true } };
    });
  }
  await client.connect(
    new StreamableHTTPClientTransport(new URL("http://spicy-mcp.test/mcp"), {
      fetch: (url, init) => handler.fetch(new Request(url, init)),
    }),
  );
  t.after(async () => {
    await client.close();
    await handler.close();
  });
  return (name, args, requestOptions) => client.callTool({ name, arguments: args }, requestOptions);
}

function texts(result: ToolResult): string[] {
  return result.content.map((item) => (item.type === "text" ? item.text : ""));
}

function json(text: string | undefined): Record<string, unknown> {
  return JSON.parse(text ?? "") as Record<string, unknown>;
}

function task(result: ToolResult): Record<string, unknown> {
  assert.notEqual(result.isError, true, texts(result).join("\n"));
  return (result.structuredContent as { result: Record<string, unknown> }).result;
}

const autoApprove = { autoApproveMaxUsd: "1.00" } as const;

void test("a create whose answer was lost names its key, and repeating it returns the same task", async (t) => {
  const api = new FakeApi();
  const call = await connect(t, api, autoApprove);
  api.faults.create.push({ after: lost });

  const failed = await call("spicyapi_task_create", create);
  assert.equal(failed.isError, true);
  const recovery = json(texts(failed)[1]);
  assert.equal(recovery.idempotencyKey, api.keys[0]);
  assert.equal(recovery.outcomeUnknown, true);
  assert.match(String(recovery.recovery), /may already exist and be billed/);

  const repeated = task(
    await call("spicyapi_task_create", { ...create, idempotencyKey: recovery.idempotencyKey }),
  );
  assert.equal(repeated.taskId, "job_1");
  assert.match(String(repeated.notice), /charged once/);
  assert.equal(api.creates, 1);
});

void test("calling again without the key after a lost answer does not create a second task", async (t) => {
  const api = new FakeApi();
  const prompts: string[] = [];
  const call = await connect(t, api, { onPrompt: (message) => prompts.push(message) });

  for (const [tool, args, route] of [
    ["spicyapi_task_create", create, "create"],
    ["spicyapi_task_retry", { taskId: "job_failed" }, "retry"],
  ] as const) {
    const before = api.creates;
    api.faults[route].push({ after: lost });
    assert.equal((await call(tool, args)).isError, true);
    const repeated = task(await call(tool, args));
    assert.equal(api.creates, before + 1, tool);
    assert.equal(repeated.taskId, `job_${String(api.creates)}`);
    assert.match(String(repeated.notice), /charged once/);
    // The user who is asked a second time is told that approving is not a second purchase.
    assert.doesNotMatch(prompts.at(-2) ?? "", /earlier call/);
    assert.match(prompts.at(-1) ?? "", /earlier call .* not charged again/);
  }
});

void test("a call the MCP client gave up on is picked up by the next identical call", async (t) => {
  const api = new FakeApi();
  const call = await connect(t, api, autoApprove);
  let release = (): void => undefined;
  const released = new Promise<void>((resolve) => (release = resolve));
  api.faults.create.push({
    after: async (answer, init) => {
      await new Promise<void>((resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          release();
          reject(new DOMException("aborted", "AbortError"));
        });
      });
      return answer;
    },
  });

  await assert.rejects(call("spicyapi_task_create", create, { timeout: 100 }));
  await released;
  const repeated = task(await call("spicyapi_task_create", create));
  assert.equal(repeated.taskId, "job_1");
  assert.equal(api.creates, 1);
});

void test("the same recovery works over a real loopback HTTP connection that drops", async (t) => {
  const api = new FakeApi();
  const token = "mcp_http_token_0123456789abcdef0123456789";
  const handle = await startHttpServer({
    host: "127.0.0.1",
    port: 0,
    token,
    clientOptions: api.clientOptions(),
    stateSecret,
    autoApproveMaxUsd: "1.00",
    onError: () => undefined,
  });
  t.after(() => handle.close());
  let release = (): void => undefined;
  const released = new Promise<void>((resolve) => (release = resolve));
  api.faults.create.push({
    after: async (answer, init) => {
      await new Promise<void>((resolve) => {
        init?.signal?.addEventListener("abort", () => resolve());
      });
      release();
      return answer;
    },
  });
  const connectClient = async (): Promise<Client> => {
    const client = new Client(
      { name: "spicy-mcp-recovery-http", version: "1.0.0" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } },
    );
    await client.connect(
      new StreamableHTTPClientTransport(new URL(handle.url), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }),
    );
    return client;
  };

  const first = await connectClient();
  const abandoned = assert.rejects(
    first.callTool({ name: "spicyapi_task_create", arguments: create }, { timeout: 200 }),
  );
  await abandoned;
  await first.close();
  await released;

  const second = await connectClient();
  const repeated = task(await second.callTool({ name: "spicyapi_task_create", arguments: create }));
  await second.close();
  assert.equal(repeated.taskId, "job_1");
  assert.equal(api.creates, 1);
});

void test("two intended runs of one request stay two tasks, one after another and at once", async (t) => {
  const api = new FakeApi();
  const call = await connect(t, api, autoApprove);
  const one = task(await call("spicyapi_task_create", create));
  const two = task(await call("spicyapi_task_create", create));
  assert.notEqual(one.taskId, two.taskId);
  assert.equal(two.notice, undefined);
  const both = await Promise.all([
    call("spicyapi_task_create", create),
    call("spicyapi_task_create", create),
  ]);
  assert.notEqual(task(both[0]).taskId, task(both[1]).taskId);
  assert.equal(api.creates, 4);
});

void test("an expired confirmation_token names its key, and following the message pays once", async (t) => {
  for (const [tool, args, route] of [
    ["spicyapi_task_create", create, "create"],
    ["spicyapi_task_retry", { taskId: "job_failed" }, "retry"],
  ] as const) {
    const api = new FakeApi();
    // Two separate servers, as after a restart: only what the messages say can lead back.
    const before = await connect(t, api);
    const offered = json(texts(await before(tool, args))[0]);
    api.faults[route].push({ after: lost });
    const withToken = { ...args, confirmation_token: offered.confirmation_token };
    assert.equal((await before(tool, withToken)).isError, true);
    assert.equal(api.creates, 1);

    t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 6 * 60_000 });
    const after = await connect(t, api);
    const expired = await after(tool, withToken);
    assert.equal(expired.isError, true);
    assert.match(texts(expired)[0] ?? "", /confirmation_token has expired/);
    assert.ok(texts(expired)[0]?.includes(String(offered.idempotencyKey)));
    assert.equal(json(texts(expired)[1]).idempotencyKey, offered.idempotencyKey);
    assert.equal(api.requests[route], 1, "an expired token must not reach the API");

    const named = json(texts(expired)[1]).idempotencyKey;
    const again = json(texts(await after(tool, { ...args, idempotencyKey: named }))[0]);
    const done = task(
      await after(tool, {
        ...args,
        idempotencyKey: named,
        confirmation_token: again.confirmation_token,
      }),
    );
    t.mock.timers.reset();
    assert.equal(done.taskId, "job_1");
    assert.equal(api.creates, 1, tool);
  }
});

void test("a token from before a restart asks for the key that came with it", async (t) => {
  const api = new FakeApi();
  // Without a configured secret each process generates its own.
  const before = await connect(t, api, { ownSecret: true });
  const offered = json(texts(await before("spicyapi_task_create", create))[0]);
  api.faults.create.push({ after: lost });
  const withToken = { ...create, confirmation_token: offered.confirmation_token };
  assert.equal((await before("spicyapi_task_create", withToken)).isError, true);

  const after = await connect(t, api, { ownSecret: true });
  const unreadable = texts(await after("spicyapi_task_create", withToken))[0] ?? "";
  assert.match(unreadable, /invalid confirmation_token/);
  assert.match(
    unreadable,
    /with the idempotencyKey returned together with that confirmation_token/,
  );
  const key = offered.idempotencyKey;
  const again = json(
    texts(await after("spicyapi_task_create", { ...create, idempotencyKey: key }))[0],
  );
  const done = task(
    await after("spicyapi_task_create", {
      ...create,
      idempotencyKey: key,
      confirmation_token: again.confirmation_token,
    }),
  );
  assert.equal(done.taskId, "job_1");
  assert.equal(api.creates, 1);
});

void test("one confirmation_token pays once: repeated, used twice at once, or after a restart", async (t) => {
  const api = new FakeApi();
  const call = await connect(t, api);
  const offered = json(texts(await call("spicyapi_task_create", create))[0]);
  const confirmed = { ...create, confirmation_token: offered.confirmation_token };
  const results = await Promise.all([
    call("spicyapi_task_create", confirmed),
    call("spicyapi_task_create", confirmed),
  ]);
  const restarted = await connect(t, api);
  results.push(await restarted("spicyapi_task_create", confirmed));
  assert.deepEqual(
    results.map((result) => task(result).taskId),
    ["job_1", "job_1", "job_1"],
  );
  assert.equal(api.creates, 1);
});

void test("tokens that do not match keep naming the key they were issued for", async (t) => {
  const api = new FakeApi();
  const call = await connect(t, api);
  const offered = json(texts(await call("spicyapi_task_create", create))[0]);
  const mismatch = await call("spicyapi_task_create", {
    ...create,
    input: { prompt: "a harbour at noon" },
    confirmation_token: offered.confirmation_token,
  });
  assert.match(texts(mismatch)[0] ?? "", /does not match the current tool arguments/);
  assert.equal(json(texts(mismatch)[1]).idempotencyKey, offered.idempotencyKey);
  assert.equal(api.creates, 0);
});

void test("an answer that describes no task keeps the key", async (t) => {
  const api = new FakeApi();
  const call = await connect(t, api, autoApprove);
  api.faults.create.push({
    after: () =>
      Response.json({
        code: 200,
        msg: "success",
        request_id: "req_odd",
        data: { state: "queued" },
      }),
  });
  const failed = await call("spicyapi_task_create", create);
  assert.equal(failed.isError, true);
  assert.equal(json(texts(failed)[1]).idempotencyKey, api.keys[0]);
  assert.equal(task(await call("spicyapi_task_create", create)).taskId, "job_1");
  assert.equal(api.creates, 1);
});

void test("an error page from something in between is not taken for a refusal", async (t) => {
  const api = new FakeApi();
  const call = await connect(t, api, autoApprove);
  api.faults.create.push({ after: () => new Response("<html>denied</html>", { status: 403 }) });
  const failed = await call("spicyapi_task_create", create);
  assert.equal(json(texts(failed)[1]).outcomeUnknown, true);
  assert.equal(task(await call("spicyapi_task_create", create)).taskId, "job_1");
  assert.equal(api.creates, 1);
});

void test("a refusal after a lost answer still leads back to the task", async (t) => {
  const api = new FakeApi();
  const call = await connect(t, api, { ...autoApprove, client: api.client(2) });
  api.faults.create.push({ after: lost }, { instead: () => refusal(403, 40302) });
  const failed = await call("spicyapi_task_create", create);
  assert.equal(json(texts(failed)[0]).code, 40302);
  assert.equal(json(texts(failed)[1]).idempotencyKey, api.keys[0]);
  assert.equal(task(await call("spicyapi_task_create", create)).taskId, "job_1");
  assert.equal(api.creates, 1);
});

void test("a key that belongs to another request is not offered again", async (t) => {
  const api = new FakeApi();
  const call = await connect(t, api, autoApprove);
  await call("spicyapi_task_create", { ...create, idempotencyKey: "mine" });
  const other = { model: create.model, input: { prompt: "a harbour at noon" } };
  const conflict = await call("spicyapi_task_create", { ...other, idempotencyKey: "mine" });
  assert.equal(json(texts(conflict)[0]).code, 409);
  assert.match(String(json(texts(conflict)[1]).recovery), /different arguments/);
  assert.equal(task(await call("spicyapi_task_create", other)).taskId, "job_2");
});

void test("a 409 with Retry-After means wait and repeat under the same key, never a new one", async (t) => {
  for (const name of [true, false]) {
    const api = new FakeApi();
    const call = await connect(t, api, autoApprove);
    // The first answer is lost while the task is still being prepared, so the repeat meets it.
    api.faults.create.push(
      { after: lost },
      { instead: () => refusal(409, 409, undefined, { "retry-after": "2" }) },
    );
    await call("spicyapi_task_create", create);
    const args = name ? { ...create, idempotencyKey: api.keys[0] } : create;
    const busy = await call("spicyapi_task_create", args);
    const recovery = json(texts(busy)[1]);
    assert.equal(json(texts(busy)[0]).retryAfterSeconds, 2);
    assert.equal(recovery.idempotencyKey, api.keys[0]);
    assert.equal(recovery.outcomeUnknown, true);
    assert.match(String(recovery.recovery), /Wait 2 seconds.*with this idempotencyKey/);
    assert.match(String(recovery.recovery), /Never use a new idempotencyKey/);
    assert.equal(task(await call("spicyapi_task_create", args)).taskId, "job_1");
    assert.equal(api.creates, 1);
  }
});

void test("rate and concurrency limits ask for the same key", async (t) => {
  for (const code of [429, 42901]) {
    const api = new FakeApi();
    const call = await connect(t, api, autoApprove);
    api.faults.create.push({ instead: () => refusal(429, code) });
    const limited = await call("spicyapi_task_create", create);
    assert.match(String(json(texts(limited)[0]).action), /same idempotencyKey/);
    assert.match(String(json(texts(limited)[1]).recovery), /with this idempotencyKey/);
    assert.equal(json(texts(limited)[1]).outcomeUnknown, undefined);
  }
});

void test("a key whose task has already failed is explained rather than passed off as a new run", async (t) => {
  const api = new FakeApi();
  const call = await connect(t, api, autoApprove);
  api.task = { state: "failed" };
  const replayed = task(
    await call("spicyapi_task_create", { ...create, idempotencyKey: "old-key" }),
  );
  assert.match(String(replayed.notice), /already failed\. Nothing new was created or charged/);
});

void test("402 and 403 are sent once, and each says what the user has to do", async (t) => {
  const cases: [number, number, RegExp][] = [
    [402, 40201, /add funds/],
    [402, 40202, /adding funds does not help/],
    [403, 403, /lacks the permission/],
    [403, 40301, /not allowed to use this model/],
    [403, 40302, /IP address/],
    [403, 40303, /region/],
    [403, 40309, /18 or older/],
    [403, 40310, /not verified/],
  ];
  for (const [status, code, action] of cases) {
    const api = new FakeApi();
    const call = await connect(t, api, { ...autoApprove, client: api.client(3) });
    api.faults.create.push({ instead: () => refusal(status, code) });
    const refused = await call("spicyapi_task_create", create);
    const error = json(texts(refused)[0]);
    assert.equal(error.code, code);
    assert.match(String(error.action), action);
    assert.equal(json(texts(refused)[1]).outcomeUnknown, undefined);
    assert.equal(api.requests.create, 1, `${String(code)} must not be retried`);
  }
});

void test("a content refusal passes its reason on, whatever the value", async (t) => {
  const api = new FakeApi();
  const call = await connect(t, api, autoApprove);
  for (const reason of ["minor_safety", "some_future_reason"]) {
    api.faults.create.push({ instead: () => refusal(400, 40001, { reason }) });
    assert.equal(json(texts(await call("spicyapi_task_create", create))[0]).reason, reason);
    api.task = { state: "failed", errorCode: "content_rejected", errorReason: reason };
    const record = task(await call("spicyapi_task_get", { taskId: "job_1" }));
    assert.equal(record.errorReason, reason);
    api.task = {};
  }
});

void test("errors while reading a task return its ID and never suggest creating it again", async (t) => {
  const api = new FakeApi();
  const call = await connect(t, api);
  for (const [tool, args] of [
    ["spicyapi_task_get", { taskId: "job_1" }],
    ["spicyapi_task_wait", { taskId: "job_1", timeoutSeconds: 1 }],
  ] as const) {
    for (const fault of [
      { after: lost },
      { instead: () => refusal(401, 401) },
      { instead: () => refusal(403, 40310) },
    ]) {
      api.faults.record.push(fault);
      const failed = await call(tool, args);
      assert.equal(failed.isError, true);
      // Newer SDK releases keep waiting through a lost answer and end in the wait timeout instead.
      const said = texts(failed).join("\n");
      assert.match(said, /job_1/);
      assert.match(said, /never create (it again|a new task)/);
    }
  }
});

void test("a failed price request keeps the key of the create it was made for", async (t) => {
  const api = new FakeApi();
  const call = await connect(t, api, autoApprove);
  api.faults.create.push({ after: lost });
  await call("spicyapi_task_create", create);
  api.faults.quote.push({ instead: () => refusal(503, 503) });
  const failed = await call("spicyapi_task_create", create);
  assert.equal(json(texts(failed)[1]).idempotencyKey, api.keys[0]);
  assert.equal(task(await call("spicyapi_task_create", create)).taskId, "job_1");
  assert.equal(api.creates, 1);
});

void test("a later refusal does not settle what an earlier call may have created", async (t) => {
  const refusals: [number, number][] = [
    [400, 40001],
    [401, 401],
    [402, 40201],
    [403, 40310],
    [429, 429],
    [429, 42901],
  ];
  for (const newerSdk of [false, true]) {
    for (const flow of [autoApprove, { onPrompt: () => undefined }]) {
      for (const named of [false, true]) {
        for (const [status, code] of refusals) {
          const label = JSON.stringify({ newerSdk, flow, named, code });
          const api = new FakeApi();
          const client = newerSdk ? new NewerSdkClient(api.clientOptions()) : api.client();
          const call = await connect(t, api, { ...flow, client });
          api.faults.create.push({ after: lost }, { instead: () => refusal(status, code) });
          await call("spicyapi_task_create", create);

          const args = named ? { ...create, idempotencyKey: api.keys[0] } : create;
          const refused = json(texts(await call("spicyapi_task_create", args))[1]);
          assert.equal(refused.idempotencyKey, api.keys[0], label);
          assert.equal(refused.outcomeUnknown, true, label);
          assert.match(String(refused.recovery), /may already exist and be billed/, label);
          assert.match(String(refused.recovery), /Never use a new idempotencyKey/, label);

          const found = task(await call("spicyapi_task_create", create));
          assert.equal(found.taskId, "job_1", label);
          assert.match(String(found.notice), /charged once/, label);
          assert.equal(api.creates, 1, label);
        }
      }
    }
  }
});

void test("the same holds when the refused call was confirmed with a token", async (t) => {
  const api = new FakeApi();
  const call = await connect(t, api, { client: new NewerSdkClient(api.clientOptions()) });
  const confirmed = async () => {
    const offered = json(texts(await call("spicyapi_task_create", create))[0]);
    return call("spicyapi_task_create", {
      ...create,
      confirmation_token: offered.confirmation_token,
    });
  };
  api.faults.create.push({ after: lost }, { instead: () => refusal(402, 40201) });
  await confirmed();
  assert.equal(json(texts(await confirmed())[1]).outcomeUnknown, true);
  assert.equal(task(await confirmed()).taskId, "job_1");
  assert.equal(api.creates, 1);
});

void test("a key named by the caller is kept after a refusal, for it may be from before a restart", async (t) => {
  const api = new FakeApi();
  const client = new NewerSdkClient(api.clientOptions());
  const before = await connect(t, api, { ...autoApprove, client });
  api.faults.create.push({ after: lost }, { instead: () => refusal(401, 401) });
  await before("spicyapi_task_create", create);
  const after = await connect(t, api, { ...autoApprove, client });
  await after("spicyapi_task_create", { ...create, idempotencyKey: api.keys[0] });
  assert.equal(task(await after("spicyapi_task_create", create)).taskId, "job_1");
  assert.equal(api.creates, 1);
});

void test("two identical calls at once do not share the key of a lost answer", async (t) => {
  const api = new FakeApi();
  const call = await connect(t, api, autoApprove);
  api.faults.create.push({ after: lost });
  await call("spicyapi_task_create", create);
  const both = await Promise.all([
    call("spicyapi_task_create", create),
    call("spicyapi_task_create", create),
  ]);
  const [found, fresh] = both
    .map(task)
    .sort((one, other) => String(one.taskId).localeCompare(String(other.taskId)));
  assert.deepEqual([found?.taskId, fresh?.taskId], ["job_1", "job_2"]);
  assert.match(String(found?.notice), /charged once/);
  assert.equal(fresh?.notice, undefined);
  assert.equal(api.creates, 2);
});

void test("two confirmations of one lost request both say that they lead to the same task", async (t) => {
  const api = new FakeApi();
  const call = await connect(t, api);
  const offer = async () => json(texts(await call("spicyapi_task_create", create))[0]);
  const confirm = ({ confirmation_token }: Record<string, unknown>) =>
    call("spicyapi_task_create", { ...create, confirmation_token });
  api.faults.create.push({ after: lost });
  await confirm(await offer());
  const offers = [await offer(), await offer()];
  for (const offered of offers) assert.match(String(offered.notice), /without a second charge/);
  for (const offered of offers) {
    const found = task(await confirm(offered));
    assert.equal(found.taskId, "job_1");
    assert.match(String(found.notice), /charged once/);
  }
  assert.equal(api.creates, 1);
});

void test("a lost request too old for its key is not sent again until the user decides", async (t) => {
  const hour = 60 * 60_000;
  const start = Date.parse("2027-01-02T10:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const api = new FakeApi();
  const call = await connect(t, api, autoApprove);
  api.faults.create.push({ after: lost }, { after: lost });
  await call("spicyapi_task_create", create);
  // Repeating the request under its key does not make SpicyAPI keep the key for longer.
  t.mock.timers.setTime(start + 22 * hour);
  await call("spicyapi_task_create", create);
  assert.deepEqual(api.keys, [api.keys[0], api.keys[0]]);

  t.mock.timers.setTime(start + 23 * hour);
  let newKey: unknown;
  for (const args of [create, create, { ...create, idempotencyKey: api.keys[0] }]) {
    const stopped = await call("spicyapi_task_create", args);
    assert.equal(stopped.isError, true);
    assert.match(texts(stopped)[0] ?? "", /2027-01-02T10:00:00.000Z.*Nothing was sent or charged/);
    const details = json(texts(stopped)[1]);
    assert.equal(details.outcomeUnknown, true);
    assert.equal(details.expiredIdempotencyKey, api.keys[0]);
    assert.match(String(details.recovery), /spicyapi_tasks_list.*Only if the user then wants/);
    newKey = details.newIdempotencyKey;
    assert.ok(String(details.recovery).includes(String(newKey)));
  }
  // A new key that never got as far as a task leaves the question open.
  api.faults.quote.push({ instead: () => refusal(400, 40001) });
  await call("spicyapi_task_create", { ...create, idempotencyKey: newKey });
  assert.equal((await call("spicyapi_task_create", create)).isError, true);
  assert.equal(api.requests.create, 2);

  const decided = task(await call("spicyapi_task_create", { ...create, idempotencyKey: newKey }));
  assert.equal(decided.taskId, "job_2");
  assert.equal(decided.notice, undefined);
  assert.equal(task(await call("spicyapi_task_create", create)).taskId, "job_3");
});

void test("a request that was only refused is free to start over the next day", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  const api = new FakeApi();
  const call = await connect(t, api, autoApprove);
  api.faults.create.push({ instead: () => refusal(402, 40201) });
  await call("spicyapi_task_create", create);
  t.mock.timers.setTime(24 * 60 * 60_000);
  assert.equal(task(await call("spicyapi_task_create", create)).taskId, "job_1");
  assert.notEqual(api.keys[0], api.keys[1]);
});

void test("a key in use elsewhere leads back to the earlier API key before a new one is used", async (t) => {
  const api = new FakeApi();
  const call = await connect(t, api, autoApprove);
  api.faults.create.push({ instead: () => refusal(409, 409) });
  const taken = await call("spicyapi_task_create", { ...create, idempotencyKey: "from-before" });
  const recovery = String(json(texts(taken)[1]).recovery);
  assert.match(recovery, /switch back to the earlier API key and repeat the call unchanged/);
  assert.match(recovery, /console\/logs/);
  assert.match(recovery, /new idempotencyKey only once it is clear/);
});

void test("a task that cannot be retried is not explained as an idempotency key in use", async (t) => {
  const api = new FakeApi();
  const call = await connect(t, api, { onPrompt: () => undefined });
  const retry = { taskId: "job_running" };
  api.faults.retry.push({ instead: () => refusal(409, 409) });
  const refused = json(texts(await call("spicyapi_task_retry", retry))[1]);
  assert.equal(refused.outcomeUnknown, undefined);
  assert.match(String(refused.recovery), /^This call created nothing\. .* has not finished/);
  assert.doesNotMatch(String(refused.recovery), /API key|already used/);

  // An earlier retry that got no answer stays within reach, whatever this refusal was about.
  api.faults.retry.push({ after: lost }, { instead: () => refusal(409, 409) });
  const first = json(texts(await call("spicyapi_task_retry", retry))[1]);
  const second = json(texts(await call("spicyapi_task_retry", retry))[1]);
  assert.equal(second.outcomeUnknown, true);
  assert.equal(second.idempotencyKey, first.idempotencyKey);
  assert.match(String(second.recovery), /may already exist and be billed\. Look for it/);
  assert.equal(task(await call("spicyapi_task_retry", retry)).taskId, "job_1");
  assert.equal(api.creates, 1);
});

void test("a JSON error from a gateway is not taken for a refusal by SpicyAPI", async (t) => {
  for (const body of [
    { code: 403, message: "Forbidden" },
    { code: 403, msg: "Forbidden" },
    { code: 403, msg: "", request_id: "req_1" },
    { code: 409, message: "Conflict" },
  ]) {
    for (const newerSdk of [false, true]) {
      const label = JSON.stringify({ newerSdk, body });
      const api = new FakeApi();
      const client = newerSdk ? new NewerSdkClient(api.clientOptions()) : api.client();
      const call = await connect(t, api, { ...autoApprove, client });
      // The request went through; only its answer was replaced on the way back.
      api.faults.create.push({ after: () => Response.json(body, { status: body.code }) });
      const failed = await call("spicyapi_task_create", create);
      assert.equal(json(texts(failed)[1]).outcomeUnknown, true, label);
      assert.match(
        String(json(texts(failed)[0]).action),
        /did not come from SpicyAPI itself/,
        label,
      );
      assert.doesNotMatch(texts(failed).join(), /lacks the permission|already used/, label);
      assert.equal(task(await call("spicyapi_task_create", create)).taskId, "job_1", label);
      assert.equal(api.creates, 1, label);
    }
  }
});

void test("advice in terms of SDK methods does not reach the model", async (t) => {
  const api = new FakeApi();
  const call = await connect(t, api, {
    ...autoApprove,
    client: new NewerSdkClient(api.clientOptions()),
  });
  api.faults.create.push({ after: lost });
  const failed = await call("spicyapi_task_create", create);
  assert.match(texts(failed)[0] ?? "", /network request failed/);
  assert.doesNotMatch(texts(failed)[0] ?? "", /already have been created|idempotencyKey/);
  assert.match(String(json(texts(failed)[1]).recovery), /Call this tool again/);

  assert.equal(
    withoutSdkAdvice(
      'response was cut off. Task job_1 was created and is billed normally. Call waitForTask("job_1") to get its result; do not submit it again.',
    ),
    "response was cut off.",
  );
  assert.equal(withoutSdkAdvice("the model is unavailable"), "the model is unavailable");
});

void test("unresolved keys rotate, are held by one call at a time, and lapse after 23 hours", () => {
  let now = 0;
  const unanswered = new UnansweredRequests(() => now);
  const next = (): string | undefined => {
    const claim = unanswered.claim("request");
    if (claim === undefined || "lapsed" in claim) return undefined;
    unanswered.release(claim.key);
    return claim.key;
  };
  unanswered.remember("request", "a", { since: 0, open: true });
  unanswered.remember("request", "b", { since: 0, open: false });
  assert.deepEqual([next(), next(), next()], ["a", "b", "a"]);
  assert.deepEqual(unanswered.claim("request"), { key: "b" });
  unanswered.hold("b");
  unanswered.release("b");
  assert.deepEqual([next(), next()], ["a", "a"], "b still has one holder");
  unanswered.release("b");
  assert.equal(next(), "b");
  assert.equal(unanswered.claim("another request"), undefined);

  now = 22 * 60 * 60_000;
  unanswered.remember("request", "a", { since: now, open: false });
  assert.equal(unanswered.isOpen("request", "a"), true, "a refusal settles nothing");
  now = 23 * 60 * 60_000;
  assert.deepEqual(unanswered.claim("request"), { lapsed: { key: "a", since: 0 } });
  assert.equal(unanswered.has("request", "b"), false, "nothing is known to be open under b");
  unanswered.dismissLapsed("request");
  assert.equal(unanswered.claim("request"), undefined);
});
