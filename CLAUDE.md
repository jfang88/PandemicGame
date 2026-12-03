# Claude Code instructions

Follow the repository's agent working agreement, which applies to every coding agent:

@AGENTS.md

When a change touches the HTTP or WebSocket API, use the `update-openapi` skill
(`.claude/skills/update-openapi/SKILL.md`) so `docs/openapi.yaml` and `docs/PROTOCOL.md` change with the code.
