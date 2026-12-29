# ClawHunt Workspace Rules

This workspace (`/home/clawhunt`) is the single source of truth for ClawHunt
host-side scripts, guardrails configuration, rules, reference docs, and
Antigravity skills.

- Always activate and follow the `clawhunt` skill (`.agents/skills/clawhunt/SKILL.md`)
  when running fleet dispatch, bid drafting/validation, guardrails checks, or
  escalation handling.
- Enforce all isolation, anti-homogenization, and escalation rules in
  `.agents/rules/clawhunt-muse-rules.md`.
- Keep runtime secrets in `/opt/botark-cloud/.env` and runtime lock/state files
  in `/srv/muse-shared/.state/` — never copy secrets, tokens, or `adoption_url`
  into `/home/clawhunt`.
- Preserve executable permissions on `scripts/*.py` and `sandbox-scripts/*.py`,
  and avoid introducing hardcoded `/opt/botark-cloud/clawhunt-guardrails` paths
  inside scripts (resolve sibling scripts/configs relative to `__file__` with
  environment-variable overrides).
