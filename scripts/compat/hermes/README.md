# Hermes companion for the 0.4.2 test branch

SKAZ does not install this patch automatically. The off-provider fallback tests use a separate copy of Hermes at `caafe5389ae585ef77387a962aee05b1bcf17029` with `fallback-policy.patch` (SHA-256 `757914b5e271d452154290b125eb65e417b9de8fae9915d0ad9c1e3a6b9706d3`). In a clean test checkout of that exact revision, run `git apply --check /absolute/path/to/fallback-policy.patch` before `git apply /absolute/path/to/fallback-policy.patch`. Do not apply it to a personal installation or use real provider credentials in the test.

Use the SKAZ-managed agent profile for this check. When the running executor cannot confirm the policy, SKAZ should reject the request before sending the prompt; selecting another agent must not resend it automatically. An unmanaged Hermes process can contact its configured primary endpoint for model metadata during startup, before the per-request policy is negotiated. Do not interpret a blocked prompt as a guarantee of no startup network traffic in an unmanaged profile.

The accompanying license is from the pinned Hermes source tree.
