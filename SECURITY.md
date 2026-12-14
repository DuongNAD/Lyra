# Security Policy

## Supported versions

No LIVA release has been published yet: the repository has no `v1.0.0` tag or
GitHub release (the only tag is `demo-2026-07`). Reports are handled against the
current `main` branch. Archived Node.js/Python backends are unsupported.

## Reporting a vulnerability

Do not open a public issue for a suspected vulnerability. Use GitHub's
**Security** tab and choose **Report a vulnerability** to submit a private
security advisory to the maintainers of
[DuongNAD/Lyra](https://github.com/DuongNAD/Lyra/security/advisories/new).

Include the commit you tested, operating system, reproduction steps, expected
impact, and any proof-of-concept material needed to confirm the issue. Do not
include real user secrets, memory-database contents, conversation transcripts,
or model credentials.

## Response targets

- Acknowledgement: within 3 business days.
- Initial assessment and severity: within 7 business days.
- Status update: at least every 14 days until resolution.

Resolution time depends on severity and release risk. The maintainers will
coordinate disclosure and credit with the reporter after a fix is available.

## Scope

In scope:

- The Rust native core (`liva-native-core` and the crates under `crates/`) and
  the Tauri desktop application (`liva-desktop/src-tauri`).
- Command authorization and IPC boundaries: Tauri commands
  (`native_ipc_call`, `native_ipc_call_stream`, `voice_interrupt`), the
  JSON-lines protocol of the standalone core over stdin/stdout, and the opt-in
  OpenAI-compatible HTTP API (`LIVA_OPENAI_PORT`, bound to `127.0.0.1` unless
  `LIVA_SERVER_HOST` is changed). The WebSocket gateway on port 8002 was removed
  in commit `f041c08` and is no longer in scope.
- Local data encryption, the DPAPI device-key store and recovery key,
  credential storage (Stronghold), model/artifact hash checks, and installer
  packaging.
- Desktop automation (`crates/liva-cua`): permission modes, the kill switch and
  the audit log.
- Opt-in network integrations: the Telegram bot (`TELEGRAM_BOT_TOKEN`) and
  external MCP servers (`LIVA_TOOL_CALLING_SERVERS`).
- Opt-in Lyra Cup companion link (Body Link v1): the TLS 1.3 / mTLS server in
  `liva-native-core` (`LIVA_CUP_ENABLE`, disabled by default, default bind
  `127.0.0.1:9443`), the protocol crate (`crates/liva-body-link`), the
  Raspberry Pi bridge service (`crates/liva-cup-bridge`), SPAKE2 pairing,
  encrypted trust storage (`cup_trust.enc`), Windows Private-network firewall
  guards, the GPIO17 hardware mic-mute gate, and WLED SSRF filtering.

Out of scope:

- Archived or retired Node.js/Python backend code.
- Code behind the `experimental` Cargo feature of `liva-native-core`
  (`evolution/`, `passive/`, `agent/dispatcher.rs`). It is excluded from the
  default build. `passive/` installs system-wide keyboard and mouse hooks and
  must not be enabled in a build given to users until a consent gate exists.
- Social engineering, denial of service requiring physical access, and reports
  that only identify an outdated dependency without a working impact path.
- Secrets or model files that a user intentionally exposes outside LIVA's data
  directory or supported credential storage.

## Lyra Cup (Body Link v1)

Lyra Cup connects a local Raspberry Pi companion device to LIVA Desktop over a
single LAN TCP/TLS 1.3 connection initiated only by the Cup. Security controls
currently implemented on `main` are documented in:

- [Body Link v1 protocol specification](docs/04-ke-hoach/10-body-link-spec.md)
  — 12-byte framed binary protocol, mutual TLS 1.3 certificate fingerprint
  pinning, SPAKE2 6-digit pairing (120 s TTL, single attempt before code
  invalidation), and nested JSON-RPC MCP rules.
- [Crate `liva-body-link`](docs/02-thanh-phan/09-liva-body-link.md) — pure-Rust
  wire codec, TLS verifiers, and SPAKE2 pairing implementation.
- [Crate `liva-cup-bridge`](docs/02-thanh-phan/10-liva-cup-bridge.md) — Pi-side
  loopback bridge (`127.0.0.1:9444`, `0600` session token), bridge-level GPIO17
  hardware mic-mute gate blocking `MIC_IN` frames independently of the browser,
  and WLED SSRF endpoint validation (blocks loopback, link-local, public IPs,
  and HTTP redirects).
- [Lyra Cup user guide](docs/03-phat-trien-van-hanh/06-huong-dan-nguoi-dung-coc-lyra.md)
  and [deployment guide](deploy/cup/README.md) — pairing, unpairing, state
  purge (`--purge-state`), and systemd service hardening.

Current boundaries and limitations on `main`:

- The Body Link server is **disabled by default** (`LIVA_CUP_ENABLE` unset) and
  binds to loopback (`127.0.0.1:9443`) unless explicitly configured. Windows
  LAN binding rejects `0.0.0.0` / `Public` profiles and restricts the firewall
  rule to `Private` / `localsubnet`.
- The Cup camera tool (`cup_take_photo`) is **disabled by default in v1**
  (`DEFAULT_CAMERA_TOOL_ENABLED = false`).
- Multi-user speaker identification is not implemented yet, and end-to-end
  validation on physical Raspberry Pi 5 hardware is still in progress.

## Safe harbor

Good-faith research that avoids privacy violations, data destruction, service
disruption, and access beyond what is necessary to demonstrate the issue is
welcome. Allow reasonable time for remediation before public disclosure.
