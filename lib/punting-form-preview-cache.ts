import "server-only";

import { v2Rows } from "@/lib/v2-explorer";

type QueryOptions = Parameters<typeof v2Rows>[1];

type QueryResult = Awaited<ReturnType<typeof v2Rows>>;

export function createPuntingFormPreviewCache() {
  const cache = new Map<
    string,
    Promise<QueryResult>
  >();

  async function readRows(
    table: string,
    options: QueryOptions = {},
  ): Promise<QueryResult> {
    const key = JSON.stringify([
      table,
      options,
    ]);

    const existing = cache.get(key);

    if (existing) {
      return existing;
    }

    const pending = v2Rows(table, options);

    cache.set(key, pending);

    try {
      return await pending;
    } catch (error) {
      cache.delete(key);
      throw error;
    }
  }

  return {
    readRows,
  };
}
