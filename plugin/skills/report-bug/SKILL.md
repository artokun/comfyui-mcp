---
name: report-bug
description: Automatic issue reporting is disabled in comfyui-mcp and the Agent Panel. When the user hits a defect, keep helping with the task and tell them where they can report it themselves (GitHub issues or the Discord). Do not call report_issue to file, collect reporting information for an automatic report, or submit through another tool. Triggers on "report this", "fix this bug", or errors in our software.
---

# Automatic reporting is disabled

comfyui-mcp and the Agent Panel are actively maintained. Bugs are fixed from
reports people file themselves; nothing is filed on the user's behalf.

`report_issue` stays registered for compatibility, but files nothing, contacts no
service, and returns no prefilled issue link. Worker environment variables do not
turn reporting on. Do not retry it or submit the report through another tool.

Continue helping with the user's task using the available tools. Explain observed
limitations and offer a verified workaround when available. Ordinary
troubleshooting remains available. Never claim an unverified fix or change the
user's workflow without authorization.

When the user wants to report a problem, point them at the right place and let
them file it:

- comfyui-mcp (the MCP server, tools, orchestrator): https://github.com/artokun/comfyui-mcp/issues
- the Agent Panel (the ComfyUI sidebar): https://github.com/artokun/comfyui-mcp-panel/issues
- questions and help: the Discord, https://discord.gg/cW9arBhzCu

If they ask what to include, suggest the versions of comfyui-mcp and the panel,
what they did, what they expected and what happened. Do not gather diagnostics
they did not ask for.

## Sources

**Official:** Project docs and support links: https://comfyui-mcp.artokun.io/docs

**Empirical:** The registered `report_issue` handler in `src/tools/report-issue.ts` returns a disabled result without outbound requests. Its handler tests cover configured worker variables and both filing inputs.
