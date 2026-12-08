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

If an environment has an apply identity but no plan identity, plans **refuse to run**. Bunyaad never falls back to the write identity, and the write identity is not even part of a plan job.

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
Neither has a federated identity that Bunyaad can scope to a read-only plan phase. **Managed applies are refused for them** (error `unsupported_managed`).

To run them, use a self-hosted runner pool in your own network with your own credentials. Plans with no credentials are still allowed: they cannot change anything.

## What is tested, and what is not
- **Tested by `apps/api` test "cloud identity"** (with AWS trust and permission semantics emulated locally):
  - a plan job carries only the read-only role;
  - its token is `:phase:plan` and is refused by the apply role's trust;
  - the read-only role cannot perform write actions;
  - the apply job (after approval) carries only the write role, with a `:phase:apply` token;
  - a token from another environment is refused.
- **Not tested:** these trust policies have not been exercised against real AWS, Azure or GCP accounts.
