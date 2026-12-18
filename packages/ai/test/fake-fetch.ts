import { readFileSync } from "node:fs";

export type RecordedCall = { url: string; headers: Record<string, string>; body: any; signal: AbortSignal | undefined };

export type FakeFetch = {
  fetch: typeof fetch;
  calls: RecordedCall[];
  /** True once the response body stream was cancelled by the reader. */
  readonly bodyCancelled: boolean;
};

export function fixture(name: string): string {
  return readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
}

/**
 * A fetch that never touches the network: it records the request and serves `text` (or raw
 * bytes) as the response body, `chunkSize` bytes per read, so events and UTF-8 characters split across reads.
 */
export function fakeFetch(
  text: string | Uint8Array,
  options: { status?: number; chunkSize?: number; crlf?: boolean; maxOutputLimit?: number } = {},
): FakeFetch {
  const calls: RecordedCall[] = [];
  let bodyCancelled = false;
  const bytes =
    typeof text === "string" ? new TextEncoder().encode(options.crlf ? text.replace(/\n/g, "\r\n") : text) : text;
  const chunkSize = options.chunkSize ?? 7;

  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const signal = init?.signal ?? undefined;
    signal?.throwIfAborted();
    calls.push({
      url: String(input),
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: JSON.parse(String(init?.body)),
      signal,
    });
    const requested = outputLimitOf(calls.at(-1)?.body);
    if (options.maxOutputLimit !== undefined && requested !== undefined && requested > options.maxOutputLimit) {
      // Real endpoints reject an output limit above the model's maximum.
      const error = { type: "error", error: { type: "invalid_request_error", message: `max_tokens: ${requested} > ${options.maxOutputLimit}` } };
      return new Response(JSON.stringify(error), { status: 400, headers: { "content-type": "application/json" } });
    }
    let offset = 0;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        signal?.addEventListener("abort", () => {
          try {
            controller.error(signal.reason);
          } catch {
            // Already closed.
          }
        });
      },
      pull(controller) {
        if (offset >= bytes.length) {
          controller.close();
          return;
        }
        controller.enqueue(bytes.slice(offset, offset + chunkSize));
        offset += chunkSize;
      },
      cancel() {
        bodyCancelled = true;
      },
    });
    return new Response(body, { status: options.status ?? 200, headers: { "content-type": "text/event-stream" } });
  };

  return {
    fetch: fetchImpl as typeof fetch,
    calls,
    get bodyCancelled() {
      return bodyCancelled;
    },
  };
}

function outputLimitOf(body: any): number | undefined {
  return body?.max_tokens ?? body?.max_completion_tokens ?? body?.generationConfig?.maxOutputTokens;
}

export async function collect<T>(events: AsyncIterable<T>): Promise<T[]> {
  const result: T[] = [];
  for await (const event of events) result.push(event);
  return result;
}
