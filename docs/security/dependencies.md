# Third-party code: policy and inventory

The platform keeps runtime dependencies to a minimum. Each one must clear the review below before it is added.

## Accepted runtime dependencies

| Package | Pinned version | Published | Why | Review |
|---|---|---|---|---|
| `@simplewebauthn/server` | `14.1.0` (exact) | 2026-11-06 | Passkey (WebAuthn) verification. Writing this cryptography ourselves is riskier than using a widely used, maintained library. | `npm audit --omit=dev`: 0 vulnerabilities at install. Installed with `--ignore-scripts`. Brings 24 transitive packages (`@peculiar/*`, `@levischuck/tiny-cbor`, `@hexagon/base64`, `reflect-metadata`), all listed in `package-lock.json`. |

Version policy: a new release is adopted only after it is at least 14 days old, passes `npm audit`, and its changelog is read. Updates are proposed, never applied automatically.

## Rules for the passkey library surface

Only four functions are used (`generateRegistrationOptions`, `verifyRegistrationResponse`, `generateAuthenticationOptions`, `verifyAuthenticationResponse`). All checks live in `services/api/passkeys.js`, which:

- fails closed until `NIRAPAD_RP_ID` and an `https://` (or localhost) `NIRAPAD_PUBLIC_ORIGIN` are set;
- requires user verification on every ceremony;
- accepts each challenge once, bound to its purpose, for 5 minutes;
- refuses a signature counter that does not increase.

## What this does not verify

Registration asks for `attestation: 'none'`. The server checks that the passkey is user-verified and signed by the key it stored. It does not check the device make or model against manufacturer attestation data. Doing that needs the FIDO metadata service and a policy on which authenticators are allowed. That is a separate decision.
