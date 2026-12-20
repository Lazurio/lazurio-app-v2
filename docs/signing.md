# Signing Lazurio App

> **Historical v2 procedure.** Keep this for the [inventory](architecture/v2-boundary.md) only. No v2 release is planned. Do not provision identities, change access or run signing steps from this document. Statements below about account setup describe the original plan. See [packaging configuration](adr/0005-installers-updates-and-channels.md#packaging-configuration).

Lazurio App is signed by Lazurio's own identities: on macOS with a Developer ID Application certificate, with notarization, and on Windows with Microsoft's Artifact Signing. Until an identity is in place, `release.yml` builds exactly as before: Windows unsigned and the Mac ad hoc ([ADR 0005](adr/0005-installers-updates-and-channels.md), point 7). That needs the Environment the build names to exist; without it the release builds nothing (#29). Nothing secret goes into this repository, a log or a chat.

## Where the identities live

They are to live in the GitHub Environment **`lazurio-app-signing`** of `Lazurio/lazurio-app-v2`. Only the `build` job of `release.yml` uses it. **Neither that Environment nor the identities in it exist yet:** the Owner provisions them before the first published nightly. Until the Environment the build names exists, `release.yml` builds nothing: its `guard` job stops the run first (#29). Once it exists and holds no identity yet, a build is as before, Windows unsigned and the Mac ad hoc.

**Deployment refs:** set the Environment to `main` and the tags `v*`, so that no pull request and no other branch can read it.

**Which channels sign** is set by the repository variable `LAZURIO_APP_SIGNED_CHANNELS`. A build of a channel not in it takes the Environment `lazurio-app-unsigned`, which holds no identity, and builds as before; that Environment has to exist too.

- **`nightly stable`:** every nightly is signed. Whatever review lets into `main` comes out signed. `lazurio-app-signing` has no required reviewer, and Publication stays at the gate `lazurio-app-stable`.
- **`stable`:** only a stable build signs. Stable builds run from a nightly's tag. Give `lazurio-app-signing` a required reviewer, so that no build reaches the identities before someone approves it.
- **Unset**, as before the identities exist: both channels take `lazurio-app-signing`, as with `nightly stable`.
  - A build signs once that Environment holds a system's complete set.
  - Otherwise it builds as before, the Mac ad hoc. A partial set gives the step Signing identities' warning, and no name at all gives none.
  - Nothing fails on a missing identity.

  **The Owner sets the variable together with the identities**, for example to `nightly stable`. From then on a Mac build of a channel it names stops without the whole Developer ID (below).

**Create the Environment with these rules before adding a secret.** GitHub creates a missing Environment by itself, without any rules, when a job names it. The `guard` job of `release.yml` therefore checks that the build's Environment exists before the `build` job names it, and for `lazurio-app-signing` that its custom deployment policies allow **only** branch `main` and tag `v*` — a wildcard policy such as `*`, an extra ref pattern, or `protected_branches` fails the run (#29, #31). When a run publishes, `guard` applies the same exact-ref check to `lazurio-app-nightly` (branch `main` only) and `lazurio-app-stable` (tag `v*` only). Still check the policy yourself before adding a secret.

| Name                      | Kind     | What it is                                                                            |
| ------------------------- | -------- | ------------------------------------------------------------------------------------- |
| `CSC_LINK`                | secret   | the Developer ID Application certificate with its private key, a `.p12` in base64     |
| `CSC_KEY_PASSWORD`        | secret   | the `.p12`'s password                                                                 |
| `APPLE_API_KEY_P8`        | secret   | the App Store Connect API key for notarization, the `.p8` file's text                 |
| `APPLE_API_KEY_ID`        | secret   | that key's ID                                                                         |
| `APPLE_API_ISSUER`        | secret   | the issuer ID of the App Store Connect team                                           |
| `APPLE_TEAM_ID`           | variable | the Apple team, 10 characters; not secret                                             |
| `AZURE_TENANT_ID`         | variable | the Entra tenant of Artifact Signing                                                  |
| `AZURE_CLIENT_ID`         | variable | the app registration that GitHub's OIDC token signs in as; it has no secret           |
| `AZURE_SIGNING_ENDPOINT`  | variable | the account's endpoint, for example `https://weu.codesigning.azure.net`               |
| `AZURE_SIGNING_ACCOUNT`   | variable | the Artifact Signing account's name                                                   |
| `AZURE_SIGNING_PROFILE`   | variable | the certificate profile (Public Trust)                                                |
| `AZURE_SIGNING_PUBLISHER` | variable | the publisher exactly as in the certificate's subject; updates are checked against it |

- **A system signs only with its complete set:** a Mac with all five Apple secrets and `APPLE_TEAM_ID`, Windows with all six `AZURE_*` variables. With a partial set, as while someone enters them one by one, the build stays as before, and the step Signing identities names what is missing in a warning. With none of a system's names it says nothing.
- **On a Mac, a channel that signs fails without the whole Developer ID** (`scripts/mac-developer-id-required.sh`). When `LAZURIO_APP_SIGNED_CHANNELS` is set and names the build's channel, and a part is missing, the step Signing identities names it in an error and stops the run, so that no release of a signing channel goes out ad hoc. A channel the variable leaves out builds the Mac ad hoc as before.
- **Without the variable, nothing fails on it.** A missing or partial Developer ID builds the Mac ad hoc, as under Unset above.
- **Before a Mac build signs, the step Developer ID certificate opens the certificate with OpenSSL 3** (`scripts/developer-id-certificate.sh`). It stops the run with the reason:
  - when `CSC_LINK`, `CSC_KEY_PASSWORD` or `APPLE_TEAM_ID` is empty;
  - when `CSC_KEY_PASSWORD` does not open the certificate in `CSC_LINK`;
  - when the password opens it only without spaces or line ends;
  - when the certificate is not a Developer ID Application of `APPLE_TEAM_ID`;
  - when the certificate has expired.

  A certificate that expires within 30 days still signs, with a warning to renew it. `scripts/developer-id-certificate.test.ts` runs the script in CI on self-signed certificates made at each run, for each of these cases. No real identity is involved.

  The step seals the certificate again the way `security import` reads it, under a password of the run, in `RUNNER_TEMP` only. A `.p12` exported by OpenSSL 3 works that way too, and macOS would otherwise refuse it with the same words as a wrong password.

- **A Mac build that signs:**
  - The build then has hardened runtime and is notarized, and the ticket is stapled.
  - It carries `macSelfUpdate=true`, so that it updates itself through Squirrel.Mac.
  - The notary key exists as a file only on the runner, during the Package step.
- **A Windows build that signs** signs in to Azure with GitHub's OIDC token (`azure/login`) and holds no client secret.
- **The Signature step proves a signed build:**
  - on a Mac, that the authority is a Developer ID Application of the team `APPLE_TEAM_ID`, then `codesign --verify --deep --strict`, the Apple Events entitlement, `spctl --assess` and `xcrun stapler validate`. A build that kept its ad hoc signature fails the run;
  - on a Mac also the app inside the disk image a person downloads. The disk image itself is not signed. The step mounts it read-only, gives its app the same checks, and fails the run unless its `CDHash` equals the unpacked app's (#182);
  - on Windows, `Get-AuthenticodeSignature` on the installer.

## What the Apple account holder does

The account holder supplies these, in order:

1. **Accept the license and pay.** Only the account holder can. The membership then becomes active.
2. **Read the Team ID** in Membership details and put it in `APPLE_TEAM_ID`.
3. **Create the certificate on their own Mac.**
   - In Keychain Access, use Certificate Assistant → Request a Certificate…, saved to disk. The private key is made there and stays in their Keychain.
   - Upload the request at developer.apple.com → Certificates → Developer ID Application (G2).
   - Download the certificate and open it, so that it joins the key in the Keychain.
   - Export both as a `.p12` with a strong password.
   - Put the `.p12` in base64 in `CSC_LINK` and the password in `CSC_KEY_PASSWORD`.
4. **Create a team API key for notarization** in App Store Connect → Users and Access → Integrations → Team Keys, with the role Developer. Its `.p8` can be downloaded only once. Put its text in `APPLE_API_KEY_P8`, and the Key ID and the Issuer ID in the two secrets for them.
5. **Back up** the `.p12` with its password and the `.p8` in the Organization's vault, and keep a second copy offline.
   - A lost key means a new certificate.
   - Revoke the certificate only after a leak: a revoked Developer ID can stop releases already out from opening.

## Windows: Artifact Signing

These steps follow Microsoft's validation of the Organization's identity:

1. **Create a certificate profile** (Public Trust) in the Artifact Signing account.
2. **Register an app in Entra.**
   - Give it a federated credential for GitHub: repository `Lazurio/lazurio-app-v2`, Environment `lazurio-app-signing`.
   - Give it the role Certificate Profile Signer on the profile.
3. **Fill in the six `AZURE_*` variables.**

The first signed Windows build installs over an unsigned one. From then on the app refuses an update that is not signed by `AZURE_SIGNING_PUBLISHER`. Fill in the variables only with a verified certificate.
