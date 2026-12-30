# opencode-quench

Connect [OpenCode](https://opencode.ai) to [Quench](https://github.com/DeeStiz/quench)
on the same Mac. Choose a model by context size and reasoning level. The plugin
can shorten long documentation reads, interrupt repeated lookups and register
background checks in T3 Code. Each feature can be turned off separately.

## Install

Use Node.js 22.13 or newer and OpenCode 2. Tested with OpenCode 2.6.6.
Start Quench on `http://127.0.0.1:8090/v1` first. No npm dependencies are needed.

```sh
git clone https://github.com/DeeStiz/opencode-quench.git
cd opencode-quench
node cli.js install
opencode models | grep '^quench/'
```

By default, the installer uses `$XDG_CONFIG_HOME/opencode`, falling back to
`~/.config/opencode`. Back up your configuration before installing. For T3
Code, use the directory containing the OpenCode driver's own `opencode.json`.
For example, if that driver already runs with an isolated XDG configuration:

```sh
profile="$HOME/.config/t3-quench/config/opencode"
node cli.js install "$profile"
```

Use the same optional directory argument on all commands below. The installer
doesn't register a driver in T3 Code. If you already use a standalone
`t3-wait.js` or the Quench Glimmer context hook, move it outside the plugins
directory or remove its plugin entry to avoid running two copies.
Start a fresh OpenCode session after installation.

## Catalog and updates

Installation gets model IDs, input modalities, tools, context limits, output
reserves and reasoning choices from `/v1/opencode/models`. It writes the
`quench` provider to `opencode.json`, replacing Quench's standard gateway
discovery entry with explicit models. This makes context labels and variants
available to T3 Code. A new file selects the first model. Existing defaults,
provider restrictions and other providers stay in place. Make sure any
provider allowlist includes `quench`.

Use a plain JSON profile. An existing literal provider key is used only at the
loopback endpoint. Environment placeholders are not expanded. Custom endpoints,
custom discovery settings, malformed catalogs and conflicting edits stop the
sync. An unavailable server leaves the last catalog on disk.

- `node cli.js sync` refreshes just the catalog.
- `node cli.js watch` refreshes immediately and every 15 minutes while running.
  It retries failed refreshes on the next interval. Stop it with Ctrl-C.
  Alternatively, run `sync` from your existing scheduler.
- After pulling an update or changing hook settings, rerun `node cli.js install`.
- `node cli.js uninstall` removes the managed plugin loader. Stop scheduled
  syncs separately. It keeps the model list, settings and versioned
  `quench-runtime` modules. To undo configuration changes, restore your backup.
  When no sessions use the modules, you can delete the runtime directory.

Sync keeps a private `opencode.json.quench-managed.json` file beside the config.
It records only generated model entries and the default selected by the installer.
An unchanged entry follows server renames, capability updates and removals.
Editing an entry pins it, including its limits. If an automatically selected
default disappears, sync picks another available model. A user-selected
default stays in place. Back up and restore the two files together.

On the first sync of a legacy profile, entries matching the generated format
and the model ID or current display name are adopted. Check for older aliases
you want to remove, since a retired alias can look like a custom name.

## Settings

Place an optional `quench-plugin.json` alongside `opencode.json`.
The following values are the defaults.

```json
{
  "contextLabel": true,
  "t3Wait": true,
  "loopProtection": true,
  "context": true,
  "contextModels": ["Muse-Glimmer-1.5-30B-INT4", "Muse-Glimmer-1.5-30B-Quench4"],
  "previewChars": 4000,
  "stableReads": false,
  "reasoning": true,
  "efforts": {},
  "budgets": {}
}
```

**Reasoning.** Selecting a variant sends its advertised effort. Leaving it on
Default preserves the Quench launch profile. To set a fallback or a Qwen4
token target for a particular model, use its exact catalog ID without the
`quench/` prefix. For example:

```json
{
  "efforts": {"Qwen4-35B-A3B-abliterated-oQ4-mtp": "low"},
  "budgets": {"Qwen4-35B-A3B-abliterated-oQ4-mtp": {"low": 512, "high": 2048}}
}
```

An explicit effort wins over a fallback. A matching budget can accompany
that effort. Existing thinking controls or budgets are preserved. The plugin
checks `/v1/models/{id}` without credentials when an override may apply.
If it cannot confirm support, the request passes through unchanged.
Budget values are positive integers up to 1,048,576 or `"unlimited"`.
The server's context and completion limits still apply. Setting `reasoning`
to false disables plugin overrides and leaves native variants available.

**Repeated lookups.** On an exact repeat of a two- or three-step lookup cycle,
three identical lookups, or two with the same long progress text, the plugin
asks for an answer with tools off for one request. Calls and results must
match. This can cut a deliberate recheck short. New input, edits, shell
commands, explicit tool requirements and recognized partial previews break
the sequence.

**Context.** For listed models, large unbounded README and docs Markdown
reads get a labeled preview with later headings. Use explicit offset and
limit to see omitted lines. The hook also reduces repeated grep output,
overlapping documentation reads and duplicate marked build instructions
in outgoing context. The original session stays intact. `previewChars` sets
the preview target in UTF-16 units (512 to 135000). `stableReads` lowers the
preview threshold from 10000 to 4096 and excludes large results from
overlap references. Disable `context` to send the full results.

**T3 Code.** The plugin exposes the namespaced T3 background wait tool to
OpenCode and registers matching shell IDs through normal tool dispatch. The
local step has a `call_t3wait_oq_` ID. It runs only for the Quench provider
when a single T3 wait tool and the shell are available. No additional model
generation is needed for registration. OpenCode delivers completion
notifications independently, including failures.

Automatic registration recognizes common finite checks such as `make test`,
`cargo test`, `npm run build` and `bash check-plugin.sh`. Command matching is
heuristic. Services, watches, code-mode calls and unknown commands are skipped
when recognized. For other required work, register the actual shell ID with
the T3 wait tool. The plugin never executes shell commands. T3 controls
sidebar placement. Grouped, pinned or snoozed threads can stay outside Working.

## Test

`npm test` runs model-free unit tests. `npm run test:opencode` launches
isolated local OpenCode processes with a scripted provider and a test MCP peer.
It exercises repeated lookups, a baseline without the plugin, successful and
failed background checks, and watch mode. It needs the `opencode` CLI on PATH.

For a live check, start an ungrouped T3 thread with the Quench provider. Have
it run a finite background check, end its first turn and report the result on
notification. Verify the wait matches the shell ID, the pending task is awaited
and the thread resumes and clears the task when the check exits.

## License

Apache-2.0. The context hook adapts [Quench's Glimmer hook](https://github.com/DeeStiz/quench/tree/main/tools/opencode-glimmer).
The reasoning and loop controls draw on [hermes-quench](https://github.com/DeeStiz/hermes-quench).
