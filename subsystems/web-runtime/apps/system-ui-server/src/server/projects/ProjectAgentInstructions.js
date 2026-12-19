/** Short, generated project-local routing. The installed ~/agents.md owns the platform manual. */
export function projectAgentInstructions({ id, title }) {
  const heading = String(title).replace(/[\r\n#`]/gu, " ").replace(/\s+/gu, " ").trim();
  return `# ${heading}: agent instructions

This is the AppMageOS Projects workspace \`${id}\`. Before durable work, run
\`os-cfg projects context --json\` and select this project if another is active.
For creator work, run \`os-cfg create context --project ${id} --phase <phase> --json\`
at discover, design, build, test, package, and share boundaries.

Read and edit user-owned source, assets, artifacts, tasks, and docs directly
when your filesystem tools are the best fit. Preserve Markdown/YAML metadata;
run \`os-cfg projects doctor ${id} --json\` after direct task/doc metadata edits.
Prefer \`os-cfg projects\` for shared task claims, guarded updates, status
moves, comments, idempotent retries, and activity. Keep source and assets in
project-owned or associated folders;
never relocate existing user files merely to organize them. Discover OS
capabilities with \`os-cfg commands --json\`, focused guides with
\`os-cfg docs list --json\`, and semantic app contracts with
\`os-cfg contracts app <appId> --json\`.

Record decisions in project docs and verification in tasks. Treat actions,
routines, and schedules as typed Automation artifacts; procedure Markdown is
guidance, not executable code. Check \`os-cfg create doctor --json\` before
claiming a creator job or release-ready package is supported.
`;
}
