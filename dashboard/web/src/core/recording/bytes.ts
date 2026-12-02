// Where the bytes of a recording come from: memory, a file picked by the user, or a URL read with range
// requests so that only the header and the chunks that are played get downloaded.

export interface ByteSource {
  /**
   * Reads `length` bytes from `offset`. The result is shorter when the source ends before; it may be a view
   * into a larger buffer.
   */
  read(offset: number, length: number): Promise<Uint8Array>;
}

export function bufferSource(data: ArrayBuffer | Uint8Array): ByteSource {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  return {
    read: (offset, length) => Promise.resolve(bytes.subarray(offset, offset + length)),
  };
}

/** A `File` or any other `Blob`: only the slices asked for are read. */
export function blobSource(blob: Blob): ByteSource {
  return {
    read: async (offset, length) => new Uint8Array(await blob.slice(offset, offset + length).arrayBuffer()),
  };
}

export type FetchLike = (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => Promise<Response>;

/**
 * A URL read with `Range` requests. A server that ignores ranges answers with the whole file: it is then kept
 * and sliced in memory, so the recording still plays (at the price of downloading all of it).
 */
export function urlSource(url: string, fetchLike: FetchLike = (input, init) => fetch(input, init)): ByteSource {
  let whole: Uint8Array | null = null;
  return {
    async read(offset, length) {
      if (whole) return whole.subarray(offset, offset + length);
      const response = await fetchLike(url, { headers: { Range: `bytes=${offset}-${offset + length - 1}` } });
      if (response.status === 206) return new Uint8Array(await response.arrayBuffer());
      // Past the end of the file there is nothing to read.
      if (response.status === 416) return new Uint8Array(0);
      if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
      whole = new Uint8Array(await response.arrayBuffer());
      return whole.subarray(offset, offset + length);
    },
  };
}
