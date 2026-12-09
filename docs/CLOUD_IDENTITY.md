# Cloud identity for managed runs

Bunyaad never stores cloud keys. Each run gets a short-lived OIDC token from Bunyaad's issuer
(`https://<your-domain>`, keys at `/.well-known/jwks.json`). The token's subject is bound to the
organization, project, environment and **execution phase**:

```
org:<org-slug>:project:<project-name>:env:<environment>:phase:plan    # plan, drift, plan phase of apply/destroy
org:<org-slug>:project:<project-name>:env:<environment>:phase:apply   # only after the exact plan was approved
```

The token also carries the claims `phase`, `run_kind`, `run_id`, `org`, `project` and `environment`.

**Why two identities:** a plan runs customer-controlled code (providers and external data sources) before anyone approves anything. So each environment needs two identities:
- a **read-only plan identity**, trusted only for `:phase:plan`;
- a **write (apply) identity**, trusted only for `:phase:apply`.

Identities come in complete pairs. Bunyaad refuses to save an apply identity without a plan identity, or a plan identity without an apply identity. Azure also needs the tenant and subscription IDs, and GCP the workload identity provider and service-account emails. An environment saved before this rule with only one identity cannot plan (`identity_unsafe`) or apply. Bunyaad never falls back to the write identity, and the write identity is not even part of a plan job.

## Managed runs vs self-hosted runners
| | Managed (Bunyaad's runners) | Self-hosted runner pool |
|---|---|---|
| Cloud access | Only the phase-bound OIDC identity above | Your runner's own credentials |
| Read-only plans | Enforced as far as described below | **Not enforced by Bunyaad.** Your credentials, your rules |
| Stored keys, provider credentials | Refused | Allowed |
| OCI, DigitalOcean | Refused (`unsupported_managed`) | Supported |

### What managed runs refuse (`static_credentials`)
A managed run gets cloud access only through Bunyaad's identity. Bunyaad refuses a run, and refuses to save a variable, if the project could bring its own long-lived credentials instead:
- **Environment variables** (they become `TF_VAR_*`) whose name is a cloud credential (`aws_secret_access_key`, `ARM_CLIENT_SECRET`, `google_credentials`, `do_token` and similar), or whose value is one: an AWS access key, a Google service-account key or credential file, a Google OAuth token, an Azure client secret or a DigitalOcean token.
- **Provider settings** that pick other credentials or another identity:
  - `aws`: `access_key`, `secret_key`, `token`, `profile`, shared credential/config files, `assume_role`, `assume_role_with_web_identity`, custom STS or metadata endpoints;
  - `azurerm`, `azuread`, `azapi`: client ID/secret/certificate, OIDC token settings, `use_cli`, `use_msi`, AKS workload identity;
  - `google`, `google-beta`: `credentials`, `access_token`, service-account impersonation.

  Role chaining is refused too: otherwise the read-only role could assume a write role.
- **Files** with credential values, and credential or CLI configuration files (`.aws/`, `.azure/`, `.config/gcloud/`, `.terraformrc`, `credentials.json` and similar).

The check runs when the run is requested and again when a runner claims it, so a version changed in between is caught. The OpenTofu process also gets no ambient credentials:
- `HOME` is an empty directory, not the project;
- shared AWS credential and config files point to `/dev/null`;
- Azure CLI and managed-identity login are off;
- instance metadata is disabled, and on Bunyaad's runners it is also blocked by the network policy;
- the OpenTofu CLI config is `/dev/null`.

### What this cannot guarantee
Plan-phase code is arbitrary code with internet access, so Bunyaad does **not** claim a universal read-only plan guarantee.
- **What is guaranteed:** Bunyaad itself never hands a plan anything but the read-only identity, and the known ways to configure other credentials are refused.
- **What is not:** a malicious provider or data source can still download a credential from somewhere at run time and use it. Bunyaad cannot detect that.
- **Your part:**
  - don't give people who can change a project's code credentials they shouldn't use;
  - keep the plan identity's trust bound to `:phase:plan`;
  - restrict providers to ones you trust.

Detection is pattern-based: a credential in an unusual shape, or a provider not listed above, is not caught.

## AWS
Create two roles. Both trust the Bunyaad OIDC provider, with audience `sts.amazonaws.com`.

`bunyaad-plan` (attach `ReadOnlyAccess`, or a narrower read policy):
```json
{ "Effect": "Allow", "Principal": { "Federated": "arn:aws:iam::<acct>:oidc-provider/<your-domain>" },
  "Action": "sts:AssumeRoleWithWebIdentity",
  "Condition": { "StringEquals": { "<your-domain>:aud": "sts.amazonaws.com",
    "<your-domain>:sub": "org:<org>:project:<project>:env:<env>:phase:plan" } } }
```
`bunyaad-apply`: the same statement with `:phase:apply`, and the permissions your infrastructure needs.

Use `StringEquals`, not a wildcard on the phase. A plan token must never match the apply role.

## Azure
Create two app registrations (or user-assigned managed identities).
- **Plan identity:** give it `Reader` on the subscription or resource group.
- **Apply identity:** give it the roles the deployment needs.

Add one federated credential to each identity:
- **Issuer:** `https://<your-domain>`.
- **Audience:** `api://AzureADTokenExchange`.
- **Subject:** exactly `…:phase:plan` for the plan identity, or `…:phase:apply` for the apply identity. Azure matches subjects exactly.

In Bunyaad, set the plan client ID, the apply client ID, the tenant ID and the subscription ID.

## Google Cloud
1. Create one workload identity pool provider for Bunyaad's issuer. Map `google.subject = assertion.sub` and `attribute.phase = assertion.phase`, and add an attribute condition that limits it to your organization, e.g. `assertion.org == "<org>"`.
2. Create two service accounts:
   - the plan account gets `roles/viewer` (or narrower), and `roles/iam.workloadIdentityUser` for the principal `principal://iam.googleapis.com/projects/<n>/locations/global/workloadIdentityPools/<pool>/subject/org:<org>:project:<project>:env:<env>:phase:plan`;
   - the apply account gets its deployment roles, and `workloadIdentityUser` for the `:phase:apply` subject only.

Bunyaad impersonates the plan account in plan runs and the apply account in approved applies.

## Oracle Cloud and DigitalOcean
Neither has a federated identity that Bunyaad can scope to a read-only plan phase. **Managed runs are refused for them**, plans included (error `unsupported_managed`): a plan would need keys the project supplies.

To run them, use a self-hosted runner pool in your own network with your own credentials.

## What is tested, and what is not
- **Tested by `apps/api` test "cloud identity"** (with AWS trust and permission semantics emulated locally):
  - a plan job carries only the read-only role;
  - its token is `:phase:plan` and is refused by the apply role's trust;
  - the read-only role cannot perform write actions;
  - the apply job (after approval) carries only the write role, with a `:phase:apply` token;
  - a token from another environment is refused.
- **Tested by `apps/api` test "managed runs: no alternative…":**
  - credential variables and values are refused;
  - provider credentials, role chaining, credential files and committed keys are refused;
  - comments, strings and heredocs neither hide nor fake a provider block;
  - a version changed after the request is refused at claim time;
  - the OpenTofu process environment holds only the OIDC identity, with no ambient credentials.
- **Not tested in real accounts:**
  - AWS: the two-role trust, `ReadOnlyAccess` blocking writes, and the provider using web identity with shared files disabled;
  - Azure: federated credentials with exact subjects, and `Reader` blocking writes;
  - GCP: the workload identity pool and attribute conditions, and `roles/viewer` blocking writes.
  
  None of these have been exercised against real cloud accounts. The trust semantics are emulated locally only. Do this in test accounts, with read-only checks, before relying on it.
