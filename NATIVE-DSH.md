# Using DeepSeek Harness in the Agent Panel

Select **DSH** to run [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)
through the Agent Client Protocol (ACP). This requires matching versions of
comfyui-mcp and the Agent Panel that both include DSH. You can keep your
existing provider without installing DSH.

## Set up the MCP host

1. Install Node.js on the machine running the MCP orchestrator. Check the
   engine requirement for the DSH version you intend to use. For example,
   `@deepseek-ai/dsh@0.3.0-rc.4` requires Node `^24.22.3 || >=26.13.1`.
   An npm installation uses the Node executable running the orchestrator.
2. Follow the [DSH installation instructions](https://github.com/deepseek-ai/deepseek-harness)
   for your system. For an npm installation, run `npm install -g @deepseek-ai/dsh`.
   Configure a provider and model for the DSH **acp** profile under the
   account that runs the orchestrator. Run `dsh --profile acp --help` there
   to check the installation.
3. Restart the orchestrator if its PATH or environment changed. Open the
   panel, select **DSH**, and connect. The picker uses the profile's model
   list. A saved selection or `PANEL_AGENT_BACKEND=dsh` can also select DSH.

The host running ComfyUI may be a different machine. Its onboarding check is
advisory. Finding a CLI says nothing about a provider's login or billing.
Configure credentials in DSH. Avoid pasting them into a panel conversation.

| Host setting | Behavior |
| --- | --- |
| `COMFYUI_MCP_DSH_BIN` | Absolute path to a trusted executable or JavaScript entry. Windows npm shims resolve to the package's Node entry without running the shim in a shell. |
| `COMFYUI_MCP_DSH_HOME` | Absolute DSH data directory. Defaults to `DSH_HOME`, then `~/.dsh`. |
| `DSH_PERMISSION_MODE` | The adapter requests read-only local tool execution by default. Set `workspace-write` on the host for DSH workspace writes. Inherited full access is discarded. |
| `COMFYUI_MCP_TOOL_MODE` | DSH uses compact tool discovery by default. `full` exposes individual tools and increases context usage. |

Automatic discovery checks for the npm package to avoid the unrelated Unix
distributed shell. Explicit executables and custom DSH profiles run as the
orchestrator user. Use only installations and plugins you trust. DSH may
initialize its profile, store conversations and run installed plugins.
Model discovery opens and closes an empty session. The CLI may keep it.
The adapter sends the selected model in a temporary launch patch and leaves
your saved profile configuration alone.

## What a turn can do

- ComfyUI MCP and panel tools retain their existing access to the graph,
  queue and files. The DSH local tool permission mode governs a different
  set of operations. For eligible ACP approval requests the panel shows the
  action and arguments. Choose **Reject** or **Allow once**. Unmatched
  requests, hidden arguments, timeouts and disconnections grant no approval.
- A new session receives panel instructions once. The optional
  `panel.persona.dsh` override shares an 8 KiB budget with environment and
  tool instructions. Shorten the override if that limit is exceeded.
- DSH advertises the models and reasoning levels it supports. Switching
  models can restart the CLI to negotiate image input while resuming the
  same session. Switching providers is a separate conversation.
- Messages, tool results and previews can go to the model provider selected
  in DSH. Its pricing and data handling apply. A model switch may share
  previous turns with the newly selected provider.

## Images and recovery

The original stays in ComfyUI. Each attachment supplies its filename,
subfolder and storage type. For a vision route the adapter can add up to
four JPEG previews, at most 1024 pixels on the long side with a 512-pixel
fallback. The combined Base64 budget is 768 KiB per turn. Each input is
limited to 12 MiB and 64 megapixels. Expired downloads, decoding failures,
excess images, text-only routes and blind mode use file references alone.
A reference lets the agent use the asset in a graph. It cannot see the
pixels from a reference alone.

These limits bound new previews. Existing history and provider-specific
request limits still apply. The adapter makes one ACP prompt call per turn.
If a connection fails after submission, inspect the existing queue and
history by prompt ID before asking for another generation. The next user
message attempts to restore the original session after a disconnect.
A failed restore surfaces an error. It does not create a replacement chat.
To use blind mode with a previously image-bearing conversation, start a
fresh conversation so prior pixels cannot be sent on resume.

## Verification

Run `npm ci`, `npm run build` and `npm test`. The DSH tests use local
fixtures. The integration was also exercised with DSH 0.3.0-rc.4 and
Node 24.24.0 on macOS and Windows against a loopback model endpoint.
Hosted providers can enforce different image and usage limits.
