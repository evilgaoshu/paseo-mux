import { isAbortedOrRetiredError, type RequestOptions } from "../backend/types.js";
import type { RexTransport } from "./core.js";
import { parseJsonSafe, parseRexBlobReadPayload, parseRexFormatPayload, type RawRexBlock } from "./parse.js";
import { CAPTURE_MAX_BUFFER_BYTES, REX_FORMAT_MAX_BYTES } from "./transport.js";

/**
 * Bounded read of a block's text: one `format` call, plus at most one `blob_read` of the last
 * `REX_FORMAT_MAX_BYTES` when there is more. `null` when the server reports no total size or the tail read comes back
 * short, so a partial window is never shown as the end of the screen.
 */
export async function captureRexViaFormat(
  transport: RexTransport,
  block: Pick<RawRexBlock, "sessionId" | "id">,
  params: { format: "text" | "vt"; unwrap: boolean },
  options: RequestOptions,
): Promise<string | null> {
  const call = async (method: string, args: Record<string, unknown>): Promise<unknown> => {
    try {
      const { stdout } = await transport.run(
        ["block", "call", "-s", block.sessionId, "-b", block.id, method, JSON.stringify(args)],
        { signal: options.signal, maxBuffer: CAPTURE_MAX_BUFFER_BYTES },
      );
      return parseJsonSafe(stdout);
    } catch (error) {
      if (isAbortedOrRetiredError(error)) throw error;
      return null;
    }
  };
  const formatArgs = { format: params.format, trim: true, max_bytes: REX_FORMAT_MAX_BYTES, ...(params.unwrap ? { unwrap: true } : {}) };
  const reply = parseRexFormatPayload(await call("format", formatArgs));
  if (!reply) return null;
  // Per schema: `id` is set only when more output remains (`eof` may be absent on older servers).
  if (reply.id === null || reply.eof === true) return reply.content;
  if (reply.total === null) return null;
  const headBytes = Buffer.byteLength(reply.content, "utf8");
  const offset = Math.max(headBytes, reply.total - REX_FORMAT_MAX_BYTES);
  const tail = parseRexBlobReadPayload(await call("blob_read", { id: reply.id, offset, max_bytes: reply.total - offset }));
  if (!tail || offset + Buffer.byteLength(tail.data, "utf8") < tail.total) return null;
  if (offset === headBytes) return reply.content + tail.data;
  // Seeking into the tail can cut its first line mid-character or mid-escape sequence: drop that line.
  const firstNl = tail.data.indexOf("\n");
  return firstNl === -1 ? tail.data : tail.data.slice(firstNl + 1);
}
