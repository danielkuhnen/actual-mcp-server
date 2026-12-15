// Fiwell fork patch (not upstream): the four limited searches leave out raw_synced_data, the bank's
// raw JSON for an imported transaction. It is about 1.3k characters per row, so a 100-row answer
// reached about 130k characters in a chat client. Upstream discusses it in
// agigante80/actual-mcp-server#888; drop this file and its four callers once that is decided.
export function withoutRawSyncedData<T extends object>(row: T): Omit<T, 'raw_synced_data'> {
  const copy = { ...row } as T & { raw_synced_data?: unknown };
  delete copy.raw_synced_data;
  return copy;
}
