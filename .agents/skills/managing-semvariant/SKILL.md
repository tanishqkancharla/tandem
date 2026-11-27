---
name: managing-semvariant
description: Retrieves and maintains Tandem's scoped rules with Semvariant. Use when applying, editing, consolidating, or retiring repository guidance.
---

# Managing Semvariant

Run `pnpm semvariant context <paths>` from the repository root for files being changed. Use `--staged` or `--diff <rev>` when reviewing a diff. Add `--full` for rule bodies, or use `pnpm semvariant show <IDs>` for selected rules. `pnpm semvariant search <terms>` searches titles and bodies; multiple terms match any term.

When changing guidance, include `tools/semvariant` in the selected paths to retrieve rule-authoring guidance. Search for an existing owner before adding a rule. Edit `tools/semvariant/rules/RNNNN.md`, then run `pnpm semvariant generate` and `pnpm semvariant:check`.

Retrieval rejects projection drift. Inspect the reported files before regenerating. An authored `AGENTS.md` collision requires migrating its guidance before replacing it; the generator will not overwrite it.
