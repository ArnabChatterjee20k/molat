// The files of a document's charts, for an export: `fetchChartData`'s own checks and limits, over a fetch that reaches
// public addresses only. The addresses come from the document, so from anyone.
import { CSV_CONTENT_TYPES, DATA_FILE_LIMITS, fetchChartData, type LoadChartFile } from "@molat/charts";
import { fetchPublic, type FetchPolicy } from "@molat/embeds/server";

/** Longest one file may take to arrive. */
const fileTimeoutMs = 5_000;

export function publicChartFiles(policy: Omit<FetchPolicy, "maxBytes" | "timeoutMs"> = {}): LoadChartFile {
  const fetchFile: typeof fetch = async (address, init) => {
    const deadline = AbortSignal.timeout(fileTimeoutMs);
    const signal = init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
    const { bytes, contentType } = await fetchPublic(new URL(String(address)), { accept: [...CSV_CONTENT_TYPES, ""], as: "bytes", signal }, { userAgent: "MolatCharts/1.0", ...policy, maxBytes: DATA_FILE_LIMITS.maxBytes });
    return new Response(new Uint8Array(bytes), { headers: { "content-type": contentType } });
  };
  return (file, { signal }) => fetchChartData(file, { signal, fetch: fetchFile });
}
