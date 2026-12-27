export function sortGroups(groups) {
  return [...groups].sort((a, b) =>
    (b.lastMessageAt || 0) - (a.lastMessageAt || 0)
    || a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
}
