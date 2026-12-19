// Only standalone code spans are examples. Prose, filenames and shell snippets
// are not parsed as commands; authoritative IDs remain generated from source.
export function semanticGuideExampleFindings(markdown, commandIds, { topicIds = [] } = {}) {
  const known = new Set(commandIds);
  const topics = new Set(topicIds);
  const namespaces = new Set([...known].map(id => id.split(".")[0]));
  const findings = [];
  for (const match of markdown.matchAll(/`([a-z][a-z0-9-]*(?:\.[a-z0-9-]+)+)`/gu)) {
    const id = match[1];
    if (namespaces.has(id.split(".")[0]) && !known.has(id) && !topics.has(id)) findings.push(id);
  }
  return [...new Set(findings)].sort();
}
