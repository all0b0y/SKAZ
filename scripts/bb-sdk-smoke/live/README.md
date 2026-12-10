# Live BB SDK smoke

Use the pinned BB nightly in an isolated BB profile with a disposable data directory and one connected local host. The provider has to already be authenticated or otherwise usable through its native executable. The runner uses the stock BB SDK, the built-in provider, the scoped test plugin and the real SKAZ MCP server with a synthetic transcript. It creates a temporary `Agent Workspace/Background` project.

```sh
export BB_SERVER_URL=http://127.0.0.1:PORT
export BB_DATA_DIR=/private/tmp/DISPOSABLE_BB_DATA
export SKAZ_BB_SDK_FILE=/absolute/path/to/bb-app/dist/index.js
export SKAZ_BB_FIXTURE_PYTHON=/absolute/path/to/backend/.venv/bin/python
export PYTHONPATH="$PWD/backend/src"
node scripts/bb-sdk-smoke/live/run.mjs --provider PROVIDER --model MODEL --preflight
```

The launcher record must name this loopback origin and the same fixed nightly package. Use separate BB profiles for concurrent runs. The toolchain cache used by the fixture plugin path install must be present for offline startup.

| Provider | BB provider ID |
| --- | --- |
| Codex | `codex` |
| Hermes | `acp-hermes-agent` |
| OpenCode | `acp-opencode` |

Run `--preflight` for an enrollment snapshot without inference. Replace it with `--live` once the chosen provider and exact model have been authorized for a real turn. The runner sends a single turn asking the agent to use `skaz_get_fragment`. It checks that the new hidden thread stays out of the regular thread listing, finishes and returns both the exact source ref and a random tracking code the caller never sends in the prompt.
The Python fixture independently confirms the authenticated call completed with the bound tool, material and segment.
It sends only a source fingerprint on the runner's private receipt pipe.

Append `--approvals` only when authorized to perform the two additional harmless command checks.
Each uses a separate hidden thread under `accept-edits` and the selected harness's normal command policy.
The runner resolves only an actual matching native command interaction, using `deny` or `allow_once`
for the corresponding marker. For a native interaction, the marker must be absent before either decision,
absent after denial, and present after one-time approval. If the provider runs the command without an
observed approval request, the runner reports `executed_without_observed_approval` with no decision.
If neither a request nor a command effect is observed, the check remains unverified.

Use `--phase citation`, `--approvals --phase deny`, or `--approvals --phase allow_once` with
`--live` to run a specific phase without repeating the other provider turns.

Output is one JSON object per phase, with sanitized status codes and a source fingerprint. It omits provider payloads, credentials and generated answer text. On citation success the runner writes the IDs and workspace of the new disposable thread to a mode-0600 `skaz-live-citation-*.json` file inside the temporary BB data directory. The plugin configuration is removed when the Python fixture exits. Keep receipts out of the repository.


## OpenCode reconnect

The reconnect runner uses the confirmed free OpenCode model and the fixed signed
nightly to test two turns in one original BB thread. It launches a disposable
BB instance with a distinct local OpenCode service port and temporary HOME and
XDG roots. It stops that BB launcher after the first call, starts it again with
new ports, and issues one new turn on the original thread after rotating the
Python fixture address and grant. Before each boot it applies the same access
policy as packaged SKAZ, using the shipped `bb-policy.db` next to the runtime's
`node_modules`. It checks health, anonymous rejection and authenticated host
discovery through the stock SDK before sending a turn.

```sh
python3 scripts/bb-sdk-smoke/live/reconnect.py \
  --electron "/absolute/path/to/signed.app/Contents/MacOS/APP" \
  --sdk "/absolute/path/to/bb-app/dist/index.js" \
  --node "/absolute/path/to/node" \
  --opencode "/absolute/path/to/opencode" \
  --python "/absolute/path/to/backend/.venv/bin/python" \
  --backend "$PWD/backend/src" \
  --toolchain "/absolute/path/to/toolchain-0.28.2-4.3.0-4.3.0-4.3.0"
```

Add `--preflight-only` to verify those startup checks across both boots without
starting a native provider session or calling the model.

The runner requires the same BB thread and native OpenCode session, a distinct
source and authenticated MCP receipt per turn, and a new BB launcher and
Python endpoint. It performs one send per stage and never retries a send after
an unknown result. The temporary native configuration and sessions are scoped
to this run.
