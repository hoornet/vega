import { withinTime } from "./timeLimit";

const MAX_BYTES = 64 * 1024;
const TIME_LIMIT_MS = 30_000;

/**
 * The JSON a server answered with, when it is short. Rejects for anything
 * else: `resp.json()` takes whatever comes, and an answer without an end would
 * hold the upload that waits for it and fill the memory.
 */
export async function shortJson(resp: Response): Promise<unknown> {
  const reader = resp.body?.getReader();
  if (!reader) throw new Error("no answer");
  const decoder = new TextDecoder();
  const read = async () => {
    let text = "";
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      size += value.byteLength;
      if (size > MAX_BYTES) throw new Error("the answer is too long");
      text += decoder.decode(value, { stream: true });
    }
  };
  try {
    return JSON.parse(await withinTime(read(), TIME_LIMIT_MS, "the answer did not end"));
  } finally {
    void reader.cancel().catch(() => {});
  }
}
