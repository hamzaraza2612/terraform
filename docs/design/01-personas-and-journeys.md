# Personas and journeys

Each journey names the market pain it answers (P1–P6) and the metric that tells us it works.

## 1. Ayesha, junior developer at a 30-person startup

- **Situation:** Needs a Redis cache for her feature. Has never written Terraform. The one DevOps person is busy.
- **Fear:** Breaking production; getting a surprise bill. (P1, P2, P6)
- **Win:** Her change is merged the same day without asking anyone how Terraform works.

| Step | What she does | What Bunyaad shows | Pain |
|------|---------------|--------------------|------|
| 1 | Opens the project from a link in Slack | The diagram of prod, grouped by VPC and tier; her team's services are recognisable by name | P2 |
| 2 | Presses ⌘K, types "redis" | ElastiCache (or the cloud's equivalent) with a one-line description and its monthly price | P1, P6 |
| 3 | Drops it next to the API service and connects them | Secure settings already filled (private subnet, encryption, auth token); the inspector explains each one in plain words | P1, P5 |
| 4 | Clicks "Review change" | Impact mode: 2 resources created (green), 1 security group updated (amber), nothing destroyed; +$24.80/mo; checks pass | P2, P6 |
| 5 | Clicks "Open pull request" | PR in GitHub with the code, a picture of the change, cost and checks; the platform engineer is requested as reviewer | P2 |

**Metric:** time from opening the project to PR opened, target under 10 minutes; % of PRs from non-infra people.

## 2. Bilal, platform engineer at a 200-person company

- **Situation:** 40 Terraform repos written by different people over 4 years. Developers file tickets for every small change.
- **Fear:** Losing control: open ports, admin IAM, drift nobody notices. (P3, P4, P5)
- **Win:** Developers serve themselves inside guardrails he set, and every change reaches him already checked.

| Step | What he does | What Bunyaad shows | Pain |
|------|---------------|--------------------|------|
| 1 | Installs the GitHub App on two repos | Within 60 s, each repo as a diagram, with a list of what could not be mapped (and why) | P4 |
| 2 | Reads the first check report | Findings across both repos, worst first, each with a fix PR he can open in one click | P5 |
| 3 | Adds a company rule ("no public S3 buckets, tags `team` and `cost-center` required") | The rule runs on every future change; existing violations are listed | P5 |
| 4 | Invites developers as "Developer" role | Developers can propose changes; only he can approve prod | P1 |
| 5 | Phase 2: turns on drift checks | Drift appears on the diagram with "adopt into code" or "revert" PRs | P3 |

**Metric:** repos imported in week 1; % of findings fixed within 30 days; tickets to the platform team per month.

## 3. Sana, CTO of a 6-person startup

- **Situation:** Setting up the company's first proper cloud. Wants it done right without hiring DevOps yet.
- **Fear:** Cost spiral and a security mistake that kills a customer deal. (P1, P5, P6)
- **Win:** A production-grade setup she understands, priced before anything is created, in her own GitHub.

| Step | What she does | What Bunyaad shows | Pain |
|------|---------------|--------------------|------|
| 1 | Signs up, picks "Start from a blueprint" → "Web app with database" | The blueprint on the board for her chosen cloud, with the monthly price per environment (dev small, prod HA) | P1, P6 |
| 2 | Changes the region and DB size | Price updates live; a note when a choice weakens resilience ("single zone: a zone outage stops the database") | P6, P5 |
| 3 | Asks the assistant "add a background worker with a queue" | A proposed diff on the board that she accepts or rejects piece by piece; all attributes valid for the provider | P5 |
| 4 | Connects GitHub and opens the first PR | Clean multi-file code, per-environment tfvars, tests, a README written for her team | P1 |
| 5 | Upgrades to Team when the first engineer joins | Seats and plan from the billing page | — |

**Metric:** sign-up → first PR within 5 minutes; free → paid conversion; blueprint usage.

## What the journeys tell us to build first

1. Repo import → readable diagram (Bilal step 1, and the hook for everyone).
2. Readable, grouped canvas + impact mode (all three journeys depend on it).
3. Secure defaults with plain-language explanations (Ayesha step 3, Sana step 2).
4. The PR with picture, cost and checks (all three).
5. Blueprints, then the assistant.
