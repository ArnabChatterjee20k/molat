// The MCP endpoint: `POST /mcp/<documentId>` speaks JSON-RPC 2.0 so an agent can read, search and edit a document
// through the engine's agent operations, on the live room. See docs/connect-an-agent.md.
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  contentLength,
  contentText,
  createBlockId,
  createSchema,
  blockHash,
  createState,
  defaultSchemaSpec,
  findBlock,
  MAX_NESTING,
  readDoc as readAgentDoc,
  topLevelHash,
  runAgentEdit,
  schemaWithBlocks,
  searchDoc,
  agentLimits,
  type Actor,
  type AgentBlock,
  type Block,
  type BlockDefinition,
  type BlockEdit,
  type Doc,
  type EditorState,
  type JsonValue,
  type MolatError,
  type Operation,
  type Result,
  type Schema,
  type Selection,
} from "@molat/engine";
import { ChartError, chartBlock, chartSourceAttr, isChartSource, isChartUrlSource, parseChartSource, parseChartSourceInput, type ChartSource, type ChartTableSource, type ChartUrlSource } from "@molat/charts";
import { planSlideUpdate, readSlide, slidesOutline } from "@molat/present";
import { bindYDoc } from "@molat/sync";
import { commentLimits, refusalKind, type AgentCommentStore } from "./agent-comments.ts";
import { chartAttrs, chartAttrsFromSource, chartAttrsFromTable, chartsKeepingData, noCharts, type ChartAttrs } from "./mcp-charts.ts";
import type { ChartUrls } from "./chart-urls.ts";
import { allows, type Access, type Authorization, type Authorize } from "./auth.ts";
import { createDocumentReads } from "./document-reads.ts";
import { defaultLimits, TokenBucket, type Rate } from "./limits.ts";
import { logEvent } from "./log.ts";
import { readBody } from "./read-body.ts";
import { RoomFailedError, type Room } from "./room.ts";

/** An edit an agent made through MCP, reported to `McpOptions.onEdit`. */
export interface McpEdit {
  readonly documentId: string;
  /** The tool that made it, e.g. "replace_text". */
  readonly tool: string;
  /** Who made it: the principal's own kind (agents are tokens of kind "agent"), with the `Molat-Agent-Model` and `Molat-Run-Id` headers of the request. */
  readonly actor: Actor;
  /** The blocks the edit changed or created. */
  readonly blockIds: readonly string[];
}

export interface McpOptions {
  /** Custom blocks (from `defineBlock`): the server's schema includes them, and each of their commands is a `block_<command>` tool. */
  blocks?: readonly BlockDefinition[];
  /** Largest request body, in bytes. Larger ones are refused with 413. Default 1 MiB. */
  maxBodyBytes?: number;
  /** Calls one actor may make, across documents. Past it: HTTP 429. Default `defaultLimits.mcpRate`. */
  rate?: Rate;
  /**
   * Documents kept between calls so an unchanged one is not read again, in bytes of their encoded size across rooms.
   * Memory use is up to about seven times that. The last document read is always kept, so 0 doesn't turn this off. Default `defaultLimits.keptDocumentBytes`.
   */
  maxKeptDocumentBytes?: number;
  /**
   * How long a call waits for its document, in ms; past it the answer is `document_unavailable`. A document that is being
   * closed opens again only once its last edits are stored, so this is what a call meets while storage is down. Default 10 s.
   */
  documentWaitMs?: number;
  /**
   * Where comment threads are kept, as one actor sees them. With it, agents get `add_comment`; the thread's author is the
   * actor. Without it there is no such tool: this server keeps no threads of its own.
   */
  comments?: (actor: Actor) => AgentCommentStore;
  /** Called after each applied edit (not a dry run), for audit logs. A throw is logged and ignored. */
  onEdit?: (edit: McpEdit) => void;
}

/** What the route needs from the server around it. */
export interface McpRouteOptions extends McpOptions {
  authorize: Authorize;
  isDocumentId(id: string): boolean;
  /** Holds the document's room until `release` is called; null while the server is shutting down. */
  openRoom(documentId: string): { room: Promise<Room>; release(): void } | null;
  /** Fetches charts that follow a URL. Without it, those are refused. */
  readonly chartUrls?: Pick<ChartUrls, "read">;
  /** Called when a call is refused for its rate. */
  onRateLimited?(): void;
  /** Called each time a whole document is read out of its Yjs state. */
  onDocumentRead?(): void;
}

/** `result`, or a rejection when it takes longer than `ms`. */
async function within<T>(ms: number, result: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`not ready within ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([result, late]);
  } finally {
    clearTimeout(timer);
  }
}

export interface McpRoute {
  handle(request: IncomingMessage, response: ServerResponse, documentId: string): Promise<void>;
}

/** The protocol versions this endpoint speaks, newest first. */
const protocolVersions = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;
const defaultMaxBodyBytes = 1024 * 1024;
const defaultDocumentWaitMs = 10_000;
/** The envelope (request, params, arguments) wraps what the engine allows, which it checks again exactly. */
const maxRequestNesting = MAX_NESTING + 8;
/** The key of the top level in `expectedBlocks`. */
const rootKey = "$root";
const maxHeaderValue = /^[\x20-\x7e]{1,128}$/;

const errorCode = { parse: -32700, invalidRequest: -32600, methodNotFound: -32601, invalidParams: -32602, unavailable: -32000 } as const;

type Id = string | number | null;

interface ToolReply {
  readonly content: readonly { readonly type: "text"; readonly text: string }[];
  readonly structuredContent: unknown;
  readonly isError?: true;
}

interface CallContext {
  readonly documentId: string;
  readonly authorization: Authorization;
  readonly actor: Actor;
  readonly room: Room;
  /** The request's size in bytes: an edit cannot grow the document by much more than it. */
  readonly bodyBytes: number;
}

/** An edit ready to run: the state it is made against and the engine request. */
interface Planned {
  readonly state: EditorState;
  readonly request: Record<string, unknown>;
}

interface Tool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  /** What a principal needs to call it. */
  readonly access: Access;
  /** Whether a call with `suggest: true` needs only suggest access. */
  readonly canSuggest?: true;
  call(context: CallContext, args: Record<string, unknown>): Promise<ToolReply> | ToolReply;
}

/** The route, with its tools made once for the server's schema. */
export function createMcpRoute(options: McpRouteOptions): McpRoute {
  const maxBodyBytes = options.maxBodyBytes ?? defaultMaxBodyBytes;
  const rate = options.rate ?? defaultLimits.mcpRate;
  // The chart block is always in the schema, for the chart tools; a deployer's own "chart" block replaces it.
  const customBlocks = options.blocks ?? [];
  const schemaBlocks = customBlocks.some((block) => block.type === chartBlock.type) ? customBlocks : [chartBlock, ...customBlocks];
  const schema = createSchema(schemaWithBlocks(defaultSchemaSpec, schemaBlocks));
  // The chart tools write the chart block's own attrs; another "chart" block from a deployer may not take them.
  const ownChart = customBlocks.find((block) => block.type === chartBlock.type);
  const hasChartTools = ownChart === undefined || ownChart === chartBlock;
  const tools = makeTools(schema, options, hasChartTools).filter((tool) => hasChartTools || (tool.name !== "create_chart" && tool.name !== "update_chart"));
  const toolsByName = new Map(tools.map((tool) => [tool.name, tool]));
  /** Per actor; an entry goes once its bucket is full again, which gives nobody extra tokens. */
  const buckets = new Map<string, TokenBucket>();

  const takeCall = (actor: string): boolean => {
    if (buckets.size > 1000) for (const [key, bucket] of buckets) if (bucket.isFull()) buckets.delete(key);
    let bucket = buckets.get(actor);
    if (!bucket) buckets.set(actor, (bucket = new TokenBucket(rate)));
    return bucket.take(1);
  };

  async function handle(request: IncomingMessage, response: ServerResponse, documentId: string): Promise<void> {
    if (request.method !== "POST") return void send(response, 405, errorBody(null, errorCode.invalidRequest, "Use POST."), { allow: "POST" });
    if (!options.isDocumentId(documentId)) return void response.writeHead(404).end();
    const given = /^Bearer\s+(\S+)$/i.exec(request.headers.authorization ?? "")?.[1];
    const authorization = given === undefined ? null : await options.authorize(given, documentId);
    if (!authorization || (authorization.expiresAt !== undefined && Date.now() >= authorization.expiresAt)) {
      return void send(response, 401, errorBody(null, errorCode.unavailable, "A valid bearer token for this document is required."), { "www-authenticate": "Bearer" });
    }
    const version = request.headers["mcp-protocol-version"];
    if (version !== undefined && !protocolVersions.some((supported) => supported === version)) {
      return void send(response, 400, errorBody(null, errorCode.invalidRequest, `Unsupported MCP-Protocol-Version. Supported: ${protocolVersions.join(", ")}.`));
    }
    const model = request.headers["molat-agent-model"];
    const runId = request.headers["molat-run-id"];
    for (const value of [model, runId]) {
      if (value !== undefined && !(typeof value === "string" && maxHeaderValue.test(value))) {
        return void send(response, 400, errorBody(null, errorCode.invalidRequest, "Molat-Agent-Model and Molat-Run-Id must be 1 to 128 printable ASCII characters."));
      }
    }
    if (!takeCall(authorization.actor)) {
      options.onRateLimited?.();
      const retryAfter = String(Math.max(1, Math.ceil(1 / rate.perSecond)));
      return void send(response, 429, errorBody(null, errorCode.unavailable, "Too many calls; retry later."), { "retry-after": retryAfter });
    }
    const text = await readBody(request, maxBodyBytes);
    if (text === null) return void send(response, 413, errorBody(null, errorCode.invalidRequest, `The request is larger than ${maxBodyBytes} bytes.`), { connection: "close" });
    // Before parsing: a body of openers is refused in one linear pass over the text.
    if (nestsDeeperThan(text, maxRequestNesting)) {
      return void send(response, 400, errorBody(null, errorCode.invalidRequest, `The request nests deeper than ${maxRequestNesting} levels.`));
    }
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      return void send(response, 400, errorBody(null, errorCode.parse, "The request is not JSON."));
    }
    if (Array.isArray(message)) return void send(response, 400, errorBody(null, errorCode.invalidRequest, "Batches are not supported: send one request per call."));
    if (!isRecord(message) || message.jsonrpc !== "2.0") return void send(response, 400, errorBody(null, errorCode.invalidRequest, 'A request is a JSON object with "jsonrpc": "2.0".'));
    const hasId = Object.hasOwn(message, "id");
    const id = message.id;
    if (hasId && id !== null && typeof id !== "string" && typeof id !== "number") return void send(response, 400, errorBody(null, errorCode.invalidRequest, "id must be a string, a number or null."));
    // Notifications, and the client's answers to requests (this endpoint sends none), need no reply.
    if (typeof message.method !== "string") {
      if (!hasId && (Object.hasOwn(message, "result") || Object.hasOwn(message, "error"))) return void response.writeHead(202).end();
      return void send(response, 400, errorBody(hasId ? (id as Id) : null, errorCode.invalidRequest, "A request has a method."));
    }
    if (!hasId) return void response.writeHead(202).end();
    const method = message.method;
    const requestId = id as Id;
    const params = message.params;
    switch (method) {
      case "initialize": {
        const asked = isRecord(params) ? params.protocolVersion : undefined;
        const protocolVersion = protocolVersions.find((version) => version === asked) ?? protocolVersions[0];
        return void send(response, 200, resultBody(requestId, {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "molat-server", version: "0.0.0" },
          instructions:
            "Read blocks with read_document or search_document, which give each block's hash. Pass the hashes of every block an edit addresses in expectedBlocks. Use dryRun to check an edit first. On version_conflict, read again and retry. Pass suggest: true to propose an edit that someone accepts or rejects.",
        }));
      }
      case "ping":
        return void send(response, 200, resultBody(requestId, {}));
      case "tools/list": {
        const listed = tools.filter((tool) => allows(authorization.access, tool.canSuggest ? "suggest" : tool.access));
        return void send(response, 200, resultBody(requestId, { tools: listed.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) }));
      }
      case "tools/call": {
        if (!isRecord(params) || typeof params.name !== "string") return void send(response, 200, errorBody(requestId, errorCode.invalidParams, "tools/call needs params.name."));
        const tool = toolsByName.get(params.name);
        if (!tool) return void send(response, 200, errorBody(requestId, errorCode.invalidParams, `Unknown tool ${JSON.stringify(params.name.slice(0, 100))}.`));
        const args = params.arguments ?? {};
        if (!isRecord(args)) return void send(response, 200, errorBody(requestId, errorCode.invalidParams, "params.arguments must be an object."));
        const needed = tool.canSuggest && args.suggest === true ? "suggest" : tool.access;
        if (!allows(authorization.access, needed)) {
          const fix = tool.canSuggest && allows(authorization.access, "suggest") ? "Pass suggest: true to make the edit a suggestion, or use a token with edit access to this document." : `Use a token with ${needed} access to this document.`;
          return void send(response, 200, resultBody(requestId, failure({ code: "forbidden", message: `${tool.name} needs ${needed} access.`, fix })));
        }
        const actor: Actor = {
          // The principal's own kind (a token with none is a user): a client cannot make itself an agent.
          kind: authorization.kind ?? "user",
          id: authorization.actor,
          ...(typeof model === "string" ? { model } : {}),
          ...(typeof runId === "string" ? { runId } : {}),
        };
        const held = options.openRoom(documentId);
        if (!held) return void send(response, 503, errorBody(requestId, errorCode.unavailable, "The server is shutting down."));
        try {
          let room: Room;
          try {
            room = await within(options.documentWaitMs ?? defaultDocumentWaitMs, held.room);
          } catch (error) {
            logEvent("error", "mcp.document_load_failed", { documentId, error });
            return void send(response, 200, resultBody(requestId, failure({ code: "document_unavailable", message: "The document could not be loaded.", fix: "Retry later." })));
          }
          const reply = await tool.call({ documentId, authorization, actor, room, bodyBytes: Buffer.byteLength(text) }, args);
          return void send(response, 200, resultBody(requestId, reply));
        } catch (error) {
          logEvent("error", "mcp.tool_failed", { documentId, tool: tool.name, error });
          return void send(response, 200, resultBody(requestId, failure({ code: "internal_error", message: "The tool failed.", fix: "Retry; if it keeps failing, tell the operator." })));
        } finally {
          held.release();
        }
      }
      default:
        return void send(response, 200, errorBody(requestId, errorCode.methodNotFound, `Unknown method ${JSON.stringify(method.slice(0, 100))}.`));
    }
  }

  return { handle };
}

// Tools

const expectedBlocksSchema = {
  type: "object",
  description:
    'Block id -> hash, from read_document or search_document, for every block the edit addresses. Use "$root" with the rootHash of read_document when the edit gives a top-level index.',
  additionalProperties: { type: "string" },
} as const;
const dryRunSchema = { type: "boolean", description: "Check the edit and return what it would do, without changing the document." } as const;
const suggestSchema = {
  type: "boolean",
  description: "Make the edit a suggestion that someone accepts or rejects. Text and blocks suggested for removal stay in the document until then. Formatting can't be suggested.",
} as const;
const blockInputSchema = {
  type: "object",
  description: "A block: type, and as the type needs, attrs, content (inline runs { text, marks? } and atoms { type, attrs? }), children and extra. Leave out id to get a fresh one.",
  properties: {
    id: { type: "string" },
    type: { type: "string" },
    attrs: { type: "object" },
    content: { type: "array", items: { type: "object" } },
    children: { type: "array", items: { type: "object" } },
    extra: { type: "object" },
  },
  required: ["type"],
} as const;

const insertPlaceSchema = {
  type: "object",
  description: "Exactly one of { after: blockId }, { before: blockId } or { parentId: blockId | null, index: integer }.",
  properties: { after: { type: "string" }, before: { type: "string" }, parentId: { type: ["string", "null"] }, index: { type: "integer" } },
} as const;
const csvSchema = { type: "string", description: "CSV text with a header row. At most 262144 characters. Give this or tableId." } as const;
const chartSourceSchema = {
  type: "object",
  description:
    "Follow a table block of this document, { tableId, columns? }, or CSV at a public http(s) address, { url, refreshMinutes? }. A table's first row names the columns; columns lists the header names to draw (all when left out). The chart redraws when the table changes, and keeps its last data with a note if the table is deleted or no longer fits. Pass the table's hash in expectedBlocks. An address is fetched now, its first row names the columns, and again every refreshMinutes (5 to 10080, default 60) while the document is open; a fetch that fails keeps the last data. Everyone who can read the document can see the address, so don't put a secret in it. Give this, csv or tableId.",
  properties: { tableId: { type: "string" }, columns: { type: "array", items: { type: "string" } }, url: { type: "string", maxLength: 2048 }, refreshMinutes: { type: "integer", minimum: 5, maximum: 10080 } },
} as const;
const chartSpecSchema = {
  type: "object",
  description: 'A chart spec: { version: 1, type: "bar" | "line" | ..., x, y, ... } naming columns of the data. Leave out to get the best chart for the data.',
} as const;

const slideOptionsSchema = {
  headingLevel: { type: "integer", minimum: 1, maximum: 6, description: "Headings at this level or above start a slide. Default: the highest level the document has more than once, or 1." },
  splitOnRule: { type: "boolean", description: "Whether a horizontal rule starts a slide. Default true." },
  notesType: { type: "string", minLength: 1, maxLength: 100, description: 'Top-level blocks of this type are speaker notes. Default "notes".' },
} as const;

function makeTools(schema: Schema, options: McpRouteOptions, hasOwnCharts: boolean): Tool[] {
  const documents = createDocumentReads({
    schema: schema.spec,
    maxKeptBytes: options.maxKeptDocumentBytes ?? defaultLimits.keptDocumentBytes,
    ...(options.onDocumentRead ? { onRead: options.onDocumentRead } : {}),
  });

  /** Checks and applies an edit to the room's document, or only previews it for a dry run. */
  async function edit(context: CallContext, toolName: string, plan: (doc: Doc, isUnopened: boolean) => Result<Planned>): Promise<ToolReply> {
    // Read, plan and write without awaiting in between, so no other change comes between the document that was read and the edit.
    let state: Result<Planned>;
    let doc = documents.read(context.room);
    // A document nobody has opened has no blocks, which no state can hold: it gets its empty first block, written with the edit.
    let seed: Operation | undefined;
    let emptyHash: string | undefined;
    if (doc.blocks.length === 0) {
      emptyHash = topLevelHash(doc);
      const block = { id: createBlockId(() => false), type: schema.defaultBlock, content: [] };
      seed = { type: "insert_block", parentId: null, index: 0, block };
      doc = { blocks: [block] };
    }
    try {
      state = plan(doc, seed !== undefined);
    } catch (error) {
      logEvent("warn", "mcp.document_unreadable", { documentId: context.documentId, error });
      return failure({ code: "document_unreadable", message: "The document holds content this server cannot edit.", fix: "Open it in an editor to repair it." });
    }
    if (!state.ok) return failure(state.error);
    let request = state.value.request;
    // The agent read the empty document, so its hash of the top level stands for the one with the first block.
    const expected = request.expectedBlocks;
    if (seed !== undefined && isRecord(expected) && expected[rootKey] === emptyHash) {
      request = { ...request, expectedBlocks: { ...expected, [rootKey]: topLevelHash(doc) } };
    }
    const planned = runAgentEdit(state.value.state, request, context.actor);
    if (!planned.ok) return failure(planned.error);
    const { transaction, rootHash, dryRun, suggestions } = planned.value;
    const charts = hasOwnCharts ? chartsKeepingData(state.value.state.doc, planned.value) : noCharts;
    const chartIds = new Set(charts.blocks.map((block) => block.id));
    const blocks = [...planned.value.blocks.filter((block) => !chartIds.has(block.id)), ...charts.blocks];
    const view = { dryRun, actor: context.actor, blocks, rootHash, ...(suggestions ? { suggestions } : {}), ...(charts.notRefreshed > 0 ? { chartsNotRefreshed: charts.notRefreshed } : {}) };
    if (dryRun) return success({ ...view, ops: transaction.ops });
    const ops = [...(seed === undefined ? [] : [seed]), ...transaction.ops, ...charts.ops];
    const origin = { mcp: context.actor };
    let applied: { isApplied: boolean; isSaved: boolean };
    try {
      applied = await context.room.edit(origin, 2 * context.bodyBytes + (suggestions ? suggestionGrowth(transaction.ops) : 0) + charts.growth, (ydoc) => {
        const binding = bindYDoc(ydoc, { schema: schema.spec, onRemoteTransaction: () => {} });
        try {
          binding.applyOperations(ops, origin);
        } finally {
          binding.destroy();
        }
      }, context.actor);
    } catch (error) {
      if (!(error instanceof RoomFailedError)) throw error;
      return failure({ code: "document_unavailable", message: "The document could not take this edit.", fix: "Read the document again before you retry: part of the edit may be in it." });
    }
    if (!applied.isApplied) {
      if (charts.growth > 0) {
        return failure({
          code: "document_too_large",
          message: "The document has no room for the last data of the removed table in the charts that follow it.",
          fix: "Unlink those charts first (update_chart with source: null), then remove the table.",
          details: { chartIds: [...chartIds].slice(0, 20), chartCount: chartIds.size },
        });
      }
      return failure({ code: "document_too_large", message: "The document has no room for this edit.", fix: "Remove content first, or make the edit smaller." });
    }
    const blockIds = blocks.map((block) => block.id);
    logEvent("info", "mcp.edit", { documentId: context.documentId, tool: toolName, actor: context.actor.id, model: context.actor.model, runId: context.actor.runId, ops: transaction.ops.length });
    try {
      options.onEdit?.({ documentId: context.documentId, tool: toolName, actor: context.actor, blockIds });
    } catch (error) {
      logEvent("warn", "mcp.on_edit_failed", { documentId: context.documentId, error });
    }
    if (!applied.isSaved) {
      return failure({
        code: "not_saved",
        message: "The edit is in the open document, but it could not be stored.",
        fix: "Do not repeat it: the server keeps it and writes it when storage works again. Read the document later to check that it is there.",
        details: { ...view, opCount: transaction.ops.length },
      });
    }
    return success({ ...view, opCount: transaction.ops.length, saved: true });
  }

  /** Starts a comment thread in `store` and anchors it in the document. Nothing is stored unless the anchor fits the document as it is. */
  async function comment(context: CallContext, store: AgentCommentStore, args: Record<string, unknown>): Promise<ToolReply> {
    const { body, ...range } = args;
    if (typeof body !== "string" || body.trim() === "") return failure({ code: "invalid_request", message: "body must be the text of the comment.", fix: "Pass body as non-empty plain text." });
    const max = commentLimits.maxBodyChars;
    if (body.length > max) return failure({ code: "too_large", message: `The comment is longer than ${max} characters.`, fix: `Write at most ${max} characters.`, details: { field: "body", max } });
    let doc: Doc | undefined;
    const trial = await edit(context, "add_comment", (current) => {
      doc = current;
      return planOf("comment", { ...range, thread: "new", dryRun: range.dryRun === undefined || range.dryRun === false || range.dryRun })(current);
    });
    if (trial.isError || args.dryRun === true) return trial;
    // The trial has checked the block and the range.
    const block = findBlock(doc!, range.blockId as string)!;
    const text = contentText(block.content!).slice(range.from as number | undefined, range.to as number | undefined).replaceAll("\ufffc", "");
    let thread: string;
    try {
      const anchor = { quote: cut(text, commentLimits.maxQuoteChars), blockId: cut(block.id, commentLimits.maxBlockIdChars) };
      thread = (await within(options.documentWaitMs ?? defaultDocumentWaitMs, store.create(context.documentId, anchor, body.replace(/\p{Cs}/gu, "\ufffd")))).id;
    } catch (error) {
      const kind = refusalKind(error);
      logEvent("error", "mcp.comment_not_stored", { documentId: context.documentId, error });
      return failure({
        code: "comment_not_stored",
        message: kind === undefined ? "The comment store did not confirm the comment." : `The comment store refused the comment (${kind}).`,
        // Without an answer, the store may still have kept it.
        fix: kind === undefined ? "The comment may have been stored all the same: tell the person you work for, or have them look before you send it again." : kind === "offline" || kind === "unavailable" || kind === "rate-limited" ? "Retry later." : "Tell the operator, or the person you work for.",
        ...(kind === undefined ? {} : { details: { kind } }),
      });
    }
    const reply = await edit(context, "add_comment", planOf("comment", { ...range, thread }));
    if (!reply.isError) return success({ thread, ...(reply.structuredContent as object) });
    const { error } = reply.structuredContent as { readonly error: MolatError };
    if (error.code === "not_saved") return failure({ ...error, details: { thread, ...error.details } });
    return failure({
      code: "comment_not_anchored",
      message: "The comment is stored, but it could not be attached to the text.",
      fix: "Do not repeat it: people see it among the comments, with the words it was about.",
      details: { thread, cause: error.code },
    });
  }

  /**
   * The CSV a tool's `source` names by address, fetched before the edit; undefined for a call that gives no such source,
   * or gives other data too. `trial` is the edit as a dry run with other data: when it is refused, nothing is fetched.
   */
  async function fetchedSource(context: CallContext, args: Record<string, unknown>, trial: () => Promise<ToolReply>): Promise<FetchedSource | { readonly refusal: ToolReply } | undefined> {
    const { source: given, csv, tableId } = args;
    if (!isRecord(given) || !Object.hasOwn(given, "url") || csv !== undefined || tableId !== undefined) return undefined;
    let source: ChartUrlSource;
    try {
      source = parseChartSourceInput(given) as ChartUrlSource;
    } catch (error) {
      if (error instanceof ChartError) return { refusal: failure({ code: error.code, message: error.message, fix: "Pass source: { url, refreshMinutes? }." }) };
      throw error;
    }
    if (!options.chartUrls) return { refusal: failure({ code: "chart_urls_off", message: "This server does not fetch charts from URLs.", fix: "Fetch the data yourself and pass it as csv." }) };
    const tried = await trial();
    if (tried.isError) return { refusal: tried };
    const csvThere = await options.chartUrls.read(context.actor.id, context.documentId, source);
    return csvThere.ok ? { source, csv: csvThere.value } : { refusal: failure(csvThere.error) };
  }

  /** `context` with room for the data that was fetched, which is not in the request's own size. */
  const withRoomFor = (context: CallContext, fetched: FetchedSource | undefined): CallContext =>
    fetched ? { ...context, bodyBytes: context.bodyBytes + Buffer.byteLength(fetched.csv) } : context;

  /** The edit as a request of the engine, with the state it is made against. */
  const planOf =
    (kind: string, args: Record<string, unknown>) =>
    (doc: Doc): Result<Planned> => ({ ok: true, value: { state: createState({ schema, doc }), request: { ...args, kind } } });

  const tools: Tool[] = [
    {
      name: "read_document",
      description: "Reads blocks with their hashes: the blocks named in blockIds, or a page of blocks in document order (after, limit; next is the cursor for the following page). rootHash goes in expectedBlocks as $root. A block with a pending suggested change to its structure carries it as suggestion: { kind (insert, split, join, remove, move or set), suggestion id, author, from (the block a split came from), previous (the type and attrs before a set) }.",
      access: "read",
      inputSchema: {
        type: "object",
        properties: {
          blockIds: { type: "array", items: { type: "string" }, description: "Read these blocks. Leave out to read a page." },
          after: { type: "string", description: "Page: start after this block (the next of the previous page)." },
          limit: { type: "integer", minimum: 1, maximum: 500, description: "Page: blocks per page." },
        },
      },
      call: (context, args) => {
        const result = readAgentDoc(documents.read(context.room), args);
        return result.ok ? success(result.value) : failure(result.error);
      },
    },
    {
      name: "search_document",
      description: "Finds plain text in the document's text blocks. Each hit has the block id, the [from, to) range, the block's hash and a snippet. Offsets count UTF-16 units, as JavaScript string indexes do (most emoji take 2 or more), and each atom as 1.",
      access: "read",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", minLength: 1, maxLength: 1000 },
          caseSensitive: { type: "boolean", description: "Default false." },
          limit: { type: "integer", minimum: 1, maximum: 500, description: "Default 50." },
        },
        required: ["query"],
      },
      call: (context, args) => {
        const result = searchDoc(documents.read(context.room), args);
        return result.ok ? success(result.value) : failure(result.error);
      },
    },
    {
      name: "insert_blocks",
      description: "Inserts blocks next to a block (at.after or at.before) or at an index of a parent (at.parentId, null for the top level, and at.index).",
      access: "edit",
      canSuggest: true,
      inputSchema: {
        type: "object",
        properties: {
          at: {
            type: "object",
            description: "Exactly one of { after: blockId }, { before: blockId } or { parentId: blockId | null, index: integer }.",
            properties: { after: { type: "string" }, before: { type: "string" }, parentId: { type: ["string", "null"] }, index: { type: "integer" } },
          },
          blocks: { type: "array", items: blockInputSchema, minItems: 1 },
          suggest: suggestSchema,
          expectedBlocks: expectedBlocksSchema,
          dryRun: dryRunSchema,
        },
        required: ["at", "blocks", "expectedBlocks"],
      },
      call: (context, args) => edit(context, "insert_blocks", planOf("insert", args)),
    },
    {
      name: "replace_text",
      description: "Replaces the range [from, to) of one text block (default: all of it) with text, or with content to give marks and atoms. Text takes the marks of the first replaced character, except suggestion marks (insertion, deletion). Offsets count UTF-16 units, as JavaScript string indexes do (most emoji take 2 or more), and each atom as 1; one inside an emoji is refused with the offsets around it.",
      access: "edit",
      canSuggest: true,
      inputSchema: {
        type: "object",
        properties: {
          blockId: { type: "string" },
          from: { type: "integer", minimum: 0 },
          to: { type: "integer", minimum: 0 },
          text: { type: "string", description: "Plain replacement. Pass this or content." },
          content: { type: "array", items: { type: "object" }, description: "Replacement inlines: { text, marks? } runs and { type, attrs? } atoms." },
          suggest: suggestSchema,
          expectedBlocks: expectedBlocksSchema,
          dryRun: dryRunSchema,
        },
        required: ["blockId", "expectedBlocks"],
      },
      call: (context, args) => edit(context, "replace_text", planOf("replace", args)),
    },
    {
      name: "resolve_suggestions",
      description:
        "Accepts or rejects pending suggestions by id, all in one step. The ids are in what read_document returns: the suggestion field of a block, and the attrs of the insertion and deletion marks on text. Pass the hash of every block the suggestions change.",
      access: "edit",
      inputSchema: {
        type: "object",
        properties: {
          suggestions: { type: "array", items: { type: "string" }, minItems: 1, maxItems: agentLimits.expectedBlocks },
          accept: { type: "boolean", description: "true accepts the suggestions, false rejects them." },
          expectedBlocks: expectedBlocksSchema,
          dryRun: dryRunSchema,
        },
        required: ["suggestions", "accept", "expectedBlocks"],
      },
      call: (context, args) => edit(context, "resolve_suggestions", planOf("resolve", args)),
    },
    {
      name: "slides_outline",
      description:
        "Lists the document's slides as a deck: index, id, title, block ids and whether there are speaker notes. A heading at headingLevel or above (by default the highest level the document has more than once; the answer says which) or a horizontal rule starts a slide; blocks of type notes are speaker notes. The deck is the document without its pending suggestions; hasSuggestions marks the slides that have some. A page lists at most 500 block ids in all: it ends early (see next), and a slide with more has its ids cut (idsTruncated).",
      access: "read",
      inputSchema: { type: "object", properties: { ...slideOptionsSchema, from: { type: "integer", minimum: 0, description: "Page: first slide index (the next of the previous page)." }, limit: { type: "integer", minimum: 1, maximum: 500 } } },
      call: (context, args) => {
        const result = slidesOutline(documents.read(context.room), args);
        return result.ok ? success(result.value) : failure(result.error);
      },
    },
    {
      name: "slides_read",
      description: "Reads one slide by index, as the audience sees it (without pending suggestions; read_document shows them): its title, body and notes blocks with hashes, and the expectedBlocks to pass to slides_update.",
      access: "read",
      inputSchema: { type: "object", properties: { index: { type: "integer", minimum: 0 }, ...slideOptionsSchema }, required: ["index"] },
      call: (context, args) => {
        const result = readSlide(documents.read(context.room), args);
        return result.ok ? success(result.value) : failure(result.error);
      },
    },
    {
      name: "slides_update",
      description:
        "Replaces one slide's title text, its body blocks, or both, in one undoable step. Notes and rules of the slide stay. Pass the expectedBlocks of slides_read. Body blocks may not be a heading at the split level, a horizontal rule or notes. A slide without a title keeps at least one body block (give a title to clear its body). A body too large for one update is refused with too_large and field body: change the title alone, or edit the body with patch_document. A title or body with pending suggestions is refused with suggestions_pending.",
      access: "edit",
      inputSchema: {
        type: "object",
        properties: {
          index: { type: "integer", minimum: 0 },
          title: { type: "string", maxLength: 1000, description: "New title text. Adds a heading when the slide has none." },
          body: { type: "array", items: blockInputSchema, description: "The slide's new body blocks (empty to clear it)." },
          ...slideOptionsSchema,
          expectedBlocks: expectedBlocksSchema,
          dryRun: dryRunSchema,
        },
        required: ["index", "expectedBlocks"],
      },
      call: (context, args) =>
        edit(context, "slides_update", (doc, isUnopened) => {
          // An unopened document has no slides, as slides_read says; the empty first block an edit adds is not one.
          const request = planSlideUpdate(isUnopened ? { blocks: [] } : doc, args);
          return request.ok ? { ok: true, value: { state: createState({ schema, doc }), request: request.value } } : request;
        }),
    },
    {
      name: "patch_document",
      description: "Applies a list of Molat operations (insert_inline, remove_inline, add_mark, remove_mark, insert_block, remove_block, move_block, set_block, split_block, merge_block) in one step: all apply or none does. Offsets count UTF-16 units, as JavaScript string indexes do (most emoji take 2 or more), and each atom as 1; one inside an emoji is refused with the offsets around it.",
      access: "edit",
      canSuggest: true,
      inputSchema: {
        type: "object",
        properties: {
          ops: {
            type: "array",
            maxItems: 1000,
            items: {
              type: "object",
              properties: {
                type: {
                  type: "string",
                  enum: ["insert_inline", "remove_inline", "add_mark", "remove_mark", "insert_block", "remove_block", "move_block", "set_block", "split_block", "merge_block"],
                },
              },
              required: ["type"],
            },
          },
          suggest: suggestSchema,
          expectedBlocks: expectedBlocksSchema,
          dryRun: dryRunSchema,
        },
        required: ["ops", "expectedBlocks"],
      },
      call: (context, args) => edit(context, "patch_document", planOf("patch", args)),
    },
    {
      name: "create_chart",
      description:
        "Inserts a chart block next to a block (at.after or at.before) or at an index of a parent. Give the data as csv (a header row, then one line per row), as tableId (the data of a table block whose first row names the columns, taken once), or as source (a table block or a CSV address the chart follows). Leave out spec to get the best chart for the data. A csv, a table or a spec that does not draw fails with the chart error's code (for example unknown_column) and message.",
      access: "edit",
      inputSchema: {
        type: "object",
        properties: {
          at: insertPlaceSchema,
          csv: csvSchema,
          tableId: { type: "string", description: "The id of a table block to draw from once, without following it. Pass its hash in expectedBlocks. Give this, csv or source." },
          source: chartSourceSchema,
          spec: chartSpecSchema,
          expectedBlocks: expectedBlocksSchema,
          dryRun: dryRunSchema,
        },
        required: ["at", "expectedBlocks"],
      },
      call: async (context, args) => {
        const { at, csv, tableId, source, spec, ...rest } = args;
        if (spec !== undefined && !isRecord(spec)) return failure(invalidSpec);
        const planWith = (attrs: ChartAttrs, doc: Doc, more: object = {}): Result<Planned> => ({ ok: true, value: { state: createState({ schema, doc }), request: { ...rest, ...more, kind: "insert", at, blocks: [{ type: "chart", attrs }] } } });
        const fetched = await fetchedSource(context, args, () => edit(context, "create_chart", (doc) => planWith(anyChart, doc, { dryRun: true })));
        if (fetched && "refusal" in fetched) return fetched.refusal;
        return edit(withRoomFor(context, fetched), "create_chart", (doc) => {
          const made = chartFrom(doc, csv, tableId, source, spec, rest.expectedBlocks, fetched);
          return made.ok ? planWith(made.value, doc) : made;
        });
      },
    },
    {
      name: "update_chart",
      description:
        "Changes a chart block's data (csv, tableId or source), its spec, or both, in one undoable step. What you leave out stays as it is (a chart that follows a table keeps following it and takes the table's current data; one that follows a URL keeps following it, without a new fetch), and the spec must still fit the data. Giving csv or tableId makes the chart stop following its source; source: null does the same and keeps the data. Pass the chart's hash in expectedBlocks. Fails with the chart error's code and message when the chart does not draw.",
      access: "edit",
      inputSchema: {
        type: "object",
        properties: {
          blockId: { type: "string", description: "The chart block." },
          csv: csvSchema,
          tableId: { type: "string", description: "The id of a table block to draw from once, without following it. Pass its hash in expectedBlocks too. Give at most one of csv, tableId and source." },
          source: { ...chartSourceSchema, type: ["object", "null"] },
          spec: chartSpecSchema,
          expectedBlocks: expectedBlocksSchema,
          dryRun: dryRunSchema,
        },
        required: ["blockId", "expectedBlocks"],
      },
      call: async (context, args) => {
        /** The edit, or without `fetched` a dry run of it that leaves the data as it is. */
        const planWith = (doc: Doc, fetched: FetchedSource | undefined, isTrial: boolean): Result<Planned> => {
          const { blockId, csv, tableId, source, spec, ...rest } = args;
          const stale = typeof blockId === "string" ? staleBlock(doc, blockId, rest.expectedBlocks) : undefined;
          if (stale) return { ok: false, error: stale };
          const chart = typeof blockId === "string" ? findBlock(doc, blockId) : undefined;
          if (!chart || chart.type !== "chart") return { ok: false, error: { code: "block_not_found", message: "No chart block with that id.", fix: "Read the document again to get current block ids.", details: { blockId: typeof blockId === "string" ? blockId.slice(0, 100) : null } } };
          if (csv === undefined && tableId === undefined && source === undefined && spec === undefined) return { ok: false, error: { code: "invalid_request", message: "Nothing to change.", fix: "Pass csv, tableId, source, spec, or a mix." } };
          const current = chart.attrs as { csv?: unknown; spec?: unknown; source?: unknown } | undefined;
          if (spec !== undefined && !isRecord(spec)) return { ok: false, error: invalidSpec };
          const nextSpec = spec === undefined ? current?.spec : spec;
          // What is left out stays: the stored CSV and spec are checked against whatever changed.
          let made: Result<ChartAttrs>;
          const replacesData = csv !== undefined || tableId !== undefined || (source !== undefined && source !== null);
          if (!replacesData && isRecord(chart.attrs) && chart.attrs.file !== undefined && chart.attrs.file !== null) {
            // Data in an attached file is read by the editor's own chart, not here, so the spec can't be checked against it.
            return { ok: false, error: { code: "invalid_request", message: "This chart's data is an attached file, which this tool cannot read.", fix: "Pass csv, tableId or source to replace the file, or change the spec in the editor." } };
          }
          if (isTrial) {
            made = { ok: true, value: anyChart };
          } else if (replacesData) {
            made = chartFrom(doc, csv, tableId, source ?? undefined, nextSpec, rest.expectedBlocks, fetched);
          } else {
            made = chartFromKept(doc, current?.csv, source === null ? undefined : current?.source, nextSpec);
          }
          if (!made.ok) return made;
          // Data from csv or a table without `source` unlinks the chart.
          const attrs: Record<string, JsonValue> = { ...chart.attrs, ...made.value };
          if (made.value.source === undefined) delete attrs.source;
          if (replacesData) delete attrs.file;
          const op = { type: "set_block", blockId: chart.id, attrs };
          return { ok: true, value: { state: createState({ schema, doc }), request: { ...rest, ...(isTrial ? { dryRun: true } : {}), kind: "patch", ops: [op] } } };
        };
        const fetched = await fetchedSource(context, args, () => edit(context, "update_chart", (doc) => planWith(doc, undefined, true)));
        if (fetched && "refusal" in fetched) return fetched.refusal;
        return edit(withRoomFor(context, fetched), "update_chart", (doc) => planWith(doc, fetched, false));
      },
    },
  ];

  // Each command of each custom block: its edit is applied like a patch, with the caller's hashes.
  const taken = new Set(tools.map((tool) => tool.name));
  for (const block of options.blocks ?? []) {
    for (const [commandName, command] of block.commands) {
      const name = `block_${commandName}`;
      if (taken.has(name)) throw new Error(`MCP tool ${name} is defined twice`);
      taken.add(name);
      tools.push({
        name,
        description: `Runs the "${commandName}" command of the "${block.type}" block. Pass its arguments in args.`,
        access: "edit",
        inputSchema: {
          type: "object",
          properties: {
            args: { type: "object", description: `Arguments of ${commandName}.` },
            selectBlockId: { type: "string", description: "Run the command with the caret at the end of this text block (or this block selected). Default: the start of the document." },
            expectedBlocks: expectedBlocksSchema,
            dryRun: dryRunSchema,
          },
          required: ["expectedBlocks"],
        },
        call: (context, args) => {
          const { args: commandArgs = {}, selectBlockId, ...rest } = args;
          if (!isRecord(commandArgs)) return failure({ code: "invalid_request", message: "args must be an object.", fix: "Pass the command's arguments as an object." });
          if (selectBlockId !== undefined && typeof selectBlockId !== "string") return failure({ code: "invalid_request", message: "selectBlockId must be a block id.", fix: "Pass the id of a block." });
          return edit(context, name, (doc) => {
            const state = createState({ schema, doc });
            let selection: Selection = state.selection;
            if (selectBlockId !== undefined) {
              const target = findBlock(doc, selectBlockId);
              if (!target) return { ok: false, error: { code: "block_not_found", message: "No block with that id.", fix: "Read the document again to get current block ids.", details: { blockId: selectBlockId } } };
              const end = target.content ? contentLength(target.content) : 0;
              selection = target.content
                ? { kind: "text", anchor: { blockId: target.id, offset: end }, head: { blockId: target.id, offset: end } }
                : { kind: "blocks", blockIds: [target.id] };
            }
            let made: Result<BlockEdit>;
            try {
              made = command({ doc, selection, schema, createBlockId: () => createBlockId((candidate) => findBlock(doc, candidate) !== undefined) }, commandArgs);
            } catch (error) {
              logEvent("warn", "mcp.command_threw", { documentId: context.documentId, command: commandName, error });
              return { ok: false, error: { code: "command_failed", message: `The command ${commandName} failed.`, fix: "Check its arguments. If they are right, tell the operator: a command returns operations and must not change context.doc." } };
            }
            if (!made.ok) return made;
            const ops: unknown = made.value?.ops;
            if (!Array.isArray(ops)) return { ok: false, error: { code: "command_failed", message: `The command ${commandName} returned no operations.`, fix: "Check its arguments." } };
            // The command's operations are applied as a patch, with the caller's hashes.
            return { ok: true, value: { state, request: { ...rest, kind: "patch", ops } } };
          });
        },
      });
    }
  }
  if (options.comments) {
    const { comments } = options;
    tools.push({
      name: "add_comment",
      description:
        "Starts a comment thread on the range [from, to) of one text block (default: all of it). The document's text does not change. Offsets count as in replace_text. Returns the thread's id. A dry run shows the anchor with the thread id \"new\".",
      access: "comment",
      inputSchema: {
        type: "object",
        properties: {
          blockId: { type: "string" },
          from: { type: "integer", minimum: 0 },
          to: { type: "integer", minimum: 0 },
          body: { type: "string", minLength: 1, maxLength: commentLimits.maxBodyChars, description: "What the comment says, as plain text." },
          expectedBlocks: expectedBlocksSchema,
          dryRun: dryRunSchema,
        },
        required: ["blockId", "body", "expectedBlocks"],
      },
      call: (context, args) => comment(context, comments(context.actor), args),
    });
  }
  return tools;
}

/** A `version_conflict` when the caller's hash of a block is not the block's hash now (or the block is gone), checked before the block is read. Nothing when the caller gave no hash. */
function staleBlock(doc: Doc, id: string, expectedBlocks: unknown): MolatError | undefined {
  if (!isRecord(expectedBlocks) || !Object.hasOwn(expectedBlocks, id)) return undefined;
  const expected = expectedBlocks[id];
  const block = findBlock(doc, id);
  if (!block) return { code: "version_conflict", message: `Block ${JSON.stringify(id.slice(0, 100))} no longer exists.`, fix: "Read the document again and recompute the operations.", details: { blockId: id.slice(0, 100), expected, actual: null } };
  const actual = blockHash(block);
  if (actual === expected) return undefined;
  return { code: "version_conflict", message: `Block ${JSON.stringify(id.slice(0, 100))} changed since it was read.`, fix: "Read the block again and recompute the edit.", details: { blockId: id.slice(0, 100), expected, actual } };
}

const invalidSpec: MolatError = { code: "invalid_request", message: "spec must be an object.", fix: "Pass a chart spec object, or leave it out." };

/** A chart to try an edit with before its data is fetched. */
const anyChart: ChartAttrs = { csv: "Name,Value\nA,1\n", spec: { version: 1, type: "column", x: "Name", y: ["Value"] } };

/** A source that names an address, and the CSV that was there. */
interface FetchedSource {
  readonly source: ChartUrlSource;
  readonly csv: string;
}

/** The attrs of a chart from a tool's `csv`, `tableId` or `source` and `spec`, or the chart error that stops it: its code and message as the charts package gives them. */
function chartFrom(doc: Doc, csv: unknown, tableId: unknown, source: unknown, spec: unknown, expectedBlocks: unknown, fetched?: FetchedSource): Result<ChartAttrs> {
  const invalid = (message: string, fix: string): Result<ChartAttrs> => ({ ok: false, error: { code: "invalid_request", message, fix } });
  if ([csv, tableId, source].filter((value) => value !== undefined).length !== 1) return invalid("Give the data as csv, as tableId or as source: exactly one.", "Pass csv, or the id of a table block as tableId, or source: { tableId } or { url }.");
  if (spec !== undefined && !isRecord(spec)) return { ok: false, error: invalidSpec };
  try {
    if (fetched) return { ok: true, value: { ...chartAttrs(fetched.csv, spec, true), source: chartSourceAttr(fetched.source) } };
    if (source !== undefined) {
      const followed = parseChartSourceInput(source) as ChartTableSource;
      const checked = requireTableHash(doc, followed.tableId, expectedBlocks);
      if (checked) return checked;
      return chartAttrsFromSource(doc, followed, spec);
    }
    if (tableId === undefined) {
      if (typeof csv !== "string") return invalid("csv must be text.", 'Pass { csv: "a,b\\n1,2" }.');
      return { ok: true, value: chartAttrs(csv, spec) };
    }
    if (typeof tableId !== "string") return invalid("tableId must be a block id.", "Pass the id of a table block.");
    const checked = requireTableHash(doc, tableId, expectedBlocks);
    if (checked) return checked;
    return chartAttrsFromTable(doc, tableId, spec);
  } catch (error) {
    if (error instanceof ChartError) return { ok: false, error: { code: error.code, message: error.message, fix: "Pass a CSV with a header row and a spec that follows the chart spec and names columns of the CSV." } };
    throw error;
  }
}

/** A failure when the edit does not carry the table's current hash, else undefined. The table is read in this same step as the edit, so its hash makes the edit fail if the table changed since the agent read it. */
function requireTableHash(doc: Doc, tableId: string, expectedBlocks: unknown): Result<ChartAttrs> | undefined {
  if (!isRecord(expectedBlocks) || !Object.hasOwn(expectedBlocks, tableId)) {
    return { ok: false, error: { code: "expected_blocks_missing", message: `The edit gives no hash for the table "${tableId.slice(0, 100)}".`, fix: "Read the table and pass its hash in expectedBlocks.", details: { blockIds: [tableId.slice(0, 100)] } } };
  }
  const stale = staleBlock(doc, tableId, expectedBlocks);
  return stale ? { ok: false, error: stale } : undefined;
}

/**
 * The attrs of a chart whose data is left as it is and whose spec may change. A chart that follows a table takes the
 * table's data as it is now when the table can be read. When it cannot, or when the chart follows a URL, the chart keeps
 * its stored data and its source.
 */
function chartFromKept(doc: Doc, csv: unknown, keptSource: unknown, spec: unknown): Result<ChartAttrs> {
  try {
    let source: ChartSource | undefined;
    if (keptSource !== undefined && isChartSource(keptSource as JsonValue)) source = parseChartSource(keptSource);
    if (source && !isChartUrlSource(source)) {
      const live = chartAttrsFromSource(doc, source, spec);
      if (live.ok) return live;
    }
    if (typeof csv !== "string") return { ok: false, error: { code: "invalid_request", message: "The chart has no data to check the spec against.", fix: "Pass csv, tableId or source." } };
    const kept = chartAttrs(csv, spec, true);
    return { ok: true, value: source ? { ...kept, source: keptSource as JsonValue } : kept };
  } catch (error) {
    if (error instanceof ChartError) return { ok: false, error: { code: error.code, message: error.message, fix: "Pass a CSV with a header row and a spec that follows the chart spec and names columns of the CSV." } };
    throw error;
  }
}

/**
 * About how many bytes suggestions add to the document beyond what the request holds: one short removal can mark many
 * stretches of text (about 15 bytes each), and every suggested block carries its author.
 */
function suggestionGrowth(ops: readonly Operation[]): number {
  let bytes = 0;
  for (const op of ops) {
    const suggestion = op.type === "set_block" ? op.suggestion : op.type === "insert_block" ? op.block.suggestion : undefined;
    bytes += suggestion ? Buffer.byteLength(JSON.stringify(suggestion)) : 24;
  }
  return bytes;
}

/** At most `max` UTF-16 units of `text`, without half a character at the end. */
function cut(text: string, max: number): string {
  return text.slice(0, max).replace(/\p{Cs}$/u, "");
}

// Replies

function success(value: unknown): ToolReply {
  return { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value };
}

/** A tool error: the engine's error as it is (code, message, fix, details), with one field renamed to what the request calls it. */
function failure(error: MolatError): ToolReply {
  // The limit on blocks a patch removes names no request field; the request field it limits is `ops`.
  const details =
    error.code === "too_large" && error.details?.field === "removed blocks" ? { ...error.details, field: "ops", limit: "removed blocks" } : error.details;
  const shown: MolatError = { ...error, ...(details !== undefined ? { details } : {}) };
  return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: shown }) }], structuredContent: { error: shown } };
}

function resultBody(id: Id, result: unknown): unknown {
  return { jsonrpc: "2.0", id, result };
}

function errorBody(id: Id, code: number, message: string): unknown {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function send(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers }).end(JSON.stringify(body));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether JSON text nests objects and lists deeper than `max`. One linear pass; strings are skipped, so their contents don't count. */
export function nestsDeeperThan(text: string, max: number): boolean {
  let depth = 0;
  let isInString = false;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (isInString) {
      if (unit === 0x5c) i++;
      else if (unit === 0x22) isInString = false;
    } else if (unit === 0x22) {
      isInString = true;
    } else if (unit === 0x5b || unit === 0x7b) {
      if (++depth > max) return true;
    } else if ((unit === 0x5d || unit === 0x7d) && depth > 0) {
      depth--;
    }
  }
  return false;
}
