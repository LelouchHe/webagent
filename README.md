# WebAgent

[![CI](https://github.com/LelouchHe/webagent/actions/workflows/ci.yml/badge.svg)](https://github.com/LelouchHe/webagent/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@lelouchhe/webagent)](https://www.npmjs.com/package/@lelouchhe/webagent)

**A self-hosted, task-first workspace for [ACP](https://agentclientprotocol.com/) agents.** Organize work into Tasks, delegate across agents and machines, and manage it from a browser or your own client.

- **Tasks, not sessions.** Each Task keeps its history, working directory, and place in the task tree when you clear or replace its agent session. Split work into child Tasks and get their results back.
- **Multiple agents.** Run Pi, Copilot CLI, Claude Code, and Antigravity CLI (`agy`) in one workspace. Pick the right agent for each Task. See [agent setup](docs/configuration.md#acp-compatible-agents).
- **Multiple hosts.** Connect your WebAgent instances. Run a child Task on a workstation or another server, then follow it from the parent's workspace.
- **Thin browser client, documented API.** The server owns Task state; the browser uses the same [REST + SSE API](docs/api.md) available to scripts and custom clients. Compatible agents can coordinate Tasks via [MCP](docs/task-mcp.md).

For example, `+review claude@workstation:~/repo` creates a child named `review`
on your connected `workstation`, using its configured `claude` agent. You stay
in the parent Task. See [Task UX](docs/task-ux.md#choose-an-agent-or-host) for
more ways to create and address Tasks.

![A parent Task delegating work to a child Task and receiving the handoff](docs/images/task-collaboration.png)

## Quick start

You need Node.js 24+ and an installed, authenticated ACP-compatible agent.

```bash
npm install -g @lelouchhe/webagent
webagent config init
# Edit config.toml and set the agent's cmd, for example: cmd = "copilot --acp"
webagent --config config.toml
```

Open [http://127.0.0.1:6800](http://127.0.0.1:6800) and paste the admin token
printed on first startup.

> **Pre-1.0:** Breaking changes are listed in the [changelog](CHANGELOG.md).
> If a release requires a database reset, [back up and reset storage](docs/schema.md#pre-10-reset-policy) before starting it.

## Documentation

| I want to… | Read |
| --- | --- |
| Use the browser and organize work | [Features](docs/features.md) · [Task UX](docs/task-ux.md) · [Task examples](docs/task-examples.md) |
| Configure agents or connect machines | [Configuration & operations](docs/configuration.md) · [Multi-host setup](docs/configuration.md#multi-host-connection) |
| Script WebAgent or build a client | [REST + SSE API](docs/api.md) · [Task MCP tools](docs/task-mcp.md) |
| Understand the internals or contribute | [Architecture and document map](docs/architecture/README.md) · [Development](docs/development.md) · [Known issues](docs/known-issues.md) |
