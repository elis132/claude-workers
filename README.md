# Claude Workers v1.1.1

Windows-compatible MCP server for orchestrating parallel Claude Code workers.

[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)

## Features

- **Parallel Workers** - Spawn multiple Claude Code instances (up to 10 concurrent)
- **Feature Tracking** - Track features with dependencies, priorities, and status
- **Constraints** - Set rules to prevent workers from touching certain files or commands
- **Git Checkpoints** - Create/rollback git commits as safety checkpoints
- **Confidence Analysis** - Detect if a worker is stuck or struggling
- **Memory Management** - Auto-cleanup of completed workers, output size limits
- **Graceful Shutdown** - Workers automatically stopped on server exit
- **Persistent State** - State survives across sessions (`~/.claude-workers/state.json`)

## Installation

```bash
git clone https://github.com/elis132/claude-workers.git
cd claude-workers
npm install
```

## Register with Claude Code

```bash
claude mcp add claude-workers -- node /absolute/path/to/claude-workers/server.js
```

## Tools (27 total)

### Health Check
| Tool | Description |
|------|-------------|
| `ping` | Health check - verify the server is running |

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
| `worker_wait` | Wait for a worker to complete |
| `worker_stop` | Kill a worker |
| `worker_stop_all` | Stop all running workers |
| `worker_cleanup` | Clean up completed workers to free memory |
| `worker_confidence` | Detect if a worker is stuck |

### Feature Tracking
| Tool | Description |
|------|-------------|
| `feature_add` | Add a feature to track |
| `feature_get` | Get a specific feature by ID |
| `feature_complete` | Mark feature done/failed |
| `feature_remove` | Remove a feature |
| `feature_list` | List all features |
| `feature_deps` | Set feature dependencies (with circular detection) |

### Constraints
| Tool | Description |
|------|-------------|
| `constraint_add` | Block certain files/commands |
| `constraint_list` | List active constraints |
| `constraint_remove` | Remove a constraint |
| `constraint_check` | Test if action is allowed |

### Checkpoints
| Tool | Description |
|------|-------------|
| `checkpoint_create` | Git commit checkpoint |
| `checkpoint_list` | List checkpoints |
| `checkpoint_rollback` | Revert to checkpoint |
| `checkpoint_remove` | Remove a checkpoint |

### Logs
| Tool | Description |
|------|-------------|
| `logs_get` | View orchestration logs |

## worker_start Options

```javascript
{
  task: "Implement the login form",      // Required
  featureId: "auth-login",               // Optional - link to feature
  workingDir: "D:/Dev/my-project",       // Optional - defaults to session dir
  model: "sonnet",                       // Optional - Claude model
  timeout: 600000,                       // Optional - 10min default
  allowedTools: ["Read", "Write"],       // Optional - restrict tools
  maxTurns: 50                           // Optional - limit agentic turns
}
```

## Example Usage

```javascript
// Initialize a session with features
session_init({
  goal: "Build a REST API",
  workingDir: "D:/Dev/my-project",
  features: [
    { id: "auth", description: "JWT authentication", priority: "high" },
    { id: "users", description: "User CRUD endpoints", dependencies: ["auth"] },
    { id: "tests", description: "Integration tests", dependencies: ["users"] }
  ]
})

// Start workers for independent features
worker_start_parallel({
  tasks: [
    { task: "Implement JWT auth in src/auth.js", featureId: "auth" },
    { task: "Set up database schema", featureId: "db" }
  ]
})

// Wait for a worker to complete
worker_wait({ workerId: "worker-1-abc123" })

// Check worker progress
worker_status({ workerId: "worker-1-abc123" })

// Create checkpoint before risky changes
checkpoint_create({ message: "Before refactor" })

// Clean up old workers
worker_cleanup({ keepLast: 5 })
```

## How It Works

Workers are spawned using `child_process.spawn` with:
```
claude -p "task" --dangerously-skip-permissions [-m model] [--max-turns N]
```

This makes it fully Windows-compatible (no tmux required).

## v1.1.1 Changes

### Bug Fixes
- Removed shell execution for worker and taskkill process spawning
- Replaced string-based git shell commands with arg-safe command execution
- Added checkpoint hash validation before rollback
- Fixed `worker_start_parallel` constraint enforcement
- Fixed feature assignment mismatch in `worker_start_parallel` when some starts fail
- Fixed `worker_wait` timeout polling leak by using exit/error event listeners
- Fixed stop/timeout race where worker exit could overwrite final status
- Made state writes safer via temporary file + rename

### New Features
- `ping` - Health check tool
- `worker_wait` - Wait for worker completion
- `worker_stop_all` - Stop all running workers
- `worker_cleanup` - Memory cleanup for completed workers
- `feature_get` - Get single feature by ID
- `feature_remove` - Remove features
- `constraint_remove` - Remove constraints
- `checkpoint_remove` - Remove checkpoints
- `model` parameter in worker_start
- `allowedTools` parameter in worker_start
- `maxTurns` parameter in worker_start
- Circular dependency detection for features
- Max concurrent workers limit (10)
- Graceful shutdown handler
- Completed worker archive (last 50)

## License

MIT - see [LICENSE](LICENSE)
