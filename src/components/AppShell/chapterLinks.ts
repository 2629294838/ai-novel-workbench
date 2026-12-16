// Only keep a per-tab pointer. Never store manuscript text in navigation preferences.
export function rememberChapter(
  project: string,
  chapter?: string,
  plan?: string,
  storage?: Pick<Storage, "setItem" | "removeItem">,
) {
  try {
    const key = "workbench:chapter:" + project;
    const query: Record<string, string> | undefined = chapter
      ? { chapterId: chapter }
      : plan
        ? { plan }
        : undefined;
    const store = storage ?? sessionStorage;
    if (query) store.setItem(key, new URLSearchParams(query).toString());
    else store.removeItem(key);
  } catch {
    /* Session storage is optional. */
  }
}
export function writingUrl(project: string, storage?: Pick<Storage, "getItem">) {
  const path = "/projects/" + project + "/workbench";
  try {
    const params = new URLSearchParams((storage ?? sessionStorage).getItem("workbench:chapter:" + project) || "");
    for (const key of ["chapterId", "plan"]) {
      const id = params.get(key);
      if (id) return path + "?" + new URLSearchParams({ [key]: id });
    }
  } catch {
    /* Use the new chapter route. */
  }
  return path;
}

// Number-only queries prioritize exact chapter numbers. Keep title matches below them.
export function matchingChapters<T extends { title: string; globalNumber: number }>(rows: T[], query: string) {
  const search = query.trim().toLowerCase();
  if (!search) return rows;
  const number = search.match(/^(?:第\s*)?(\d+)(?:\s*章)?$/)?.[1];
  const exact: T[] = [];
  const other: T[] = [];
  for (const row of rows) {
    if (number && row.globalNumber === Number(number)) exact.push(row);
    else if (row.title.toLowerCase().includes(search)) other.push(row);
  }
  return [...exact, ...other];
}
