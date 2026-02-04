# Claude Workers

Windows-compatible MCP server for orchestrating parallel Claude Code workers.

## Features

- **Parallel Workers** - Spawn multiple Claude Code instances to work on different tasks simultaneously
- **Feature Tracking** - Track features with dependencies, priorities, and status
- **Constraints** - Set rules to prevent workers from touching certain files or running certain commands
- **Git Checkpoints** - Create/rollback git commits as safety checkpoints
- **Confidence Analysis** - Detect if a worker is stuck or struggling
- **Persistent State** - State survives across sessions (stored in `~/.claude-workers/state.json`)

## Installation

```bash
cd D:\Dev\Tools\claude-workers
npm install
```

## Register with Claude Code

```bash
claude mcp add claude-workers -- node D:/Dev/Tools/claude-workers/server.js
```

## Tools (20 total)

### Session Management
| Tool | Description |
|------|-------------|
| `session_init` | Start orchestration session with goals and features |
| `session_status` | Get current session overview |
| `session_reset` | Clear everything and stop all workers |

### Worker Management
| Tool | Description |
|------|-------------|
| `worker_start` | Spawn a single Claude Code worker |
| `worker_start_parallel` | Spawn multiple workers at once |
| `worker_status` | Check a worker's output and progress |
| `worker_status_all` | Overview of all workers |
| `worker_stop` | Kill a worker |
| `worker_confidence` | Detect if a worker is stuck |

### Feature Tracking
| Tool | Description |
|------|-------------|
| `feature_add` | Add a feature to track |
| `feature_complete` | Mark feature done/failed |
| `feature_list` | List all features |
| `feature_deps` | Set feature dependencies |

### Constraints
| Tool | Description |
|------|-------------|
| `constraint_add` | Block certain files/commands |
| `constraint_list` | List active constraints |
| `constraint_check` | Test if action is allowed |

### Checkpoints
| Tool | Description |
|------|-------------|
| `checkpoint_create` | Git commit checkpoint |
| `checkpoint_list` | List checkpoints |
| `checkpoint_rollback` | Revert to checkpoint |

### Logs
| Tool | Description |
|------|-------------|
| `logs_get` | View orchestration logs |

## Example Usage

```
# Initialize a session with features
session_init({
  goal: "Build a REST API",
  workingDir: "D:/Dev/my-project",
  features: [
    { id: "auth", description: "JWT authentication", priority: "high" },
    { id: "users", description: "User CRUD endpoints", dependencies: ["auth"] },
    { id: "tests", description: "Integration tests", dependencies: ["users"] }
  ]
})

# Start workers for independent features
worker_start_parallel({
  tasks: [
    { task: "Implement JWT auth in src/auth.js", featureId: "auth" },
    { task: "Set up database schema", featureId: "db" }
  ]
})

# Check worker progress
worker_status({ workerId: "worker-1-..." })

# Create checkpoint before risky changes
checkpoint_create({ message: "Before refactor" })
```

## How It Works

Workers are spawned using `child_process.spawn` with:
```
claude -p "task" --dangerously-skip-permissions
```

This makes it fully Windows-compatible (no tmux required).

## License

MIT
