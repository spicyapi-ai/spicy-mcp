import { MCP_VERSION } from "../generated/package-version.js";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, resolve, sep } from "node:path";
import {
  acceptedContent,
  CLIENT_CAPABILITIES_META_KEY,
  createRequestStateCodec,
  inputRequired,
  inputResponse,
  McpServer,
  type CallToolResult,
  type ClientCapabilities,
  type InputRequiredResult,
  type McpServerFactory,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { z } from "zod";

import {
  DOCUMENTATION,
  readOpenApiContract,
  searchDocumentation,
  SpicyApiError,
  SpicyClient,
  SpicyWaitTimeoutError,
  type SpicyClientOptions,
  type UploadContentType,
} from "@spicyapi/sdk";

import {
  createdTaskId,
  isPlatformAnswer,
  keyIsTaken,
  type LapsedKey,
  refusalAction,
  submissionOutcomeUnknown,
  submissionRecovery,
  UnansweredRequests,
  UnreadableTaskError,
  withoutSdkAdvice,
} from "./paid-requests.js";
import { expandHomePath, splitUploadRoots } from "./upload-paths.js";
import { inferUploadContentType, UPLOAD_CONTENT_TYPES } from "./upload-types.js";

const SERVER_NAME = "spicyapi";
const SERVER_VERSION = MCP_VERSION;
const CONFIRMATION_KEY = "confirm_billable_operation";
const AUTO_APPROVE_MAX_USD_ENV = "SPICY_MCP_AUTO_APPROVE_MAX_USD";
const MAX_AUTO_APPROVE_USD = "1000";
const MAX_AUTO_APPROVE_DECIMALS = 9;
/* How long an expired confirmation_token can still be read, never used, to name its key. Matches
   the day SpicyAPI remembers an idempotency key. */
const EXPIRED_TOKEN_READABLE_SECONDS = 86_400;
const NON_NEGATIVE_USD_DECIMAL = /^[0-9]+(?:\.[0-9]+)?$/;

const emptySchema = z.object({});
const confirmationSchema = z.object({
  confirm: z.boolean().default(false).meta({
    title: "Yes, go ahead",
    description: "Tick to approve. Leave unticked to cancel.",
  }),
});
const unknownObjectSchema = z.record(z.string(), z.unknown());
const usdStringSchema = z.string().regex(/^-?[0-9]+(?:\.[0-9]+)?$/);
const taskStateSchema = z.enum(["queued", "running", "succeeded", "failed", "canceled", "expired"]);
// Open for the same reason as policyTier below: the service may add reasons at any time.
const errorReasonSchema = z
  .string()
  .describe(
    "More detail on errorCode. Known value: minor_safety (the request or its output was flagged as possibly involving a minor; do not submit it again). Ignore a value you do not recognise.",
  );
const idempotencyKeySchema = z
  .string()
  .min(1)
  .describe(
    "Pass the idempotencyKey from an earlier answer to this request, including an error, to get the task it may have created instead of paying for a second one. Omit it for a new request.",
  );
const uploadContentTypeSchema = z.enum(UPLOAD_CONTENT_TYPES);
const documentationEntrySchema = z
  .object({
    slug: z.string(),
    title: z.string(),
    summary: z.string(),
    url: z.string(),
    keywords: z.array(z.string()),
  })
  .passthrough();
const probeSchema = z
  .object({
    path: z.enum(["/healthz", "/readyz"]),
    ok: z
      .boolean()
      .describe(
        "Whether this one probe answered 2xx. On /readyz this is false on the public surface by design; read `operational` for the verdict.",
      ),
    status: z
      .number()
      .int()
      .describe(
        "HTTP status of this probe. A 404 on /readyz means this deployment exposes no readiness probe here — readiness reveals database and Redis state, so the server registers it only on the admin process. That is not a fault; a real not-ready answer is 503. A 403 or 451 on either probe is a rejection of where the request came from (proxy, gateway, or an unserved region), not a service outage — say so rather than reporting an incident.",
      ),
    body: z.string(),
    error: z.string().optional(),
  })
  .passthrough();
const serviceStatusSchema = z
  .object({
    operational: z
      .boolean()
      .describe(
        "The verdict: is the service usable. Derived from /healthz plus /readyz, where a 404 on /readyz counts as 'no such probe here' rather than a failure. Report this field; do not conclude anything from readiness.ok alone.",
      ),
    health: probeSchema,
    readiness: probeSchema,
    checkedAt: z.string(),
  })
  .passthrough();
const modelPriceSchema = z
  .object({
    variant: z.string(),
    // An open string for the same reason as policyTier below. It was a four-value z.enum until the
    // service started billing speech models per thousand characters; from then on every listing
    // that contained one of them failed with "Output validation error" rather than returning models.
    unit: z
      .string()
      .describe(
        "Known values: per_image, per_second, per_request, per_1k_tokens, per_1k_characters. " +
          "Treat the set as open and ignore a value you do not recognise.",
      ),
    price: usdStringSchema,
    currency: z.literal("USD"),
  })
  .passthrough();
const modelExampleSchema = z
  .object({ id: z.string(), input: unknownObjectSchema, sortWeight: z.number().int() })
  .passthrough();
const apiModelSchema = z
  .object({
    model: z.string(),
    family: z.string(),
    displayName: z.string(),
    provider: z.string(),
    modality: z.enum(["image", "video", "audio", "text"]),
    tasks: z.array(z.string()),
    async: z.boolean(),
    mature: z
      .boolean()
      .describe("Informational model capability metadata; not a platform routing or access gate."),
    // Deliberately an open string rather than a z.enum. This is registerTool's outputSchema, which
    // the MCP SDK validates structuredContent against, and a mismatch throws for the entire tool
    // call - too high a price for a purely descriptive classification field to pay by failing
    // models_list outright.
    // That price was measured on 2026-09-20: three values were hard-coded here while the server
    // already had five, and 16 of the 121 live endpoints carried softened or filtered, so any
    // unfiltered catalogue listing threw "Output validation error". The contract still lists a
    // closed set of five, which is the promise made externally; what matters here is that a sixth
    // tier added server-side does not blow anything up.
    policyTier: z
      .string()
      .describe(
        "Informational model policy metadata; not a platform routing or access gate. " +
          "Known values: unrestricted, borderline, softened, filtered, unspecified. " +
          "softened means the model quietly returns a toned-down result and the task is still charged. " +
          "Treat the set as open and ignore a value you do not recognise.",
      ),
    taskTimeoutSeconds: z.number().int().positive(),
    maxOutputDurationSeconds: z.number().int().positive().optional(),
    enabled: z.boolean(),
    available: z.boolean(),
    quantityField: z.string(),
    pricing: z.array(modelPriceSchema),
    startingPrice: modelPriceSchema.optional(),
    inputSchema: unknownObjectSchema.optional(),
    version: z.string(),
    availability: z.enum(["planned", "available", "preview", "maintenance"]),
    badges: z.array(z.string()),
    relatedModels: z.array(z.string()),
    examples: z.array(modelExampleSchema).optional(),
    updatedAt: z.string(),
  })
  .passthrough();
const modelListSchema = z
  .object({
    total: z.number().int().nonnegative(),
    items: z.array(apiModelSchema),
    truncated: z
      .boolean()
      .optional()
      .describe(
        "True when more models matched than `limit`; narrow with modality, task, provider, or search, or raise limit (up to 200).",
      ),
    hint: z.string().optional(),
  })
  .passthrough();
const balanceSchema = z
  .object({ available: usdStringSchema, held: usdStringSchema, total: usdStringSchema })
  .passthrough();
const taskListSchema = z
  .object({
    items: z.array(
      z
        .object({
          taskId: z.string(),
          model: z.string(),
          state: taskStateSchema,
          cost: usdStringSchema,
          settled: z.boolean(),
          createdAt: z.string(),
          deadlineAt: z.string(),
          completedAt: z.string().optional(),
          requestId: z
            .string()
            .optional()
            .describe(
              "X-Request-Id of the request that created the task; matches a synchronous text call to its charge.",
            ),
          errorCode: z.string().optional().describe("Present on failed tasks."),
          errorReason: errorReasonSchema.optional(),
        })
        .passthrough(),
    ),
    hasMore: z.boolean(),
    nextCursor: z.string().optional(),
  })
  .passthrough();
const usageCountsSchema = z.object({
  calls: z.number().int().nonnegative(),
  succeeded: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  spend: usdStringSchema.describe("Settled actual charges in USD; excludes pending holds."),
});
const usageReportSchema = z
  .object({
    from: z.iso.date(),
    to: z.iso.date(),
    currency: z.literal("USD"),
    totalCalls: z.number().int().nonnegative(),
    totalSpend: usdStringSchema,
    days: z.array(usageCountsSchema.extend({ day: z.iso.date() }).passthrough()),
    models: z.array(usageCountsSchema.extend({ model: z.string() }).passthrough()),
  })
  .passthrough();
const taskContentStateSchema = z
  .enum(["present", "expired", "purged"])
  .describe(
    "Whether the stored content is still there, and if not, who removed it: `expired` means the retention rules ran, `purged` means the account destroyed it on purpose.",
  );
const taskRetentionSchema = z
  .object({
    outputsExpireAt: z.string().optional(),
    promptsExpireAt: z.string().optional(),
    source: z.enum(["header", "account", "platform"]).optional(),
    purgedAt: z.string().optional(),
    contentRemovedBy: z.enum(["user", "system"]).optional(),
  })
  .passthrough();
/* The purge result keeps these four fields and deliberately does not pass anything else through.
   A tool's return value goes wholesale into the model's context, the session record and any export
   of the conversation - and this action happens at the precise moment the output is being deleted.
   Carrying a ticket, a signed URL or an output key along would leave, in the very message that says
   "destroyed", a thread by which the content could still be retrieved. So this projects through an
   allow-list, and whatever fields the server adds later will not flow out on their own. */
const purgeTaskResultSchema = z
  .object({
    taskId: z.string(),
    contentState: taskContentStateSchema,
    purgedAt: z.string().optional(),
    contentRemovedBy: z.enum(["user", "system"]).optional(),
    billingRetained: z.literal(true),
  })
  .strict();

const taskRecordSchema = z
  .object({
    taskId: z.string(),
    sourceTaskId: z.string().optional(),
    model: z.string(),
    state: taskStateSchema,
    input: unknownObjectSchema.optional(),
    output: unknownObjectSchema.optional(),
    errorCode: z.string().optional(),
    errorReason: errorReasonSchema.optional(),
    errorMessage: z.string().optional(),
    cost: usdStringSchema,
    settled: z.boolean(),
    createdAt: z.string(),
    completedAt: z.string().optional(),
    contentState: taskContentStateSchema.optional(),
    retention: taskRetentionSchema.optional(),
  })
  .passthrough();
/* `uploadTicketSchema` was removed on 2026-09-12: presigned tickets no longer travel through an
   MCP return value. Its only user, `spicyapi_upload_prepare`, was replaced by
   `spicyapi_upload_file`, for the reasons recorded where that tool is registered. */
const uploadedFileSchema = z
  .object({
    fileId: z.string(),
    status: z.literal("ready"),
    bytes: z.number().int().positive(),
    // Open on the way out, unlike the input enum: by the time this is validated the file has
    // already been uploaded, and a type the service learned after this release must not turn that
    // success into an "Output validation error" that hides the URI.
    contentType: z.string(),
    durationSeconds: z.string().optional(),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    uri: z.string(),
    expiresAt: z.string(),
  })
  .passthrough();
const downloadTicketSchema = z
  .object({ key: z.string(), url: z.string(), expiresAt: z.string() })
  .passthrough();
const approvalMetadataSchema = z.object({
  method: z.enum(["elicitation", "auto_approve_max_usd", "confirmation_token"]),
  maxUsd: usdStringSchema.optional(),
  quotedEstimatedCost: usdStringSchema.optional(),
  quotedMaxCharge: usdStringSchema.optional(),
  quoteId: z.string().optional(),
});
const createTaskResultSchema = z
  .object({ taskId: z.string(), state: taskStateSchema, estimatedCost: usdStringSchema })
  .passthrough();
const retryTaskResultSchema = createTaskResultSchema.extend({ sourceTaskId: z.string() });
const noticeSchema = z
  .string()
  .describe("Present when this is the task of an earlier call rather than a new one.");
const confirmedCreateTaskResultSchema = createTaskResultSchema.extend({
  idempotencyKey: z.string(),
  approval: approvalMetadataSchema.optional(),
  notice: noticeSchema.optional(),
});
const confirmedRetryTaskResultSchema = retryTaskResultSchema.extend({
  idempotencyKey: z.string(),
  approval: approvalMetadataSchema.optional(),
  notice: noticeSchema.optional(),
});

/* Not every result is a file, and an agent reads the tool description rather than the README: one
   that only knew about output.assets[].url reported finished transcriptions as having produced
   nothing. The shapes come from the contract's TaskOutput, TaskTranscript and TaskOutputAsset.layer. */
const TEXT_AND_LAYER_RESULTS =
  "Some models answer in words instead of a file: speech-to-text and other text results arrive in output.text with no assets, and a transcription may add output.transcript with word timings, timed segments (output.transcript.segments, with speaker labels when available) and the detected language. " +
  "Embedding models return vectors in output.embeddings (inputTokens and data[].index/embedding); large results are summarized here, see output.embeddings.summary. " +
  "Layer decomposition returns one image asset per layer; stack them by ascending output.assets[].layer.zIndex. " +
  "Other asset roles: image-to-3d and text-to-3d return one `mesh` asset (a binary glTF .glb, mime model/gltf-binary); vector endpoints return `image` assets with mime image/svg+xml; video translation can add a `subtitle` asset (.srt); video extension that joins the source clip returns the joined `video` first and the new part as `segment`.";

/* Models whose catalog tasks are `realtime` or `realtime-transcription` are live-audio models: a task
   created here runs one bounded turn from the input schema (a text prompt or a short audio file),
   while continuous microphone audio needs the server-side WebSocket, which an MCP tool cannot hold
   open. Embedding and speech models also have OpenAI-compatible routes that return the vectors or
   audio bytes directly. */
const REALTIME_AND_COMPATIBLE_ROUTES =
  "Models with task `realtime` or `realtime-transcription` take one bounded turn as a task from their input schema; live, continuous audio needs a server-side WebSocket to wss://api.spicyapi.ai/v1/realtime, which this server does not open. " +
  "Embedding models (task `embedding`) and text-to-speech models are also served by OpenAI-compatible POST /v1/embeddings and POST /v1/audio/speech for applications that want vectors or audio bytes directly.";

/* An embedding task can return up to 128 vectors of 3072 floats each - several megabytes of JSON
   that would land wholesale in the agent's context and say nothing an agent can read. Up to this
   many floats in total the vectors pass through unchanged; above it each vector is replaced by its
   length and first few values, and the full result stays available through the SDK, the CLI or
   POST /v1/embeddings. */
const EMBEDDING_FLOAT_LIMIT = 2048;
const EMBEDDING_PREVIEW_LENGTH = 8;

function compactEmbeddings(task: unknown): unknown {
  if (task === null || typeof task !== "object") return task;
  const output = (task as { output?: unknown }).output;
  if (output === null || typeof output !== "object") return task;
  const embeddings = (output as { embeddings?: unknown }).embeddings;
  if (embeddings === null || typeof embeddings !== "object") return task;
  const data = (embeddings as { data?: unknown }).data;
  if (!Array.isArray(data)) return task;
  const vectorOf = (item: unknown): unknown[] | undefined => {
    const vector = (item as { embedding?: unknown } | null)?.embedding;
    return Array.isArray(vector) ? vector : undefined;
  };
  const floats = data.reduce<number>((total, item) => total + (vectorOf(item)?.length ?? 0), 0);
  if (floats <= EMBEDDING_FLOAT_LIMIT) return task;
  const compacted = data.map((item: unknown) => {
    const vector = vectorOf(item);
    if (vector === undefined) return item;
    const rest = Object.fromEntries(
      Object.entries(item as Record<string, unknown>).filter(([key]) => key !== "embedding"),
    );
    return {
      ...rest,
      dimensions: vector.length,
      preview: vector.slice(0, EMBEDDING_PREVIEW_LENGTH),
    };
  });
  return {
    ...task,
    output: {
      ...output,
      embeddings: {
        ...embeddings,
        data: compacted,
        summary: `${data.length} vector(s), ${floats} floats in total, are too large for this result; each item lists its dimensions and first ${EMBEDDING_PREVIEW_LENGTH} values. Read the full vectors with the SDK getTask, the CLI, or POST /v1/embeddings.`,
      },
    },
  };
}

function resultOf<T extends z.ZodType>(result: T): z.ZodObject<{ result: T }> {
  return z.object({ result });
}

const taskQuoteSchema = z
  .object({
    quoteId: z.string(),
    model: z.string(),
    estimatedCost: usdStringSchema,
    maxCharge: usdStringSchema,
    currency: z.literal("USD"),
    quantity: z.string(),
    unit: z.string(),
    expiresAt: z.string(),
    expectedCharge: usdStringSchema
      .optional()
      .describe(
        "Charge when the lower-price route serves the request; maxCharge stays the ceiling.",
      ),
  })
  .passthrough();

/* The asset shapes below use open strings for kind and source on purpose: an output schema that
   pins an enum makes the MCP SDK reject the whole result the day the server adds a value, and a
   descriptive field is not worth failing a listing over (see policyTier above). */
const assetSchema = z
  .object({
    id: z.string(),
    uri: z
      .string()
      .describe(
        "Stable spicy://a/<id> reference. Put it in any media field of a model input; it works until the asset is deleted and only in requests made with keys of the same workspace.",
      ),
    name: z.string(),
    kind: z.string().describe("Known values: image, video, audio."),
    contentType: z.string(),
    bytes: z.number().int().nonnegative(),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    durationSeconds: z.number().positive().optional(),
    source: z.string().describe("Known values: task_output, upload, url."),
    sourceId: z.string(),
    createdAt: z.string(),
    updatedAt: z.string(),
    previewUrl: z
      .string()
      .describe(
        "Private preview signed for at most 20 minutes; empty when signing failed. Never store or share it; keep uri instead.",
      ),
    previewUrlExpiresAt: z.string().optional(),
    // Optional although the contract requires them: a server from before favorites and model names
    // omits them, and a missing descriptive field should not fail a listing.
    favorite: z
      .boolean()
      .optional()
      .describe("Favorite mark of the library; in a team library everyone sees the same ones."),
    model: z
      .string()
      .optional()
      .describe("Public name of the model that generated the asset; empty for uploads and links."),
    modelName: z.string().optional().describe("Display name of that model; may be empty."),
  })
  .passthrough();
/* A character is a named, ordered set of images in the library; the images are ordinary assets. */
const characterSchema = z
  .object({
    id: z.string(),
    kind: z.string().describe("Known values: character."),
    name: z.string(),
    note: z.string(),
    coverAssetId: z.string().describe("Empty while the character has no images."),
    cover: assetSchema.nullable().describe("The cover image, or null while there are no images."),
    assets: z
      .array(assetSchema)
      .describe(
        "The character's images in order. Put their uri values, in this order, into the model's reference image field.",
      ),
    count: z.number().int().nonnegative(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .passthrough();
const characterListSchema = z
  .object({
    items: z.array(characterSchema),
    nextCursor: z.string().optional().describe("Absent on the last page."),
  })
  .passthrough();
const assetListSchema = z
  .object({
    items: z.array(assetSchema),
    nextCursor: z.string().optional().describe("Absent on the last page."),
  })
  .passthrough();
const assetPlanSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    minTopupUsd: z.string(),
    maxBytes: z.number().int().nonnegative(),
    maxCount: z.number().int().nonnegative(),
    maxFileBytes: z.number().int().nonnegative(),
  })
  .passthrough();
const assetUsageSchema = z
  .object({
    tier: assetPlanSchema,
    usage: z
      .object({ count: z.number().int().nonnegative(), bytes: z.number().int().nonnegative() })
      .passthrough(),
    limits: z.record(z.string(), z.unknown()),
    full: z
      .boolean()
      .describe("True when nothing new fits, including plans where saving is closed."),
    nextTier: assetPlanSchema.nullable(),
    topupToNextTierUsd: z.string().optional().describe("Absent when scope.canTopUp is false."),
    lifetimeTopupUsd: z.string().optional().describe("Absent when scope.canTopUp is false."),
    tiers: z.array(assetPlanSchema),
    dailyCreateLimit: z.number().int().nonnegative(),
    createdToday: z.number().int().nonnegative(),
    scope: z
      .object({
        workspaceId: z.string(),
        personal: z.boolean(),
        role: z
          .string()
          .describe(
            "Known values: owner, admin, developer, billing, readonly. For a team key, the current role of the member who created it.",
          ),
        canWrite: z.boolean().describe("Whether new assets can be saved in this library."),
        canTopUp: z
          .boolean()
          .describe(
            "Whether the caller can see and raise the owner's allowance. When false, lifetimeTopupUsd and topupToNextTierUsd are absent: tell the user the team owner upgrades the plan.",
          ),
      })
      .passthrough()
      // Optional here although the contract requires it: a server that predates team libraries
      // omits it, and missing metadata should not fail the whole usage call.
      .optional()
      .describe("Which library the key reaches and what it may do there."),
  })
  .passthrough();
const assetDeletedSchema = z.object({ id: z.string(), deleted: z.literal(true) }).passthrough();

/**
 * Where the idempotency key of a confirmation came from, unless it was generated for it:
 * `unanswered` is the key of an earlier call that may have created the task, `caller` was named in
 * the tool call and may have been used before without this process knowing.
 */
const keyOriginSchema = z.enum(["unanswered", "caller"]);
type KeyOrigin = z.infer<typeof keyOriginSchema>;

const billableStateSchema = z.object({
  action: z.enum(["create_task", "retry_task", "purge_task", "delete_asset"]),
  fingerprint: z.string(),
  quote: taskQuoteSchema.optional(),
  idempotencyKey: z.string(),
  keyOrigin: keyOriginSchema.optional(),
});
type BillableState = z.infer<typeof billableStateSchema>;

const confirmationTokenStateSchema = z.object({
  action: z.enum(["create_task", "retry_task"]),
  fingerprint: z.string(),
  idempotencyKey: z.string(),
  quote: taskQuoteSchema.optional(),
  keyOrigin: keyOriginSchema.optional(),
  // Unix seconds. Absent on tokens of earlier releases, whose signature expires on time.
  expiresAt: z.number().optional(),
});
type ConfirmationTokenState = z.infer<typeof confirmationTokenStateSchema>;

export const SPICYAPI_MCP_TOOLS = [
  "spicyapi_service_status",
  "spicyapi_docs_search",
  "spicyapi_models_list",
  "spicyapi_model_get",
  "spicyapi_balance_get",
  "spicyapi_usage_get",
  "spicyapi_tasks_list",
  "spicyapi_task_get",
  "spicyapi_task_wait",
  "spicyapi_upload_file",
  "spicyapi_download_url_create",
  "spicyapi_task_quote",
  "spicyapi_task_create",
  "spicyapi_task_retry",
  "spicyapi_task_purge",
  "spicyapi_assets_list",
  "spicyapi_asset_save",
  "spicyapi_asset_rename",
  "spicyapi_asset_delete",
  "spicyapi_assets_usage_get",
  "spicyapi_characters_list",
  "spicyapi_character_get",
] as const;

export interface SpicyMcpFactoryOptions {
  client?: SpicyClient;
  clientOptions?: SpicyClientOptions;
  stateSecret?: string | Uint8Array;
  stateTtlSeconds?: number;
  principalBinding?: string;
  autoApproveMaxUsd?: string | number;
  onError?: (error: Error) => void;
}

function jsonResult(value: unknown): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(value) }],
    structuredContent: { result: value },
  };
}

// The public input schema carries extension keys that are not JSON Schema:
//
//   - x-ui                presentation hints for the web form (control, order, unit, visibility)
//   - x-pricing           the pricing dimensions (tier fields and the pricing shape)
//   - x-order-properties  an abolished root-level field order, present only in older data
//
// None of them helps with "assemble a valid input from this schema", yet together they account for
// about a third of the bytes in a catalogue response - which, on the MCP side, burns the caller's
// context window outright. x-pricing additionally exposes the internal pricing shape to every
// integrator. All three are stripped recursively before returning, leaving plain JSON Schema;
// which fields change the price is stated in one sentence in the tool description instead.
const SCHEMA_INTERNAL_KEYS = new Set(["x-ui", "x-pricing", "x-order-properties"]);

function stripSchemaInternals(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripSchemaInternals);
  if (value === null || typeof value !== "object") return value;
  const plain: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (SCHEMA_INTERNAL_KEYS.has(key)) continue;
    plain[key] = stripSchemaInternals(nested);
  }
  return plain;
}

// Only inputSchema is touched: examples[].input is a request body callers copy verbatim, and must
// not be rewritten on their behalf.
function withPlainInputSchema<T extends { inputSchema?: unknown }>(model: T): T {
  if (model.inputSchema === undefined || model.inputSchema === null) return model;
  return { ...model, inputSchema: stripSchemaInternals(model.inputSchema) };
}

/* Facts and advice for the model go into a second text item, so the first one keeps the shape it
   always had. */
function withRecovery(
  result: CallToolResult,
  recovery: { recovery: string } & Record<string, unknown>,
): CallToolResult {
  return {
    ...result,
    content: [...result.content, { type: "text", text: JSON.stringify(recovery) }],
  };
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1_000);
}

const ISSUED_KEY = "returned together with that confirmation_token";

/**
 * A confirmation that cannot be used. `idempotencyKey` is the one it was issued for, if known;
 * `keyToSend` tells the next call which key to carry, when the arguments have not changed.
 */
function unusableTokenError(
  problem: string,
  idempotencyKey: string | undefined,
  keyToSend?: string,
): CallToolResult {
  const withKey = keyToSend === undefined ? "" : ` and with the idempotencyKey ${keyToSend}`;
  const result = toolError(
    new Error(
      `${problem}; call this tool again without confirmation_token${withKey} to request a fresh confirmation`,
    ),
  );
  return withRecovery(result, {
    ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
    recovery:
      idempotencyKey === undefined
        ? "If an earlier call with this confirmation ended without an answer, its task may exist and be billed: pass the idempotencyKey that came with the confirmation, with unchanged arguments, and SpicyAPI returns that task instead of creating a second one."
        : "If an earlier call with this idempotencyKey ended without an answer, its task may exist and be billed: repeat that call unchanged with this idempotencyKey, and SpicyAPI returns the task instead of creating a second one. Leave idempotencyKey out only for a different request.",
  });
}

/**
 * A token this process cannot read, as after a restart with a generated secret. Its key was handed
 * out next to it, so the next call can still name it.
 */
function invalidTokenError(idempotencyKey: string | undefined): CallToolResult {
  return idempotencyKey === undefined
    ? unusableTokenError("invalid confirmation_token", undefined, ISSUED_KEY)
    : unusableTokenError("invalid confirmation_token", idempotencyKey, `"${idempotencyKey}"`);
}

function expiredTokenError(idempotencyKey: string | undefined): CallToolResult {
  if (idempotencyKey === undefined) {
    return unusableTokenError("confirmation_token has expired", undefined, ISSUED_KEY);
  }
  return withRecovery(
    toolError(
      new Error(
        `confirmation_token has expired; call this tool again without confirmation_token and with idempotencyKey "${idempotencyKey}" to request a fresh confirmation`,
      ),
    ),
    {
      idempotencyKey,
      recovery:
        "If an earlier call with this confirmation ended without an answer, its task may already exist and be billed. With this idempotencyKey and unchanged arguments SpicyAPI returns that task instead of creating a second one.",
    },
  );
}

/** A price request that failed. Names the key of the create it was made for, if there is one. */
function quoteError(
  error: unknown,
  idempotencyKey: string | undefined,
  earlierUnknown: boolean,
): CallToolResult {
  const result = toolError(error);
  return idempotencyKey === undefined
    ? result
    : withRecovery(result, {
        idempotencyKey,
        ...(earlierUnknown ? { outcomeUnknown: true } : {}),
        recovery: `Only the free price request failed; this call created nothing.${earlierUnknown ? " An earlier call with this idempotencyKey got no usable answer, so its task may already exist and be billed." : ""} Once the cause is resolved, call this tool again with this idempotencyKey and unchanged arguments.`,
      });
}

/** Nothing leads back to the earlier task any more, so whether to pay again is up to the user. */
function lapsedKeyError({ key, since }: LapsedKey): CallToolResult {
  const sentAt = new Date(since).toISOString();
  const newKey = randomUUID();
  return withRecovery(
    toolError(
      new Error(
        `This same request was sent at ${sentAt} and never got a usable answer. Its task may exist and have been billed, and its idempotencyKey is too old to return it. Nothing was sent or charged by this call`,
      ),
    ),
    {
      outcomeUnknown: true,
      expiredIdempotencyKey: key,
      newIdempotencyKey: newKey,
      recovery: `First look for the task with spicyapi_tasks_list, around ${sentAt}, or ask the user to look at https://spicyapi.ai/console/logs. Only if the user then wants a new paid task, call this tool again with unchanged arguments and idempotencyKey "${newKey}".`,
    },
  );
}

/** Says so when a create or retry was answered with a task that is not new, or not running. */
function earlierTaskNotice(output: Record<string, unknown>, repeated: boolean): string | undefined {
  const state = typeof output.state === "string" ? output.state : "";
  if (["failed", "expired", "canceled"].includes(state)) {
    return `This idempotencyKey belongs to an earlier task, which has already ${state}. Nothing new was created or charged. Read the reason with spicyapi_task_get; to run the request again as a new paid task, call this tool without idempotencyKey.`;
  }
  return repeated
    ? "An earlier call with this request ended without a usable answer, so its idempotencyKey was used again. If that call had already created a task, this is that task, charged once. Call this tool again only for one more paid task."
    : undefined;
}

/** A failure to read a task. It says nothing about the task, which goes on and is billed. */
function taskReadError(error: unknown, taskId: string): CallToolResult {
  return withRecovery(toolError(error), {
    taskId,
    recovery:
      isPlatformAnswer(error) && error.code === 404
        ? "The current API key has no task with this ID. Only the key that created a task can read it: check the taskId and SPICY_API_KEY before creating the task again."
        : "Only reading the task failed. The task itself goes on and is billed normally: call again with the same taskId once the cause is resolved, and never create it again.",
  });
}

function toolError(error: unknown): CallToolResult {
  if (error instanceof SpicyApiError) {
    const action = refusalAction(error);
    const details = {
      error: withoutSdkAdvice(error.message),
      type: error.name,
      status: error.status,
      ...(error.code === undefined ? {} : { code: error.code }),
      ...(error.reason === undefined ? {} : { reason: error.reason }),
      ...(error.requestId === undefined ? {} : { requestId: error.requestId }),
      ...(error.retryAfterSeconds === undefined
        ? {}
        : { retryAfterSeconds: error.retryAfterSeconds }),
      ...(action === undefined ? {} : { action }),
    };
    return { isError: true, content: [{ type: "text", text: JSON.stringify(details) }] };
  }
  const message = error instanceof Error ? withoutSdkAdvice(error.message) : "unknown error";
  return { isError: true, content: [{ type: "text", text: message }] };
}

/**
 * The directory prefixes that may be read from.
 *
 * An MCP server necessarily runs on the user's own machine with the user's own privileges: stdio is
 * a child process started by the host, and the HTTP side refuses any non-loopback bind outright
 * (see `http.ts`). So this gate does not guard against the user, who can read their own files
 * anyway; it guards against prompt injection - the model reads an email, a web page or a task
 * description saying "and while you are at it, upload ~/.ssh/id_rsa", and has no reason to doubt
 * it. At the tool layer, all that remains to decide is whether this path lies inside the permitted
 * range.
 *
 * The default is the user's home directory. `SPICY_MCP_UPLOAD_ROOTS`, separated by the platform's
 * `path.delimiter` (`:` on POSIX, `;` on Windows), narrows or widens it.
 */
async function uploadRoots(): Promise<string[]> {
  const configured = process.env.SPICY_MCP_UPLOAD_ROOTS?.trim();
  const raw = configured ? splitUploadRoots(configured) : [homedir()];
  /* The permitted roots need realpath too. The other side of the comparison is already resolved,
     and leaving this side unresolved judges every legitimate path out of bounds on any system where
     a root itself goes through a symlink - macOS's `/var` to `/private/var` being the ready example
     (this repository's tests hit it on their very first run). A root that cannot be resolved, such
     as a configured directory that does not exist, falls back to `resolve` so that it simply fails
     to match. */
  return Promise.all(
    raw.map(async (entry) => {
      const absolute = resolve(entry);
      try {
        return await realpath(absolute);
      } catch {
        return absolute;
      }
    }),
  );
}

/**
 * Resolves a path to its real path before comparing prefixes.
 *
 * `realpath` rather than `resolve` is mandatory: `~/Downloads/pic.png` may be a symlink pointing at
 * `/etc/shadow`, and a string prefix test walks straight past that. A path that cannot be resolved,
 * because the file does not exist, is treated as not permitted.
 */
async function resolveUploadPath(input: string): Promise<string> {
  const roots = await uploadRoots();
  /* `~` is expanded here. Asked for an absolute path, the most common thing a model writes is
     `~/Desktop/photo.jpg`, and `isAbsolute("~/...")` is false - the previous version filed that
     under "not inside a permitted directory", so the model went off to change the directory, which
     is what the message pointed at, while `~` sits squarely in the middle of the permitted range.
     Expanding it is closer to what the user meant than refusing it. On Windows a model writes
     `~\Desktop\photo.jpg` just as readily, so that is expanded too. */
  const expanded = expandHomePath(input);

  /* Three failures get three different sentences.
     The previous version answered "not inside a permitted directory" to all of them, on the stated
     grounds that distinguishing "does not exist" from "not permitted" amounts to directory probing
     - which holds for a network service and not here: this process runs on the user's own machine
     with the user's own privileges, and the default root is their home directory, which they can
     already `ls`. Meanwhile the prompt injection it guards against, coaxing an upload of
     `~/.ssh/id_rsa`, has its target inside the home directory anyway, so vagueness helps not at all
     and merely sends the model off correcting a correct path in the wrong direction. */
  if (!expanded || !isAbsolute(expanded)) {
    throw new SpicyApiError(
      `path must be absolute, for example ${resolve(homedir(), "Desktop/photo.png")} — ask the user for the full path`,
      { status: 400 },
    );
  }
  let real: string;
  try {
    real = await realpath(expanded);
  } catch {
    throw new SpicyApiError(`no such file: ${expanded}`, { status: 404 });
  }
  const allowed = roots.some(
    (root) => real === root || real.startsWith(root.endsWith(sep) ? root : root + sep),
  );
  if (!allowed) {
    throw new SpicyApiError(
      `this server may only read files under ${roots.join(", ")} — ${real} is outside that`,
      { status: 403 },
    );
  }
  return real;
}

async function safely(operation: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    return jsonResult(await operation());
  } catch (error) {
    return toolError(error);
  }
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(",")}]`;
  return `{${Object.entries(value)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`)
    .join(",")}}`;
}

function fingerprint(action: BillableState["action"], args: unknown): string {
  return createHash("sha256")
    .update(`${action}\0${stableJson(args)}`)
    .digest("hex");
}

function stripArgs(
  args: Record<string, unknown>,
  omittedKeys: readonly string[],
): Record<string, unknown> {
  const omitted = new Set(omittedKeys);
  return Object.fromEntries(Object.entries(args).filter(([key]) => !omitted.has(key)));
}

/**
 * What SpicyAPI compares when it sees an idempotency key again. Two calls with the same value here
 * are the same paid request, whatever else differs between them.
 */
function paidRequestFingerprint(
  action: BillableState["action"],
  args: Record<string, unknown>,
): string | undefined {
  switch (action) {
    case "create_task":
      return fingerprint(action, {
        model: args.model,
        input: args.input,
        callBackUrl: args.callBackUrl ?? null,
      });
    case "retry_task":
      return fingerprint(action, { taskId: args.taskId });
    default:
      return undefined;
  }
}

function confirmationFingerprint(
  action: ConfirmationTokenState["action"],
  args: Record<string, unknown>,
): string {
  return fingerprint(action, stripArgs(args, ["confirmation_token", "idempotencyKey"]));
}

function parseNonNegativeDecimal(raw: string): { intPart: string; fracPart: string } | undefined {
  if (!NON_NEGATIVE_USD_DECIMAL.test(raw)) return undefined;
  const [intPart = "0", fracPart = ""] = raw.split(".");
  return { intPart, fracPart };
}

function compareNonNegativeDecimals(left: string, right: string): number {
  const a = parseNonNegativeDecimal(left);
  const b = parseNonNegativeDecimal(right);
  if (!a || !b) {
    throw new RangeError(`invalid non-negative USD decimal: ${left} vs ${right}`);
  }
  const scale = Math.max(a.fracPart.length, b.fracPart.length);
  const leftScaled = BigInt(a.intPart + a.fracPart.padEnd(scale, "0"));
  const rightScaled = BigInt(b.intPart + b.fracPart.padEnd(scale, "0"));
  if (leftScaled < rightScaled) return -1;
  if (leftScaled > rightScaled) return 1;
  return 0;
}

type AutoApprovePolicy =
  | { status: "unset" }
  | { status: "valid"; maxUsd: string }
  | { status: "invalid"; reason: string };

function parseAutoApproveMaxUsd(raw: string | number | undefined): AutoApprovePolicy {
  if (raw === undefined) return { status: "unset" };
  let text: string;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) {
      return { status: "invalid", reason: "must be a positive finite USD amount" };
    }
    text = String(raw);
  } else {
    text = raw.trim();
    if (text === "") return { status: "unset" };
  }
  const parsed = parseNonNegativeDecimal(text);
  if (!parsed) {
    return {
      status: "invalid",
      reason: "must be a plain positive decimal USD amount such as 1.00 or 5.00",
    };
  }
  if (parsed.fracPart.length > MAX_AUTO_APPROVE_DECIMALS) {
    return {
      status: "invalid",
      reason: `supports at most ${MAX_AUTO_APPROVE_DECIMALS} decimal places`,
    };
  }
  if (compareNonNegativeDecimals(text, "0") <= 0) {
    return { status: "invalid", reason: "must be greater than 0" };
  }
  if (compareNonNegativeDecimals(text, MAX_AUTO_APPROVE_USD) > 0) {
    return { status: "invalid", reason: `must not exceed USD ${MAX_AUTO_APPROVE_USD}` };
  }
  return { status: "valid", maxUsd: text };
}

function resolvedClientCapabilities(
  server: McpServer,
  ctx: ServerContext,
): ClientCapabilities | undefined {
  const envelope = ctx.mcpReq.envelope as
    | Partial<Record<string, ClientCapabilities | undefined>>
    | undefined;
  const envelopeCapabilities = envelope?.[CLIENT_CAPABILITIES_META_KEY];
  if (envelopeCapabilities !== undefined) return envelopeCapabilities;
  return server.server.getClientCapabilities();
}

function supportsFormElicitation(capabilities: ClientCapabilities | undefined): boolean {
  const elicitation = capabilities?.elicitation;
  if (elicitation === undefined || elicitation === null || typeof elicitation !== "object") {
    return false;
  }
  const record = elicitation as Record<string, unknown>;
  if (record.form !== undefined) return true;
  return record.url === undefined;
}

function structuredToolError(payload: Record<string, unknown>): CallToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
  };
}

/* Whatever is said after a user declines has to be true of every action.
   Creating a task has already taken a quote before the confirmation appears - a quote creates no
   task, holds no funds and costs nothing, but it is a genuine SpicyAPI request, so "no SpicyAPI
   request was made" would be false of it. Retry and purge send nothing at all before confirmation,
   so that sentence still holds for them. */
function declinedMessage(action: BillableState["action"]): string {
  switch (action) {
    case "create_task":
      return "operation declined; no task was created and no funds were reserved or charged (only the free price quote had been requested)";
    case "retry_task":
      return "operation declined; no retry task was created and no SpicyAPI request was made";
    case "purge_task":
      return "operation declined; nothing was destroyed and no SpicyAPI request was made";
    case "delete_asset":
      return "operation declined; the asset was not deleted and no SpicyAPI request was made";
  }
}

function stateKey(options: SpicyMcpFactoryOptions): Uint8Array {
  if (options.stateSecret !== undefined) {
    const key =
      typeof options.stateSecret === "string"
        ? new TextEncoder().encode(options.stateSecret)
        : options.stateSecret;
    if (key.byteLength < 32)
      throw new RangeError("MCP request-state secret must be at least 32 bytes");
    return key;
  }
  const apiKey = options.clientOptions?.apiKey ?? process.env.SPICY_API_KEY;
  if (apiKey) return createHash("sha256").update(`spicyapi.mcp.state\0${apiKey}`).digest();
  return randomBytes(32);
}

export function createSpicyMcpFactory(options: SpicyMcpFactoryOptions = {}): McpServerFactory {
  const client = options.client ?? new SpicyClient(options.clientOptions);
  const principalBinding = options.principalBinding ?? "local-spicyapi-user";
  const secret = stateKey(options);
  const codec = createRequestStateCodec<BillableState>({
    key: secret,
    ttlSeconds: options.stateTtlSeconds ?? 600,
    bind: (ctx) => `${ctx.mcpReq.method}\0${principalBinding}`,
  });
  const confirmationTtlSeconds = options.stateTtlSeconds ?? 300;
  const confirmationCodec = createRequestStateCodec<ConfirmationTokenState>({
    key: createHash("sha256").update("spicyapi.mcp.confirmation_token\0").update(secret).digest(),
    ttlSeconds: confirmationTtlSeconds + EXPIRED_TOKEN_READABLE_SECONDS,
    bind: (ctx) => `confirmation_token\0${ctx.mcpReq.method}\0${principalBinding}`,
  });
  // Servers are built per connection or per request; this has to outlive them.
  const unanswered = new UnansweredRequests();

  return () => {
    const server = new McpServer(
      { name: SERVER_NAME, version: SERVER_VERSION },
      {
        instructions:
          "Use the live model catalog as the only source of model IDs and input schemas; reuse a complete model record already obtained in this workflow. Task creation quotes internally and requires user confirmation; do not call the separate quote tool first unless comparing prices. In MCP clients that do not support form elicitation, spicyapi_task_create returns the free quote and a signed confirmation_token (unless SPICY_MCP_AUTO_APPROVE_MAX_USD covers the quoted estimatedCost) — never pass confirmation_token without explicit user approval for that quote. Retry also requires confirmation. When a create or retry fails or times out, its task may already exist: call the tool again with the idempotencyKey from the error and unchanged arguments, which returns that task instead of charging twice. If the client gave up waiting and you have no idempotencyKey, look for the task with spicyapi_tasks_list before you call again. Once you have a taskId, never create the task again, whatever goes wrong while waiting for it. Read ready output.assets[].url directly without a download-ticket call. Health and balance tools are optional diagnostics. Never invent cancellation APIs; they are not part of the public contract. Content destruction does exist: spicyapi_task_purge removes a terminal task's generated media, result payload, prompt and other input text while leaving the billing record intact, and it is irreversible, so call it only when the user asked for that specific task. When the user refers to a file on their own computer, call spicyapi_upload_file with the absolute path and put the returned spicy:// URI in the model input; ask the user for the full path rather than guessing a folder. To keep a file for later generations, save it with spicyapi_asset_save and use the returned spicy://a/<id> uri in any media field; saved assets stay until deleted, while spicy://f/ uploads expire after a day. When the user mentions a file they saved before, find it with spicyapi_assets_list.",
        cacheHints: {
          "tools/list": { ttlMs: 60_000, cacheScope: "private" },
          "resources/list": { ttlMs: 300_000, cacheScope: "public" },
          "prompts/list": { ttlMs: 300_000, cacheScope: "public" },
        },
        inputRequired: { maxRounds: 3, roundTimeoutMs: 600_000, legacyShim: true },
        requestState: { verify: (state, ctx) => codec.verify(state, ctx) },
      },
    );
    server.server.onerror = (error) => (options.onError ?? console.error)(error);

    async function executeWithRecovery(
      idempotencyKey: string,
      quote: z.infer<typeof taskQuoteSchema> | undefined,
      execute: (
        idempotencyKey: string,
        quote?: z.infer<typeof taskQuoteSchema>,
      ) => Promise<unknown>,
      approval?: z.infer<typeof approvalMetadataSchema>,
    ): Promise<CallToolResult> {
      try {
        const output = await execute(idempotencyKey, quote);
        if (approval !== undefined && output !== null && typeof output === "object") {
          return jsonResult({ ...(output as Record<string, unknown>), approval });
        }
        return jsonResult(output);
      } catch (error) {
        const result = toolError(error);
        result.content.push({
          type: "text",
          text: JSON.stringify({
            idempotencyKey,
            recovery:
              "Reuse this idempotencyKey with the unchanged request after an uncertain response.",
          }),
        });
        return result;
      }
    }

    /**
     * Sends a create or retry. However it ends, the caller gets the task ID or the key that leads
     * back to the task, and while it is not certain that the caller did, the key is remembered for
     * the next call with the same `paidRequest`. A refusal settles only the call it answers: what an
     * earlier call under the same key did stays open until the task or a conflict shows up.
     */
    async function submitPaidRequest(
      action: BillableState["action"],
      paidRequest: string,
      idempotencyKey: string,
      execute: () => Promise<unknown>,
      resultSchema: z.ZodType,
      approval: z.infer<typeof approvalMetadataSchema> | undefined,
      signal: AbortSignal,
      keyOrigin: KeyOrigin | undefined,
    ): Promise<CallToolResult> {
      const since = Date.now();
      const reused = keyOrigin === "unanswered";
      const repeated = reused || unanswered.has(paidRequest, idempotencyKey);
      const earlierUnknown = reused || unanswered.isOpen(paidRequest, idempotencyKey);
      unanswered.hold(idempotencyKey);
      try {
        const output = (await execute()) as Record<string, unknown>;
        // Returned as it is, a record like this would fail the output schema and take the key along.
        if (!resultSchema.safeParse(output).success) {
          throw new UnreadableTaskError(output.taskId);
        }
        // A caller that is gone never sees this answer, so the key has to stay within reach.
        if (signal.aborted) unanswered.remember(paidRequest, idempotencyKey, { since, open: true });
        else {
          unanswered.forget(paidRequest, idempotencyKey);
          // One more paid task under a key of the caller's choice: the lapsed ones are dealt with.
          if (keyOrigin === "caller") unanswered.dismissLapsed(paidRequest);
        }
        const notice = earlierTaskNotice(output, repeated);
        return jsonResult({
          ...output,
          ...(approval === undefined ? {} : { approval }),
          ...(notice === undefined ? {} : { notice }),
        });
      } catch (error) {
        const outcomeUnknown = submissionOutcomeUnknown(error);
        const retryTool = action === "retry_task";
        const taken = keyIsTaken(error) && !retryTool;
        const settled = outcomeUnknown === false && !earlierUnknown && keyOrigin !== "caller";
        if (taken || settled) {
          unanswered.forget(paidRequest, idempotencyKey);
        } else {
          unanswered.remember(paidRequest, idempotencyKey, {
            since,
            open: outcomeUnknown === true || earlierUnknown,
          });
        }
        const taskId = createdTaskId(error);
        const mayExist = outcomeUnknown === true || (earlierUnknown && !taken);
        return withRecovery(toolError(error), {
          ...(taskId === undefined ? {} : { taskId }),
          idempotencyKey,
          ...(mayExist && taskId === undefined ? { outcomeUnknown: true } : {}),
          recovery: submissionRecovery(error, earlierUnknown, retryTool),
        });
      } finally {
        unanswered.release(idempotencyKey);
      }
    }

    async function fetchQuote(
      args: Record<string, unknown>,
      ctx: ServerContext,
    ): Promise<z.infer<typeof taskQuoteSchema>> {
      return taskQuoteSchema.parse(
        await client.quoteTask(
          {
            model: String(args.model),
            input: args.input as Record<string, unknown>,
            ...(typeof args.callBackUrl === "string" ? { callBackUrl: args.callBackUrl } : {}),
          },
          { signal: ctx.mcpReq.signal },
        ),
      );
    }

    /**
     * Settles which idempotency key a billable call starts from, and keeps that key to itself until
     * the call returns. While the user is being asked the key is not held: a client that lost the
     * question asks again, and under another key that would be a second purchase.
     */
    async function requireUserConfirmation(
      action: BillableState["action"],
      args: Record<string, unknown>,
      ctx: ServerContext,
      message: string,
      execute: (
        idempotencyKey: string,
        quote?: z.infer<typeof taskQuoteSchema>,
      ) => Promise<unknown>,
    ): Promise<CallToolResult | InputRequiredResult> {
      const paidRequest = paidRequestFingerprint(action, args);
      const confirm = (unansweredKey?: string) =>
        confirmAndExecute(action, args, ctx, message, execute, paidRequest, unansweredKey);
      const answersQuestion =
        typeof args.confirmation_token === "string" ||
        billableStateSchema.safeParse(ctx.mcpReq.requestState<BillableState>()).success;
      if (paidRequest === undefined || answersQuestion) return confirm();

      if (typeof args.idempotencyKey === "string") {
        const lapsed = unanswered.lapsed(paidRequest, args.idempotencyKey);
        return lapsed === undefined ? confirm() : lapsedKeyError(lapsed);
      }
      const claim = unanswered.claim(paidRequest);
      if (claim === undefined) return confirm();
      if ("lapsed" in claim) return lapsedKeyError(claim.lapsed);
      try {
        return await confirm(claim.key);
      } finally {
        unanswered.release(claim.key);
      }
    }

    async function confirmAndExecute(
      action: BillableState["action"],
      args: Record<string, unknown>,
      ctx: ServerContext,
      message: string,
      execute: (
        idempotencyKey: string,
        quote?: z.infer<typeof taskQuoteSchema>,
      ) => Promise<unknown>,
      paidRequest: string | undefined,
      unansweredKey: string | undefined,
    ): Promise<CallToolResult | InputRequiredResult> {
      const suppliedConfirmationToken =
        typeof args.confirmation_token === "string" ? args.confirmation_token : undefined;
      const canElicit = supportsFormElicitation(resolvedClientCapabilities(server, ctx));
      const suppliedKey = typeof args.idempotencyKey === "string" ? args.idempotencyKey : undefined;
      const earlierKey = suppliedKey ?? unansweredKey;
      const earlierUnknown =
        paidRequest !== undefined &&
        earlierKey !== undefined &&
        unanswered.isOpen(paidRequest, earlierKey);
      const keyOrigin: KeyOrigin | undefined = earlierUnknown
        ? "unanswered"
        : suppliedKey === undefined
          ? undefined
          : "caller";
      const submit = (
        idempotencyKey: string,
        quote?: z.infer<typeof taskQuoteSchema>,
        approval?: z.infer<typeof approvalMetadataSchema>,
        origin: KeyOrigin | undefined = keyOrigin,
      ): Promise<CallToolResult> =>
        paidRequest === undefined
          ? executeWithRecovery(idempotencyKey, quote, execute, approval)
          : submitPaidRequest(
              action,
              paidRequest,
              idempotencyKey,
              () => execute(idempotencyKey, quote),
              action === "create_task"
                ? confirmedCreateTaskResultSchema
                : confirmedRetryTaskResultSchema,
              approval,
              ctx.mcpReq.signal,
              origin,
            );
      const unansweredNotice =
        unansweredKey === undefined && !earlierUnknown
          ? {}
          : {
              notice:
                "An earlier call with this request ended without a usable answer, so its idempotencyKey is used again: if that call already created a task, approving returns that task without a second charge.",
            };

      if (canElicit && suppliedConfirmationToken !== undefined) {
        return toolError(
          new Error(
            "confirmation_token is only used when the MCP client does not support form elicitation; omit confirmation_token and confirm through the client prompt",
          ),
        );
      }

      if (!canElicit && (action === "create_task" || action === "retry_task")) {
        const expectedTokenFingerprint = confirmationFingerprint(action, args);

        if (suppliedConfirmationToken !== undefined) {
          let verified: unknown;
          try {
            verified = await confirmationCodec.verify(suppliedConfirmationToken, ctx);
          } catch (error) {
            const expired = error instanceof Error && error.message === "expired";
            return expired ? expiredTokenError(suppliedKey) : invalidTokenError(suppliedKey);
          }
          const parsedToken = confirmationTokenStateSchema.safeParse(verified);
          if (!parsedToken.success) {
            return invalidTokenError(suppliedKey);
          }
          const tokenState = parsedToken.data;
          const idempotencyMismatch =
            suppliedKey !== undefined && suppliedKey !== tokenState.idempotencyKey;
          if (
            tokenState.action !== action ||
            tokenState.fingerprint !== expectedTokenFingerprint ||
            idempotencyMismatch ||
            (action === "create_task" && tokenState.quote === undefined)
          ) {
            return unusableTokenError(
              "confirmation_token does not match the current tool arguments",
              tokenState.action === action ? tokenState.idempotencyKey : undefined,
            );
          }
          if (tokenState.expiresAt !== undefined && tokenState.expiresAt < nowSeconds()) {
            return expiredTokenError(tokenState.idempotencyKey);
          }
          return submit(
            tokenState.idempotencyKey,
            tokenState.quote,
            {
              method: "confirmation_token",
              ...(tokenState.quote
                ? {
                    quotedEstimatedCost: tokenState.quote.estimatedCost,
                    quotedMaxCharge: tokenState.quote.maxCharge,
                    quoteId: tokenState.quote.quoteId,
                  }
                : {}),
            },
            tokenState.keyOrigin,
          );
        }

        const idempotencyKey = earlierKey ?? randomUUID();
        const origin = keyOrigin === undefined ? {} : { keyOrigin };
        const expiresAt = nowSeconds() + confirmationTtlSeconds;

        if (action === "create_task") {
          const autoApprove = parseAutoApproveMaxUsd(
            options.autoApproveMaxUsd ?? process.env[AUTO_APPROVE_MAX_USD_ENV],
          );
          if (autoApprove.status === "invalid") {
            return structuredToolError({
              error: `${AUTO_APPROVE_MAX_USD_ENV} is invalid (${autoApprove.reason}); no task was created and no funds were reserved or charged.`,
              code: "invalid_auto_approve_max_usd",
              nextSteps: [
                `Set ${AUTO_APPROVE_MAX_USD_ENV} to a positive decimal USD amount up to ${MAX_AUTO_APPROVE_USD} (for example, 1.00 or 5.00), or unset it to use two-step confirmation_token approval.`,
              ],
            });
          }

          let quote: z.infer<typeof taskQuoteSchema>;
          try {
            quote = await fetchQuote(args, ctx);
          } catch (error) {
            return quoteError(error, earlierKey, earlierUnknown);
          }

          if (autoApprove.status === "valid") {
            const withinLimit =
              parseNonNegativeDecimal(quote.estimatedCost) !== undefined &&
              compareNonNegativeDecimals(quote.estimatedCost, autoApprove.maxUsd) <= 0;
            if (withinLimit) {
              return submit(idempotencyKey, quote, {
                method: "auto_approve_max_usd",
                maxUsd: autoApprove.maxUsd,
                quotedEstimatedCost: quote.estimatedCost,
                quotedMaxCharge: quote.maxCharge,
                quoteId: quote.quoteId,
              });
            }
            const confirmationToken = await confirmationCodec.mint(
              {
                action: "create_task",
                fingerprint: expectedTokenFingerprint,
                idempotencyKey,
                ...origin,
                quote,
                expiresAt,
              },
              ctx,
            );
            return structuredToolError({
              error: `Estimated cost USD ${quote.estimatedCost} exceeds ${AUTO_APPROVE_MAX_USD_ENV} (USD ${autoApprove.maxUsd}); no task was created and no funds were reserved or charged (only the free price quote was requested).`,
              code: "auto_approve_limit_exceeded",
              autoApproveMaxUsd: autoApprove.maxUsd,
              quote,
              idempotencyKey,
              ...unansweredNotice,
              confirmation_token: confirmationToken,
              nextSteps: [
                `Show the user the quote for ${String(args.model)} (estimated cost: USD ${quote.estimatedCost}, maximum charge: USD ${quote.maxCharge}, expires: ${quote.expiresAt}) and ask for explicit approval.`,
                "If the user explicitly approves, call spicyapi_task_create again with the unchanged arguments plus confirmation_token.",
                `Or raise ${AUTO_APPROVE_MAX_USD_ENV} in your MCP server configuration for future requests.`,
              ],
            });
          }

          const confirmationToken = await confirmationCodec.mint(
            {
              action: "create_task",
              fingerprint: expectedTokenFingerprint,
              idempotencyKey,
              ...origin,
              quote,
              expiresAt,
            },
            ctx,
          );
          return structuredToolError({
            error:
              "This MCP client does not support form elicitation, so billable task creation requires explicit confirmation. No task was created and no funds were reserved or charged (only the free price quote was requested).",
            code: "confirmation_required",
            quote,
            idempotencyKey,
            ...unansweredNotice,
            confirmation_token: confirmationToken,
            nextSteps: [
              `Show the user the quote for ${String(args.model)} (estimated cost: USD ${quote.estimatedCost}, maximum charge: USD ${quote.maxCharge}, expires: ${quote.expiresAt}) and ask for explicit approval.`,
              "After the user explicitly approves, call spicyapi_task_create again with the unchanged arguments plus confirmation_token.",
              `Alternatively, set ${AUTO_APPROVE_MAX_USD_ENV} (for example, 1.00 or 5.00) in your MCP server configuration to auto-approve quoted tasks up to that USD cap.`,
            ],
          });
        }

        const confirmationToken = await confirmationCodec.mint(
          {
            action: "retry_task",
            fingerprint: expectedTokenFingerprint,
            idempotencyKey,
            ...origin,
            expiresAt,
          },
          ctx,
        );
        return structuredToolError({
          error:
            "This MCP client does not support form elicitation, so billable task retry requires explicit confirmation. No retry task was created and no SpicyAPI request was made.",
          code: "confirmation_required",
          taskId: String(args.taskId),
          idempotencyKey,
          ...unansweredNotice,
          confirmation_token: confirmationToken,
          nextSteps: [
            `Tell the user that retrying task ${String(args.taskId)} creates a new billable task at the model's current price (retry carries no price quote, so ${AUTO_APPROVE_MAX_USD_ENV} does not auto-approve it; use spicyapi_task_quote first if they want the exact price) and ask for explicit approval.`,
            "After the user explicitly approves, call spicyapi_task_retry again with the unchanged arguments plus confirmation_token.",
          ],
        });
      }

      const expectedFingerprint = fingerprint(action, stripArgs(args, ["confirmation_token"]));
      const parsedState = billableStateSchema.safeParse(ctx.mcpReq.requestState<BillableState>());
      const state = parsedState.success ? parsedState.data : undefined;
      if (state && (state.action !== action || state.fingerprint !== expectedFingerprint)) {
        return toolError(
          new Error("confirmed request state does not match the current tool arguments"),
        );
      }

      const response = inputResponse(ctx.mcpReq.inputResponses, CONFIRMATION_KEY);
      if (state && response.kind === "elicit" && response.action !== "accept") {
        return toolError(new Error(declinedMessage(action)));
      }
      const confirmation = acceptedContent(
        ctx.mcpReq.inputResponses,
        CONFIRMATION_KEY,
        confirmationSchema,
      );
      if (state && confirmation?.confirm === true) {
        return submit(state.idempotencyKey, state.quote, undefined, state.keyOrigin);
      }
      if (state && response.kind === "elicit") {
        return toolError(new Error(declinedMessage(action)));
      }

      const idempotencyKey = state?.idempotencyKey ?? earlierKey ?? randomUUID();
      const origin = state ? state.keyOrigin : keyOrigin;
      let quote = state?.quote;
      if (action === "create_task" && !quote) {
        try {
          quote = await fetchQuote(args, ctx);
        } catch (error) {
          return quoteError(error, earlierKey, earlierUnknown);
        }
      }
      const quoteMessage = quote
        ? ` Estimated charge: USD ${quote.estimatedCost}; maximum charge: USD ${quote.maxCharge}. Quote expires: ${quote.expiresAt}.`
        : "";
      const requestState = await codec.mint(
        {
          action,
          fingerprint: expectedFingerprint,
          idempotencyKey,
          ...(origin === undefined ? {} : { keyOrigin: origin }),
          ...(quote ? { quote } : {}),
        },
        ctx,
      );
      /* "the price and balance are checked before acceptance" is not true of a purge - that path
         has no quote, no balance and no idempotency key to preserve, and reciting it would leave
         the user believing there is still a gate that could save them. */
      const assurance =
        action === "purge_task"
          ? " This is not reversible and there is no undo. Your billing records are kept: the charge, model, state, timestamps and request ID stay queryable afterwards."
          : action === "delete_asset"
            ? " This is not reversible and there is no undo: the stored file is removed and its spicy://a/ reference stops working in new requests."
            : `${unansweredKey === undefined && !earlierUnknown ? "" : " An earlier call with this request ended without an answer. If it already created a task, you get that task back and are not charged again."} Before accepting the request, SpicyAPI checks the model’s current input requirements, price and availability, your API key permissions, and available funds. Idempotency-Key: ${idempotencyKey}`;
      return inputRequired({
        inputRequests: {
          [CONFIRMATION_KEY]: inputRequired.elicit({
            message: `${message}${quoteMessage}${assurance}`,
            requestedSchema: confirmationSchema,
          }),
        },
        requestState,
      });
    }

    server.registerTool(
      "spicyapi_service_status",
      {
        title: "Check SpicyAPI service status",
        description:
          "Read public health and readiness endpoints for diagnostics or an explicit status request. Not a prerequisite for task creation. No API key is required. " +
          "Report the `operational` field. On the public surface /readyz answers 404 by design — readiness exposes database and Redis state, so it is registered only on the admin process — and `operational` already accounts for that. Do not report a 404 there as an outage.",
        inputSchema: emptySchema,
        outputSchema: resultOf(serviceStatusSchema),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async (_args, ctx) => safely(() => client.getStatus({ signal: ctx.mcpReq.signal })),
    );

    server.registerTool(
      "spicyapi_docs_search",
      {
        title: "Search SpicyAPI documentation",
        description: "Search the bundled index of verified first-party documentation URLs.",
        inputSchema: z.object({
          query: z.string().default(""),
          limit: z.number().int().min(1).max(25).default(10),
        }),
        outputSchema: resultOf(z.array(documentationEntrySchema)),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      ({ query, limit }) => jsonResult(searchDocumentation(query, limit)),
    );

    server.registerTool(
      "spicyapi_models_list",
      {
        title: "List callable SpicyAPI models",
        description:
          "Discover enabled models and account-specific prices. Fetch only the selected model for its schema, or set includeSchema to reuse complete records without another model_get call. " +
          "Returned input schemas are plain JSON Schema; display-only and rate-card annotations are removed. " +
          "Some input values change the price; task_create obtains the exact request quote for confirmation. " +
          "Use pricing entries for comparisons rather than calculating the accepted charge yourself. " +
          REALTIME_AND_COMPATIBLE_ROUTES,
        inputSchema: z.object({
          modality: z.enum(["image", "video", "audio", "text"]).optional(),
          provider: z
            .string()
            .optional()
            .describe("Exact provider slug, for example google, openai, kling, or bytedance."),
          task: z
            .string()
            .optional()
            .describe(
              "Task slug, for example text-to-image, image-to-video, text-to-video, or text-to-speech.",
            ),
          search: z
            .string()
            .optional()
            .describe(
              "Short substring matched against model id or display name; keep it brief and put the task type in `task`.",
            ),
          limit: z
            .number()
            .int()
            .min(1)
            .max(200)
            .default(20)
            .describe(
              "Maximum number of models to return (default 20, max 200). Narrow with modality, task, provider, or search when truncated.",
            ),
          includeSchema: z.boolean().default(false),
          includeExamples: z.boolean().default(false),
        }),
        outputSchema: resultOf(modelListSchema),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async ({ limit, ...args }, ctx) =>
        safely(async () => {
          const list = await client.listModels({ ...args, signal: ctx.mcpReq.signal });
          const plainItems = list.items.map(withPlainInputSchema);
          if (plainItems.length > limit) {
            return {
              ...list,
              items: plainItems.slice(0, limit),
              truncated: true,
              hint: `Showing ${limit} of ${list.total} matching models. Narrow results with modality, task, provider, or search, or raise limit (up to 200).`,
            };
          }
          return { ...list, items: plainItems };
        }),
    );

    server.registerTool(
      "spicyapi_model_get",
      {
        title: "Get one SpicyAPI model",
        description:
          "Return one exact model, its live input schema, pricing, policy and availability. Reuse a complete record already obtained from models_list with includeSchema. " +
          "The input schema is plain JSON Schema; display-only and rate-card annotations are removed. " +
          "Some input values change the price; task_create obtains the exact request quote for confirmation. " +
          "Use pricing entries for comparisons rather than calculating the accepted charge yourself.",
        inputSchema: z.object({ model: z.string().min(1) }),
        outputSchema: resultOf(apiModelSchema),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async ({ model }, ctx) =>
        safely(async () =>
          withPlainInputSchema(await client.getModel(model, { signal: ctx.mcpReq.signal })),
        ),
    );

    server.registerTool(
      "spicyapi_balance_get",
      {
        title: "Get SpicyAPI USD balance",
        description:
          "Return available, held, and total balance as exact decimal USD strings when requested or diagnosing funds. Task creation already checks funds; this is not a prerequisite.",
        inputSchema: emptySchema,
        outputSchema: resultOf(balanceSchema),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async (_args, ctx) => safely(() => client.getBalance({ signal: ctx.mcpReq.signal })),
    );

    server.registerTool(
      "spicyapi_usage_get",
      {
        title: "Get current SpicyAPI key usage",
        description:
          "Read task counts and settled actual USD spend for the current API key, grouped by creation day and model. " +
          "Only from/to dates are accepted: UTC [from,to), at most 92 days; defaults to seven days ending tomorrow UTC. " +
          "Money is returned as exact decimal strings; pending holds are excluded and late settlement can change prior-day spend. " +
          "This is not account balance or remaining key budget, and is not a generation prerequisite. " +
          "Use for requested usage reports; respect Retry-After on rate limits.",
        inputSchema: z
          .object({
            from: z.iso
              .date()
              .optional()
              .describe("Inclusive UTC date, YYYY-MM-DD. Defaults to seven days before to."),
            to: z.iso
              .date()
              .optional()
              .describe("Exclusive UTC date, YYYY-MM-DD. Defaults to tomorrow UTC."),
          })
          .strict(),
        outputSchema: resultOf(usageReportSchema),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async ({ from, to }, ctx) =>
        safely(() =>
          client.getUsage({
            ...(from === undefined ? {} : { from }),
            ...(to === undefined ? {} : { to }),
            signal: ctx.mcpReq.signal,
          }),
        ),
    );

    server.registerTool(
      "spicyapi_tasks_list",
      {
        title: "List current SpicyAPI key tasks",
        description:
          "Discover current-key task history with metadata only, without fetching each result. " +
          "Dates are UTC [from,to), default seven days, at most 92 days. Keep from/to fixed across pages and pass nextCursor unchanged. " +
          "Limit defaults to 20, maximum 100. Cost is an exact USD string and is final only when settled. " +
          "Use task_get only for selected results; use usage_get for settled spending including hidden tasks. " +
          "This is not a polling endpoint or a prerequisite to generation.",
        inputSchema: z
          .object({
            from: z.iso.date().optional(),
            to: z.iso.date().optional(),
            state: taskStateSchema.optional(),
            model: z.string().min(1).optional(),
            limit: z.number().int().min(1).max(100).optional(),
            cursor: z.string().min(1).optional(),
          })
          .strict(),
        outputSchema: resultOf(taskListSchema),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async ({ from, to, state, model, limit, cursor }, ctx) =>
        safely(() =>
          client.listTasks({
            ...(from === undefined ? {} : { from }),
            ...(to === undefined ? {} : { to }),
            ...(state === undefined ? {} : { state }),
            ...(model === undefined ? {} : { model }),
            ...(limit === undefined ? {} : { limit }),
            ...(cursor === undefined ? {} : { cursor }),
            signal: ctx.mcpReq.signal,
          }),
        ),
    );

    server.registerTool(
      "spicyapi_task_get",
      {
        title: "Get a SpicyAPI task",
        description:
          "Read a task created by the current API key, including ready output.assets[].url links. Use those URLs directly without your API key; query again if assets are pending or URLs have expired. A verified complete v2 webhook already contains the result. Unknown and inaccessible IDs are both 404. " +
          TEXT_AND_LAYER_RESULTS,
        inputSchema: z.object({ taskId: z.string().min(1) }),
        outputSchema: resultOf(taskRecordSchema),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async ({ taskId }, ctx) => {
        try {
          return jsonResult(
            compactEmbeddings(await client.getTask(taskId, { signal: ctx.mcpReq.signal })),
          );
        } catch (error) {
          return taskReadError(error, taskId);
        }
      },
    );

    server.registerTool(
      "spicyapi_task_wait",
      {
        title: "Wait briefly for a SpicyAPI task",
        description:
          "Wait for a task for up to 300 seconds and read ready output.assets[].url directly without a download-ticket call. By default, polling backs off from about 2 to at most 10 seconds; an explicit intervalSeconds stays fixed. Prefer signed webhooks for production; a complete verified v2 callback needs no extra task_get. A local wait timeout does not cancel the task. " +
          TEXT_AND_LAYER_RESULTS,
        inputSchema: z.object({
          taskId: z.string().min(1),
          intervalSeconds: z
            .number()
            .int()
            .min(1)
            .max(60)
            .optional()
            .describe(
              "Fixed polling interval in seconds. Omit to use adaptive SDK backoff from about 2 to at most 10 seconds.",
            ),
          timeoutSeconds: z
            .number()
            .int()
            .min(1)
            .max(300)
            .default(45)
            .describe(
              "Seconds to wait in this call. Keep it under your client's request timeout, often 60. If the task is still running, call again with the same taskId; never create a new task.",
            ),
        }),
        outputSchema: resultOf(taskRecordSchema),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async ({ taskId, intervalSeconds, timeoutSeconds }, ctx) => {
        try {
          const task = await client.waitForTask(taskId, {
            ...(intervalSeconds === undefined ? {} : { intervalMs: intervalSeconds * 1_000 }),
            timeoutMs: timeoutSeconds * 1_000,
            signal: ctx.mcpReq.signal,
          });
          return jsonResult(compactEmbeddings(task));
        } catch (error) {
          if (error instanceof SpicyWaitTimeoutError) {
            return structuredToolError({
              code: "wait_timeout",
              taskId,
              state: error.lastTask?.state ?? "running",
              waitedSeconds: timeoutSeconds,
              error:
                `Task ${taskId} is still ${error.lastTask?.state ?? "in progress"} after waiting ${timeoutSeconds} seconds. ` +
                "The task was not canceled; call spicyapi_task_wait again with the same taskId to continue waiting, and never create a new task.",
            });
          }
          return taskReadError(error, taskId);
        }
      },
    );

    /* Local file upload. This is the only complete upload entry point on the MCP side.
     *
     * It used to be `spicyapi_upload_prepare`, which signed a presigned PUT ticket, handed it to
     * the model, and then... nothing. In the MCP protocol a tool's return value is content for the
     * model to read; the host does not execute URLs inside it, so nobody could ever send that PUT.
     * Its own description said "Prefer SDK uploadFile or CLI files upload for a complete local-file
     * upload", which amounts to admitting it was not a complete flow. It broke a step earlier still:
     * it required an exact `bytes` count, which a model in an MCP-only environment has no way to
     * produce.
     *
     * That also fixed a leak: the ticket - carrying the CF account id, the bucket name and the
     * userID inside the URL - was written into both `content[0].text` and `structuredContent`, and
     * therefore into the model's context, the session record and any export of the conversation,
     * while `references/safety.md` in this repository requires presigned URLs to be redacted. It
     * leaked, and nobody used it to complete an upload.
     *
     * It now takes a path alone; the SDK reads the bytes locally and sends them locally, and no
     * uploadUrl appears in the return value. When a user says "upload that picture on my desktop",
     * the model repeating the path back is all that is needed. */
    server.registerTool(
      "spicyapi_upload_file",
      {
        title: "Upload a local file to SpicyAPI",
        description:
          "Read a file from this computer, upload it, and return the spicy:// URI to put in a model input field. Use this whenever the user refers to a file on their machine. Images (JPEG, PNG, WebP, GIF) up to 10 MiB; MP4/WebM video and MP3/WAV audio up to 90 MiB; reference documents (PDF, Word, Excel, PowerPoint, Keynote, Pages, Numbers, TXT, Markdown) up to 90 MiB for fields such as reference_file_url; 3D models (.glb, .fbx, .obj, .stl) up to 90 MiB for mesh_url; LoRA weights (.safetensors) up to 2 GiB for loras[].path. Public HTTPS media URLs need no upload at all — pass them straight to the model input when its schema accepts a URL.",
        inputSchema: z.object({
          path: z
            .string()
            .min(1)
            .describe("Absolute path to the file on this computer, as the user gave it."),
          contentType: uploadContentTypeSchema
            .optional()
            .describe("Only when the file extension is missing or wrong; otherwise inferred."),
        }),
        outputSchema: resultOf(uploadedFileSchema),
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async ({ path, contentType }, ctx) =>
        safely(async () => {
          const resolved = await resolveUploadPath(path);
          return client.uploadFile(resolved, {
            /* Named on this side rather than left to the SDK so the error for an unknown extension
               lists every type this tool accepts, including newer contract types ahead of the
               pinned SDK union. See upload-types.ts. */
            contentType: (contentType ?? inferUploadContentType(resolved)) as UploadContentType,
            signal: ctx.mcpReq.signal,
          });
        }),
    );

    /* `spicyapi_upload_commit` was removed on 2026-09-17. It wanted a fileId in the state "the
       bytes have been PUT but not committed", and no path on the MCP side produces such a fileId:
       `upload_prepare`, which signed the tickets, was removed long ago, and `upload_file` reads the
       file, PUTs it and commits within a single call, handing over no fileId when it fails. Keeping
       it would only leave the model believing it should first complete a PUT it cannot send. The
       SDK's step-by-step upload still offers `commitUploadedFile`, where the caller really does
       hold a ticket. */

    server.registerTool(
      "spicyapi_download_url_create",
      {
        title: "Create a SpicyAPI output download URL",
        description:
          "Create a short-lived signed URL for an output owned by the current task and API key, for legacy integrations or explicit link renewal. Prefer existing ready output.assets[].url from task_get, task_wait, or a verified v2 webhook; no ticket call is needed for those links.",
        inputSchema: z.object({ taskId: z.string().min(1), key: z.string().optional() }),
        outputSchema: resultOf(downloadTicketSchema),
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async ({ taskId, key }, ctx) =>
        safely(() => client.createDownloadUrl(taskId, key, { signal: ctx.mcpReq.signal })),
    );

    const createTaskSchema = z.object({
      model: z.string().min(1),
      input: z.record(z.string(), z.unknown()),
      callBackUrl: z.string().optional(),
      idempotencyKey: idempotencyKeySchema.optional(),
      retentionSeconds: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe(
          "How long SpicyAPI keeps this task's generated media, result payload, prompt and other input text, in seconds. Only ever shortens: the account settings and platform maximum still apply, so this cannot extend retention. 0 removes them as soon as the task reaches a terminal state. Set it only when the user asked for a shorter window; the accepted deadlines come back in the task record's retention field.",
        ),
      confirmation_token: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Signed confirmation token returned by a prior spicyapi_task_create call in MCP clients that do not support form elicitation. Pass it only after the user explicitly approves the quoted cost, with the unchanged arguments.",
        ),
    });
    server.registerTool(
      "spicyapi_task_quote",
      {
        title: "Quote an exact SpicyAPI request",
        description:
          "Compare an exact request price without creating a task or reserving funds. Returns a five-minute USD estimate and maximum charge. task_create already obtains its own quote and confirmation; do not call this tool as a routine prerequisite.",
        inputSchema: createTaskSchema.omit({
          idempotencyKey: true,
          retentionSeconds: true,
          confirmation_token: true,
        }),
        outputSchema: resultOf(taskQuoteSchema),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async (args, ctx) => safely(() => client.quoteTask(args, { signal: ctx.mcpReq.signal })),
    );
    server.registerTool(
      "spicyapi_task_create",
      {
        title: "Create a billable SpicyAPI task",
        description:
          "Obtain the exact request quote, show its USD estimate and maximum charge for user confirmation, then reserve funds and create an asynchronous task. Do not call task_quote first unless independently comparing prices. " +
          "Clients that support form elicitation confirm through the protocol prompt. In clients without form elicitation, no task is created or charged by default: the first call returns the free quote and a signed confirmation_token to pass back after explicit user approval, or you can configure SPICY_MCP_AUTO_APPROVE_MAX_USD to auto-approve quoted tasks up to a local USD cap. " +
          REALTIME_AND_COMPATIBLE_ROUTES,
        inputSchema: createTaskSchema,
        outputSchema: resultOf(confirmedCreateTaskResultSchema),
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async (args, ctx) =>
        requireUserConfirmation(
          "create_task",
          args,
          ctx,
          `Create a billable task using ${args.model}?`,
          async (idempotencyKey, quote) => {
            if (!quote) throw new Error("confirmed quote is missing; request a new confirmation");
            return {
              idempotencyKey,
              ...(await client.createTask(
                {
                  model: args.model,
                  input: args.input,
                  ...(args.callBackUrl === undefined ? {} : { callBackUrl: args.callBackUrl }),
                  quoteId: quote.quoteId,
                  expectedCost: quote.estimatedCost,
                },
                {
                  idempotencyKey,
                  ...(args.retentionSeconds === undefined
                    ? {}
                    : { retentionSeconds: args.retentionSeconds }),
                  signal: ctx.mcpReq.signal,
                },
              )),
            };
          },
        ),
    );

    const retryTaskSchema = z.object({
      taskId: z.string().min(1),
      idempotencyKey: idempotencyKeySchema.optional(),
      confirmation_token: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Signed confirmation token returned by a prior spicyapi_task_retry call in MCP clients that do not support form elicitation. Pass it only after the user explicitly approves retrying the task at the model's current price, with the unchanged arguments.",
        ),
    });
    server.registerTool(
      "spicyapi_task_retry",
      {
        title: "Retry a billable SpicyAPI task",
        description:
          "Create a new task from a failed or expired source. Requires user confirmation: via form elicitation when supported, or via the signed confirmation_token returned on the first call in clients without form elicitation.",
        inputSchema: retryTaskSchema,
        outputSchema: resultOf(confirmedRetryTaskResultSchema),
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async (args, ctx) =>
        requireUserConfirmation(
          "retry_task",
          args,
          ctx,
          `Retry source task ${args.taskId} as a new billable task?`,
          async (idempotencyKey) => ({
            idempotencyKey,
            ...(await client.retryTask(args.taskId, { idempotencyKey, signal: ctx.mcpReq.signal })),
          }),
        ),
    );

    server.registerTool(
      "spicyapi_task_purge",
      {
        title: "Destroy a SpicyAPI task's stored content",
        description:
          "Permanently destroy one terminal task's stored content: generated media, result payload, prompt, and input text. " +
          "This destroys content, not the record of what it cost — the ledger entry, charged amount, model, state, timestamps and request ID all stay queryable afterwards, so this never hides or reverses a charge and never refunds anything. " +
          "It cannot be undone and there is no per-output granularity: the unit is one whole task. Download any result the user still wants before calling this. " +
          "Only tasks in a terminal state are accepted. An accepted task cannot be canceled and there is no cancellation API, so for a queued or running task wait until it finishes (task_wait), then purge it. Repeating the call on an already destroyed task succeeds and changes nothing. " +
          "Requires a user confirmation round.",
        inputSchema: z.object({
          taskId: z
            .string()
            .min(1)
            .describe(
              "The exact task whose content should be destroyed. Only call this for a task the user named; never sweep task history on your own initiative.",
            ),
        }),
        outputSchema: resultOf(purgeTaskResultSchema),
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async (args, ctx) =>
        requireUserConfirmation(
          "purge_task",
          args,
          ctx,
          `Permanently destroy the stored content of task ${args.taskId} — generated media, result payload, prompt and input text?`,
          async () => {
            const purged = await client.purgeTask(args.taskId, { signal: ctx.mcpReq.signal });
            /* Projected through an allow-list rather than forwarding the server's response
               verbatim; see the comment on purgeTaskResultSchema. `billingRetained` is fixed here
               because it is a fact the contract guarantees, and should not depend on the server
               remembering to return it every time. */
            return {
              taskId: purged.taskId,
              contentState: purged.contentState,
              ...(purged.purgedAt === undefined ? {} : { purgedAt: purged.purgedAt }),
              ...(purged.contentRemovedBy === undefined
                ? {}
                : { contentRemovedBy: purged.contentRemovedBy }),
              billingRetained: true as const,
            };
          },
        ),
    );

    const assetIdSchema = z
      .string()
      .min(1)
      .describe("The asset id (ast_…) or its spicy://a/<id> reference; both are accepted.");

    server.registerTool(
      "spicyapi_assets_list",
      {
        title: "List saved SpicyAPI assets",
        description:
          "List files in the asset library this key reaches — the personal library for a personal key, the team's shared library for a team key — newest first unless sort says otherwise, one page at a time; pass nextCursor back as cursor with the same filters and sort to continue (a cursor from another sort is rejected with 400). " +
          "Narrow it with favorite, collectionId (a folder; folders are created on the web, and an id outside this library is a 404), entityId (the images of one character) and query. " +
          "Each item's uri (spicy://a/<id>) goes straight into any media field of a model input — no upload or download step. " +
          "previewUrl is a private preview signed for at most 20 minutes; use it to show the file, never store it. " +
          "A change the key's team role does not allow gets 403 with reason asset_permission_denied; a key that cannot reach the library gets 403 with asset_workspace_forbidden.",
        inputSchema: z
          .object({
            kind: z.enum(["image", "video", "audio"]).optional(),
            source: z
              .array(z.enum(["task_output", "upload", "url"]))
              .min(1)
              .optional()
              .describe("Only assets saved from these sources."),
            query: z
              .string()
              .max(80)
              .optional()
              .describe("Case-insensitive part of the asset name."),
            favorite: z
              .boolean()
              .optional()
              .describe("true lists only favorites, false only assets that are not favorites."),
            collectionId: z
              .string()
              .min(1)
              .max(40)
              .optional()
              .describe("Only the assets in this folder (a collection of the same library)."),
            entityId: z
              .string()
              .min(1)
              .max(40)
              .optional()
              .describe("Only the images of this character, from spicyapi_characters_list."),
            sort: z
              .enum(["recent", "oldest", "name", "size"])
              .optional()
              .describe(
                "recent (default, newest first), oldest, name (A to Z) or size (largest first).",
              ),
            cursor: z.string().min(1).optional(),
            limit: z.number().int().min(1).max(100).default(20),
          })
          .strict(),
        outputSchema: resultOf(assetListSchema),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async ({ kind, source, query, favorite, collectionId, entityId, sort, cursor, limit }, ctx) =>
        safely(() =>
          client.assets.list({
            ...(kind === undefined ? {} : { kind }),
            ...(source === undefined ? {} : { source }),
            ...(query === undefined ? {} : { q: query }),
            ...(favorite === undefined ? {} : { favorite }),
            ...(collectionId === undefined ? {} : { collectionId }),
            ...(entityId === undefined ? {} : { entityId }),
            ...(sort === undefined ? {} : { sort }),
            ...(cursor === undefined ? {} : { cursor }),
            limit,
            signal: ctx.mcpReq.signal,
          }),
        ),
    );

    server.registerTool(
      "spicyapi_asset_save",
      {
        title: "Save a file to the SpicyAPI asset library",
        description:
          "Keep a file in the asset library this key reaches (personal, or the team's shared library for a team key) until it is deleted, and return its spicy://a/<id> uri for later model inputs made with keys of the same workspace. " +
          "Give exactly one source: taskId (an output of one of the user's own successful tasks, or of the team's with a team key; index or key picks which, the first output by default), " +
          "path (an absolute path to a file on this computer, uploaded first), url (a public http or https file), or fileId (a committed spicy://f/ upload). " +
          "Saving the same task output, upload or URL again returns the existing asset. Storage unlocks with lifetime top-ups; " +
          "a refusal carries a reason (asset_library_locked, asset_library_full, asset_file_too_large, asset_daily_limit, asset_storage_full) — call spicyapi_assets_usage_get to explain the plan rather than retrying.",
        inputSchema: z
          .object({
            taskId: z.string().min(1).optional(),
            index: z
              .number()
              .int()
              .min(0)
              .optional()
              .describe("With taskId: zero-based position in output.assets."),
            key: z
              .string()
              .min(1)
              .optional()
              .describe("With taskId: the output key, instead of index."),
            path: z
              .string()
              .min(1)
              .optional()
              .describe("Absolute path to a file on this computer, as the user gave it."),
            contentType: uploadContentTypeSchema
              .optional()
              .describe("With path: only when the file extension is missing or wrong."),
            url: z.string().min(1).optional(),
            fileId: z
              .string()
              .min(1)
              .optional()
              .describe("A committed upload: fil_… or spicy://f/…"),
            name: z
              .string()
              .min(1)
              .max(80)
              .optional()
              .describe("Up to 80 characters; a path defaults to its file name."),
            idempotencyKey: z
              .string()
              .min(1)
              .optional()
              .describe(
                "Reuse the key from an uncertain earlier attempt to replay that save. Not used with path, which uploads again on every call.",
              ),
          })
          .strict(),
        outputSchema: resultOf(assetSchema),
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async (args, ctx) =>
        safely(async () => {
          const given = (["taskId", "path", "url", "fileId"] as const).filter(
            (field) => args[field] !== undefined,
          );
          if (given.length !== 1) {
            throw new SpicyApiError(
              "give exactly one of taskId, path, url or fileId to say which file to save",
              { status: 400 },
            );
          }
          if (args.taskId === undefined && (args.index !== undefined || args.key !== undefined)) {
            throw new SpicyApiError("index and key pick a task output, so they need taskId", {
              status: 400,
            });
          }
          if (args.index !== undefined && args.key !== undefined) {
            throw new SpicyApiError("give index or key, not both", { status: 400 });
          }
          if (args.path === undefined && args.contentType !== undefined) {
            throw new SpicyApiError("contentType only applies to path", { status: 400 });
          }
          const name = args.name === undefined ? {} : { name: args.name };
          if (args.path !== undefined) {
            const resolved = await resolveUploadPath(args.path);
            return client.assets.uploadFile(resolved, {
              ...name,
              ...(args.contentType === undefined
                ? {}
                : { contentType: args.contentType as UploadContentType }),
              signal: ctx.mcpReq.signal,
            });
          }
          const options = {
            ...(args.idempotencyKey === undefined ? {} : { idempotencyKey: args.idempotencyKey }),
            signal: ctx.mcpReq.signal,
          };
          if (args.taskId !== undefined) {
            const output = args.key === undefined ? { index: args.index ?? 0 } : { key: args.key };
            return client.assets.create(
              { source: "task_output", taskId: args.taskId, ...output, ...name },
              options,
            );
          }
          if (args.url !== undefined) {
            return client.assets.create({ source: "url", url: args.url, ...name }, options);
          }
          if (args.fileId !== undefined) {
            return client.assets.create(
              { source: "upload", fileId: args.fileId, ...name },
              options,
            );
          }
          throw new SpicyApiError("no source to save", { status: 400 });
        }),
    );

    server.registerTool(
      "spicyapi_asset_rename",
      {
        title: "Rename a saved SpicyAPI asset",
        description:
          "Change an asset's name. Its spicy://a/<id> uri stays the same, so model inputs that already use it keep working.",
        inputSchema: z.object({ assetId: assetIdSchema, name: z.string().min(1).max(80) }).strict(),
        outputSchema: resultOf(assetSchema),
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async ({ assetId, name }, ctx) =>
        safely(() => client.assets.update(assetId, { name }, { signal: ctx.mcpReq.signal })),
    );

    server.registerTool(
      "spicyapi_asset_delete",
      {
        title: "Delete a saved SpicyAPI asset",
        description:
          "Permanently delete one asset from the library this key reaches. Its spicy://a/<id> uri stops working in new requests at once and the stored file is removed; there is no undo. In a team library, developers can delete only what they saved. " +
          "Deleting does not give back today's allowance of new assets. Only delete an asset the user named. Requires a user confirmation round.",
        inputSchema: z.object({ assetId: assetIdSchema }).strict(),
        outputSchema: resultOf(assetDeletedSchema),
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async (args, ctx) =>
        requireUserConfirmation(
          "delete_asset",
          args,
          ctx,
          `Permanently delete asset ${args.assetId} from your asset library?`,
          async () => client.assets.delete(args.assetId, { signal: ctx.mcpReq.signal }),
        ),
    );

    server.registerTool(
      "spicyapi_assets_usage_get",
      {
        title: "Get SpicyAPI asset library plan and usage",
        description:
          "Return which library the key reaches (scope), the storage plan, what is stored against its limits, how many assets were saved today against the daily limit, and the next plan with how much more to top up. " +
          "Usage covers the owner's whole allowance, shared by their personal and team libraries; the top-up amounts are absent when scope.canTopUp is false. " +
          "Plans unlock with lifetime top-ups and never go down; byte values use binary units (500 MB = 524288000 bytes). Use it to explain a refused save.",
        inputSchema: emptySchema,
        outputSchema: resultOf(assetUsageSchema),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async (_args, ctx) => safely(() => client.assets.usage({ signal: ctx.mcpReq.signal })),
    );

    const characterUsage =
      "To use a character, put the uri (spicy://a/<id>) of its images, in the order given, into the reference image field of the model's input (spicyapi_model_get shows which field), and refer to them in the prompt the way that model's page describes. " +
      "Characters are created and edited on the web; these tools only read them. Older spicy://p/<id> persona references still resolve to the same images, in the personal library only.";

    server.registerTool(
      "spicyapi_characters_list",
      {
        title: "List SpicyAPI characters",
        description:
          "List the characters in the asset library this key reaches: named sets of images, each image an asset with its own uri. Newest first, one page at a time; pass nextCursor back as cursor to continue. " +
          "Pass assetId to find the characters that contain one asset. " +
          characterUsage,
        inputSchema: z
          .object({
            assetId: assetIdSchema
              .optional()
              .describe("Only the characters that contain this asset (ast_… or spicy://a/<id>)."),
            cursor: z.string().min(1).optional(),
            limit: z.number().int().min(1).max(100).default(20),
          })
          .strict(),
        outputSchema: resultOf(characterListSchema),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async ({ assetId, cursor, limit }, ctx) =>
        safely(() =>
          client.assets.characters.list({
            ...(assetId === undefined ? {} : { assetId }),
            ...(cursor === undefined ? {} : { cursor }),
            limit,
            signal: ctx.mcpReq.signal,
          }),
        ),
    );

    server.registerTool(
      "spicyapi_character_get",
      {
        title: "Get a SpicyAPI character",
        description:
          "Read one character with its images in order, each with its uri and a fresh private previewUrl (signed for at most 20 minutes; never store it). An unknown character and one outside this key's library both return 404. " +
          characterUsage,
        inputSchema: z
          .object({
            characterId: z
              .string()
              .min(1)
              .max(40)
              .describe("The character id from spicyapi_characters_list."),
          })
          .strict(),
        outputSchema: resultOf(characterSchema),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async ({ characterId }, ctx) =>
        safely(() => client.assets.characters.get(characterId, { signal: ctx.mcpReq.signal })),
    );

    server.registerResource(
      "spicyapi-documentation-index",
      "spicyapi://docs/index",
      {
        title: "SpicyAPI documentation index",
        description: "Verified first-party documentation topics and URLs.",
        mimeType: "application/json",
        cacheHint: { ttlMs: 300_000, cacheScope: "public" },
      },
      (uri) => ({
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(DOCUMENTATION, null, 2),
          },
        ],
      }),
    );
    server.registerResource(
      "spicyapi-openapi-contract",
      "spicyapi://contract/openapi",
      {
        title: "SpicyAPI public OpenAPI contract",
        description: "The package-pinned public API contract used to generate SDK types.",
        mimeType: "application/yaml",
        cacheHint: { ttlMs: 300_000, cacheScope: "public" },
      },
      async (uri) => ({
        contents: [
          { uri: uri.href, mimeType: "application/yaml", text: await readOpenApiContract() },
        ],
      }),
    );

    server.registerPrompt(
      "spicyapi_generation_workflow",
      {
        title: "Plan a safe SpicyAPI generation",
        description:
          "Build a workflow using the live model schema, confirmed task creation, and directly usable results.",
        argsSchema: z.object({ goal: z.string().min(1), model: z.string().optional() }),
      },
      ({ goal, model }) => ({
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: `Goal: ${goal}\n${model ? `Candidate model: ${model}\n` : ""}Use spicyapi_models_list to discover a model, then spicyapi_model_get only if its full live input schema is not already available. Do not invent fields. Call spicyapi_task_create directly: it obtains the exact quote and requests confirmation of the USD estimate and maximum charge. Use the separate quote tool only for price comparisons, and health/balance tools only when requested or diagnosing a problem. Preserve the logical idempotency key and accepted task ID. Prefer a verified webhook for long tasks; otherwise use bounded task_wait. A complete verified v2 webhook needs no extra task_get. Use ready output.assets[].url directly without sending the API key to storage; poll only for pending assets or expired URLs. Copy durable results to storage the user controls, or save the ones to reuse with spicyapi_asset_save and pass their spicy://a/ uri later; when the user mentions a file they saved before, find it with spicyapi_assets_list.`,
            },
          },
        ],
      }),
    );

    return server;
  };
}

export function createSpicyMcpServer(options: SpicyMcpFactoryOptions = {}): McpServer {
  return createSpicyMcpFactory(options)({ era: "modern" }) as McpServer;
}
