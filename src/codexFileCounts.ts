/** An edit has one row per path. A redacted or missing path cannot identify a distinct file. */
export function countCodexFileEdits(rows: readonly { status?: string | null; path?: string | null }[]) {
  const edits = rows.filter(row => row.status === "completed");
  const paths = edits.map(row => row.path);
  return {
    edits: edits.length,
    paths: paths.every(path => path && !path.includes("[REDACTED:")) ? new Set(paths).size : null
  };
}
