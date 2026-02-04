#!/usr/bin/env node

/**
 * Claude Workers - Windows-Compatible MCP Server
 *
 * Orchestrates parallel Claude Code workers using child_process.spawn
 * Works on Windows, macOS, and Linux (no tmux required!)
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { spawn } from "child_process";
import { EventEmitter } from "events";
import fs from "fs";
import path from "path";
import os from "os";

// ─── State Management ────────────────────────────────────────────────────────

const STATE_FILE = path.join(os.homedir(), ".claude-workers", "state.json");

class StateManager {
  constructor() {
    this.session = null;
    this.features = new Map();
    this.workers = new Map();
    this.constraints = [];
    this.checkpoints = [];
    this.logs = [];
    this.load();
  }

  load() {
    try {
      if (fs.existsSync(STATE_FILE)) {
        const data = JSON.parse(fs.readFileSync(STATE_FILE, "utf-8"));
        this.session = data.session || null;
        this.features = new Map(data.features || []);
        this.constraints = data.constraints || [];
        this.checkpoints = data.checkpoints || [];
        this.logs = data.logs || [];
      }
    } catch (err) {
      this.log("warn", `Failed to load state: ${err.message}`);
    }
  }

  save() {
    try {
      const dir = path.dirname(STATE_FILE);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

      const data = {
        session: this.session,
        features: Array.from(this.features.entries()),
        constraints: this.constraints,
        checkpoints: this.checkpoints,
        logs: this.logs.slice(-500), // Keep last 500 logs
      };
      fs.writeFileSync(STATE_FILE, JSON.stringify(data, null, 2));
    } catch (err) {
      console.error(`Failed to save state: ${err.message}`);
    }
  }

  log(level, message) {
    const entry = {
      time: new Date().toISOString(),
      level,
      message,
    };
    this.logs.push(entry);
    if (this.logs.length > 500) this.logs.shift();
  }

  reset() {
    this.session = null;
    this.features.clear();
    this.workers.clear();
    this.constraints = [];
    this.logs = [];
    this.save();
  }
}

// ─── Worker Manager ──────────────────────────────────────────────────────────

class WorkerManager extends EventEmitter {
  constructor(state) {
    super();
    this.state = state;
    this.workers = new Map(); // workerId -> { process, output, status, ... }
    this.workerCounter = 0;
  }

  generateId() {
    return `worker-${++this.workerCounter}-${Date.now().toString(36)}`;
  }

  /**
   * Spawn a Claude Code worker for a task
   */
  async spawn(options) {
    const {
      task,
      featureId = null,
      workingDir = process.cwd(),
      model = null,
      timeout = 600000, // 10 minutes default
    } = options;

    const workerId = this.generateId();

    // Build claude command args
    const args = ["-p", task, "--dangerously-skip-permissions"];
    if (model) args.push("-m", model);

    this.state.log("info", `Spawning worker ${workerId} for: ${task.substring(0, 50)}...`);

    // Spawn claude process
    const proc = spawn("claude", args, {
      cwd: workingDir,
      shell: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env },
    });

    const worker = {
      id: workerId,
      featureId,
      task,
      workingDir,
      status: "running",
      startTime: Date.now(),
      output: "",
      stderr: "",
      exitCode: null,
      process: proc,
      timeout: timeout,
    };

    this.workers.set(workerId, worker);

    // Capture stdout
    proc.stdout.on("data", (data) => {
      worker.output += data.toString();
      this.emit("output", workerId, data.toString());
    });

    // Capture stderr
    proc.stderr.on("data", (data) => {
      worker.stderr += data.toString();
    });

    // Handle exit
    proc.on("close", (code) => {
      worker.exitCode = code;
      worker.status = code === 0 ? "completed" : "failed";
      worker.endTime = Date.now();
      worker.duration = worker.endTime - worker.startTime;
      this.state.log("info", `Worker ${workerId} exited with code ${code}`);
      this.emit("exit", workerId, code);
      this.state.save();
    });

    proc.on("error", (err) => {
      worker.status = "error";
      worker.error = err.message;
      this.state.log("error", `Worker ${workerId} error: ${err.message}`);
      this.emit("error", workerId, err);
    });

    // Set timeout
    if (timeout > 0) {
      setTimeout(() => {
        if (worker.status === "running") {
          this.stop(workerId);
          worker.status = "timeout";
          this.state.log("warn", `Worker ${workerId} timed out after ${timeout}ms`);
        }
      }, timeout);
    }

    this.state.save();
    return workerId;
  }

  /**
   * Spawn multiple workers in parallel
   */
  async spawnParallel(tasks, options = {}) {
    const workerIds = [];
    for (const task of tasks) {
      const id = await this.spawn({
        ...options,
        task: typeof task === "string" ? task : task.task,
        featureId: typeof task === "string" ? null : task.featureId,
      });
      workerIds.push(id);
    }
    return workerIds;
  }

  /**
   * Get worker status and output
   */
  getStatus(workerId) {
    const worker = this.workers.get(workerId);
    if (!worker) return null;

    return {
      id: worker.id,
      featureId: worker.featureId,
      status: worker.status,
      task: worker.task,
      startTime: worker.startTime,
      endTime: worker.endTime,
      duration: worker.duration || (Date.now() - worker.startTime),
      exitCode: worker.exitCode,
      outputLength: worker.output.length,
      output: worker.output.slice(-10000), // Last 10k chars
      stderr: worker.stderr.slice(-2000),
      error: worker.error,
    };
  }

  /**
   * Get all workers status
   */
  getAllStatus() {
    const result = [];
    for (const [id] of this.workers) {
      result.push(this.getStatus(id));
    }
    return result;
  }

  /**
   * Stop a worker
   */
  stop(workerId) {
    const worker = this.workers.get(workerId);
    if (!worker || !worker.process) return false;

    try {
      // On Windows, we need to kill the process tree
      if (process.platform === "win32") {
        spawn("taskkill", ["/pid", worker.process.pid, "/f", "/t"], { shell: true });
      } else {
        worker.process.kill("SIGTERM");
      }
      worker.status = "stopped";
      this.state.log("info", `Worker ${workerId} stopped`);
      return true;
    } catch (err) {
      this.state.log("error", `Failed to stop worker ${workerId}: ${err.message}`);
      return false;
    }
  }

  /**
   * Stop all workers
   */
  stopAll() {
    for (const [id] of this.workers) {
      this.stop(id);
    }
  }

  /**
   * Analyze worker confidence (is it stuck?)
   */
  analyzeConfidence(workerId) {
    const worker = this.workers.get(workerId);
    if (!worker) return null;

    const output = worker.output.toLowerCase();
    const duration = Date.now() - worker.startTime;

    let confidence = 100;
    const signals = [];

    // Check for error patterns
    const errorPatterns = ["error:", "failed", "exception", "traceback", "fatal"];
    const errorCount = errorPatterns.filter(p => output.includes(p)).length;
    if (errorCount > 0) {
      confidence -= errorCount * 10;
      signals.push(`Found ${errorCount} error patterns`);
    }

    // Check for repeated content (stuck in loop)
    const lines = worker.output.split("\n");
    const lastLines = lines.slice(-20);
    const uniqueLines = new Set(lastLines);
    if (lastLines.length > 10 && uniqueLines.size < 5) {
      confidence -= 30;
      signals.push("Possible loop detected (repeated output)");
    }

    // Check for long running with no recent output
    const outputRate = worker.output.length / (duration / 1000);
    if (duration > 60000 && outputRate < 10) {
      confidence -= 20;
      signals.push("Low output rate");
    }

    // Check for frustration language
    const frustration = ["i can't", "unable to", "not possible", "stuck", "help"];
    const frustrationCount = frustration.filter(p => output.includes(p)).length;
    if (frustrationCount > 0) {
      confidence -= frustrationCount * 5;
      signals.push(`Frustration signals: ${frustrationCount}`);
    }

    return {
      workerId,
      confidence: Math.max(0, Math.min(100, confidence)),
      level: confidence >= 70 ? "high" : confidence >= 40 ? "medium" : "low",
      signals,
      duration,
      outputLength: worker.output.length,
    };
  }
}

// ─── Feature Tracker ─────────────────────────────────────────────────────────

class FeatureTracker {
  constructor(state) {
    this.state = state;
  }

  add(id, description, options = {}) {
    const feature = {
      id,
      description,
      status: "pending",
      priority: options.priority || "medium",
      dependencies: options.dependencies || [],
      workerId: null,
      attempts: 0,
      maxAttempts: options.maxAttempts || 3,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.state.features.set(id, feature);
    this.state.log("info", `Feature added: ${id}`);
    this.state.save();
    return feature;
  }

  get(id) {
    return this.state.features.get(id);
  }

  list() {
    return Array.from(this.state.features.values());
  }

  update(id, updates) {
    const feature = this.state.features.get(id);
    if (!feature) return null;

    Object.assign(feature, updates, { updatedAt: Date.now() });
    this.state.features.set(id, feature);
    this.state.save();
    return feature;
  }

  complete(id, success = true) {
    return this.update(id, {
      status: success ? "completed" : "failed",
      completedAt: Date.now(),
    });
  }

  getReady() {
    // Get features that are pending and have all dependencies met
    const completed = new Set(
      this.list()
        .filter(f => f.status === "completed")
        .map(f => f.id)
    );

    return this.list().filter(f => {
      if (f.status !== "pending") return false;
      return f.dependencies.every(dep => completed.has(dep));
    });
  }

  setDependencies(id, dependencies) {
    return this.update(id, { dependencies });
  }
}

// ─── Constraint Manager ──────────────────────────────────────────────────────

class ConstraintManager {
  constructor(state) {
    this.state = state;
  }

  add(constraint) {
    const c = {
      id: `constraint-${Date.now()}`,
      ...constraint,
      createdAt: Date.now(),
      enabled: true,
    };
    this.state.constraints.push(c);
    this.state.save();
    return c;
  }

  list() {
    return this.state.constraints.filter(c => c.enabled);
  }

  remove(id) {
    const idx = this.state.constraints.findIndex(c => c.id === id);
    if (idx !== -1) {
      this.state.constraints.splice(idx, 1);
      this.state.save();
      return true;
    }
    return false;
  }

  check(action) {
    const violations = [];
    for (const constraint of this.list()) {
      if (constraint.type === "file_deny") {
        // Check if action involves denied file paths
        if (constraint.patterns.some(p => action.includes(p))) {
          violations.push({
            constraintId: constraint.id,
            rule: constraint.rule,
            message: `Action violates file deny rule: ${constraint.rule}`,
          });
        }
      } else if (constraint.type === "command_deny") {
        // Check for denied commands
        if (constraint.commands.some(c => action.includes(c))) {
          violations.push({
            constraintId: constraint.id,
            rule: constraint.rule,
            message: `Action violates command deny rule: ${constraint.rule}`,
          });
        }
      }
    }
    return violations;
  }
}

// ─── Checkpoint Manager ──────────────────────────────────────────────────────

class CheckpointManager {
  constructor(state) {
    this.state = state;
  }

  async create(workingDir, message) {
    try {
      const { execSync } = await import("child_process");

      // Stage all changes
      execSync("git add -A", { cwd: workingDir, stdio: "pipe" });

      // Create commit
      const timestamp = new Date().toISOString();
      const commitMsg = `[checkpoint] ${message || timestamp}`;
      execSync(`git commit -m "${commitMsg}" --allow-empty`, {
        cwd: workingDir,
        stdio: "pipe"
      });

      // Get commit hash
      const hash = execSync("git rev-parse HEAD", {
        cwd: workingDir,
        encoding: "utf-8"
      }).trim();

      const checkpoint = {
        id: `cp-${Date.now()}`,
        hash,
        message: commitMsg,
        createdAt: Date.now(),
        workingDir,
      };

      this.state.checkpoints.push(checkpoint);
      this.state.save();
      this.state.log("info", `Checkpoint created: ${hash.substring(0, 8)}`);

      return checkpoint;
    } catch (err) {
      this.state.log("error", `Checkpoint failed: ${err.message}`);
      return { error: err.message };
    }
  }

  async rollback(checkpointId, workingDir) {
    const checkpoint = this.state.checkpoints.find(c => c.id === checkpointId);
    if (!checkpoint) return { error: "Checkpoint not found" };

    try {
      const { execSync } = await import("child_process");
      execSync(`git reset --hard ${checkpoint.hash}`, {
        cwd: workingDir,
        stdio: "pipe"
      });
      this.state.log("info", `Rolled back to checkpoint: ${checkpoint.hash.substring(0, 8)}`);
      return { success: true, hash: checkpoint.hash };
    } catch (err) {
      return { error: err.message };
    }
  }

  list() {
    return this.state.checkpoints;
  }
}

// ─── MCP Server ──────────────────────────────────────────────────────────────

const state = new StateManager();
const workers = new WorkerManager(state);
const features = new FeatureTracker(state);
const constraints = new ConstraintManager(state);
const checkpoints = new CheckpointManager(state);

const server = new Server(
  { name: "claude-workers", version: "1.0.0" },
  { capabilities: { tools: {} } }
);

// Define all tools
const tools = [
  // ─── Session Management ───
  {
    name: "session_init",
    description: "Initialize a new orchestration session with a goal and feature list",
    inputSchema: {
      type: "object",
      properties: {
        goal: { type: "string", description: "The overall goal of this session" },
        workingDir: { type: "string", description: "Working directory for workers" },
        features: {
          type: "array",
          description: "List of features to implement",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              description: { type: "string" },
              priority: { type: "string", enum: ["high", "medium", "low"] },
              dependencies: { type: "array", items: { type: "string" } },
            },
            required: ["id", "description"],
          },
        },
      },
      required: ["goal"],
    },
    handler: async (args) => {
      state.session = {
        id: `session-${Date.now()}`,
        goal: args.goal,
        workingDir: args.workingDir || process.cwd(),
        startedAt: Date.now(),
        status: "active",
      };

      if (args.features) {
        for (const f of args.features) {
          features.add(f.id, f.description, {
            priority: f.priority,
            dependencies: f.dependencies,
          });
        }
      }

      state.log("info", `Session started: ${args.goal}`);
      state.save();

      return {
        sessionId: state.session.id,
        goal: args.goal,
        featureCount: state.features.size,
        message: "Session initialized. Use worker_start to begin work.",
      };
    },
  },

  {
    name: "session_status",
    description: "Get current session status including all features and active workers",
    inputSchema: { type: "object", properties: {} },
    handler: async () => {
      if (!state.session) {
        return { error: "No active session. Use session_init first." };
      }

      const featureList = features.list();
      const workerList = workers.getAllStatus();
      const readyFeatures = features.getReady();

      return {
        session: state.session,
        features: {
          total: featureList.length,
          pending: featureList.filter(f => f.status === "pending").length,
          inProgress: featureList.filter(f => f.status === "in_progress").length,
          completed: featureList.filter(f => f.status === "completed").length,
          failed: featureList.filter(f => f.status === "failed").length,
          ready: readyFeatures.map(f => f.id),
          list: featureList,
        },
        workers: {
          total: workerList.length,
          running: workerList.filter(w => w.status === "running").length,
          list: workerList.map(w => ({
            id: w.id,
            featureId: w.featureId,
            status: w.status,
            duration: w.duration,
          })),
        },
        constraints: constraints.list().length,
        checkpoints: checkpoints.list().length,
      };
    },
  },

  {
    name: "session_reset",
    description: "Reset the session, stopping all workers and clearing state",
    inputSchema: { type: "object", properties: {} },
    handler: async () => {
      workers.stopAll();
      state.reset();
      return { message: "Session reset. All workers stopped, state cleared." };
    },
  },

  // ─── Worker Management ───
  {
    name: "worker_start",
    description: "Start a Claude Code worker for a specific task",
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string", description: "The task/prompt for the worker" },
        featureId: { type: "string", description: "Optional feature ID this worker is implementing" },
        workingDir: { type: "string", description: "Working directory (defaults to session dir)" },
        timeout: { type: "number", description: "Timeout in ms (default: 600000 = 10min)" },
      },
      required: ["task"],
    },
    handler: async (args) => {
      // Check constraints
      const violations = constraints.check(args.task);
      if (violations.length > 0) {
        return { error: "Task violates constraints", violations };
      }

      // Update feature status
      if (args.featureId) {
        features.update(args.featureId, { status: "in_progress" });
      }

      const workerId = await workers.spawn({
        task: args.task,
        featureId: args.featureId,
        workingDir: args.workingDir || state.session?.workingDir || process.cwd(),
        timeout: args.timeout,
      });

      return {
        workerId,
        message: `Worker started. Use worker_status to check progress.`,
        featureId: args.featureId,
      };
    },
  },

  {
    name: "worker_start_parallel",
    description: "Start multiple workers in parallel for different tasks",
    inputSchema: {
      type: "object",
      properties: {
        tasks: {
          type: "array",
          description: "List of tasks to run in parallel",
          items: {
            type: "object",
            properties: {
              task: { type: "string" },
              featureId: { type: "string" },
            },
            required: ["task"],
          },
        },
        workingDir: { type: "string" },
        timeout: { type: "number" },
      },
      required: ["tasks"],
    },
    handler: async (args) => {
      const workerIds = await workers.spawnParallel(args.tasks, {
        workingDir: args.workingDir || state.session?.workingDir,
        timeout: args.timeout,
      });

      // Update feature statuses
      for (const task of args.tasks) {
        if (task.featureId) {
          features.update(task.featureId, { status: "in_progress" });
        }
      }

      return {
        workerIds,
        count: workerIds.length,
        message: `Started ${workerIds.length} parallel workers.`,
      };
    },
  },

  {
    name: "worker_status",
    description: "Get status and output of a specific worker",
    inputSchema: {
      type: "object",
      properties: {
        workerId: { type: "string", description: "Worker ID to check" },
        tailLines: { type: "number", description: "Number of output lines to return (default: all)" },
      },
      required: ["workerId"],
    },
    handler: async (args) => {
      const status = workers.getStatus(args.workerId);
      if (!status) {
        return { error: `Worker ${args.workerId} not found` };
      }

      // Optionally tail output
      if (args.tailLines && status.output) {
        const lines = status.output.split("\n");
        status.output = lines.slice(-args.tailLines).join("\n");
      }

      return status;
    },
  },

  {
    name: "worker_status_all",
    description: "Get status of all workers",
    inputSchema: { type: "object", properties: {} },
    handler: async () => {
      return {
        workers: workers.getAllStatus().map(w => ({
          id: w.id,
          featureId: w.featureId,
          status: w.status,
          duration: w.duration,
          exitCode: w.exitCode,
          outputLength: w.outputLength,
        })),
      };
    },
  },

  {
    name: "worker_stop",
    description: "Stop a running worker",
    inputSchema: {
      type: "object",
      properties: {
        workerId: { type: "string" },
      },
      required: ["workerId"],
    },
    handler: async (args) => {
      const success = workers.stop(args.workerId);
      return { success, message: success ? "Worker stopped" : "Failed to stop worker" };
    },
  },

  {
    name: "worker_confidence",
    description: "Analyze if a worker is stuck or struggling",
    inputSchema: {
      type: "object",
      properties: {
        workerId: { type: "string" },
      },
      required: ["workerId"],
    },
    handler: async (args) => {
      const analysis = workers.analyzeConfidence(args.workerId);
      if (!analysis) {
        return { error: `Worker ${args.workerId} not found` };
      }
      return analysis;
    },
  },

  // ─── Feature Management ───
  {
    name: "feature_add",
    description: "Add a new feature to track",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Unique feature ID" },
        description: { type: "string", description: "What this feature should do" },
        priority: { type: "string", enum: ["high", "medium", "low"] },
        dependencies: { type: "array", items: { type: "string" }, description: "Feature IDs this depends on" },
      },
      required: ["id", "description"],
    },
    handler: async (args) => {
      const feature = features.add(args.id, args.description, {
        priority: args.priority,
        dependencies: args.dependencies,
      });
      return { feature, message: "Feature added" };
    },
  },

  {
    name: "feature_complete",
    description: "Mark a feature as completed or failed",
    inputSchema: {
      type: "object",
      properties: {
        featureId: { type: "string" },
        success: { type: "boolean", description: "True if completed successfully" },
        notes: { type: "string", description: "Optional notes about completion" },
      },
      required: ["featureId", "success"],
    },
    handler: async (args) => {
      const feature = features.complete(args.featureId, args.success);
      if (!feature) {
        return { error: `Feature ${args.featureId} not found` };
      }
      if (args.notes) {
        features.update(args.featureId, { notes: args.notes });
      }
      return { feature, message: `Feature marked as ${args.success ? "completed" : "failed"}` };
    },
  },

  {
    name: "feature_list",
    description: "List all features and their status",
    inputSchema: { type: "object", properties: {} },
    handler: async () => {
      return {
        features: features.list(),
        ready: features.getReady().map(f => f.id),
      };
    },
  },

  {
    name: "feature_deps",
    description: "Set dependencies for a feature",
    inputSchema: {
      type: "object",
      properties: {
        featureId: { type: "string" },
        dependencies: { type: "array", items: { type: "string" } },
      },
      required: ["featureId", "dependencies"],
    },
    handler: async (args) => {
      const feature = features.setDependencies(args.featureId, args.dependencies);
      if (!feature) {
        return { error: `Feature ${args.featureId} not found` };
      }
      return { feature };
    },
  },

  // ─── Constraints ───
  {
    name: "constraint_add",
    description: "Add a behavioral constraint for workers",
    inputSchema: {
      type: "object",
      properties: {
        type: { type: "string", enum: ["file_deny", "command_deny"], description: "Constraint type" },
        rule: { type: "string", description: "Human-readable rule description" },
        patterns: { type: "array", items: { type: "string" }, description: "Patterns to match (for file_deny)" },
        commands: { type: "array", items: { type: "string" }, description: "Commands to block (for command_deny)" },
      },
      required: ["type", "rule"],
    },
    handler: async (args) => {
      const constraint = constraints.add(args);
      return { constraint, message: "Constraint added" };
    },
  },

  {
    name: "constraint_list",
    description: "List all active constraints",
    inputSchema: { type: "object", properties: {} },
    handler: async () => {
      return { constraints: constraints.list() };
    },
  },

  {
    name: "constraint_check",
    description: "Check if an action would violate any constraints",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", description: "The action/command to check" },
      },
      required: ["action"],
    },
    handler: async (args) => {
      const violations = constraints.check(args.action);
      return {
        allowed: violations.length === 0,
        violations,
      };
    },
  },

  // ─── Checkpoints ───
  {
    name: "checkpoint_create",
    description: "Create a git checkpoint (commit) of current state",
    inputSchema: {
      type: "object",
      properties: {
        message: { type: "string", description: "Checkpoint message" },
        workingDir: { type: "string" },
      },
    },
    handler: async (args) => {
      const result = await checkpoints.create(
        args.workingDir || state.session?.workingDir || process.cwd(),
        args.message
      );
      return result;
    },
  },

  {
    name: "checkpoint_list",
    description: "List all checkpoints",
    inputSchema: { type: "object", properties: {} },
    handler: async () => {
      return { checkpoints: checkpoints.list() };
    },
  },

  {
    name: "checkpoint_rollback",
    description: "Rollback to a previous checkpoint",
    inputSchema: {
      type: "object",
      properties: {
        checkpointId: { type: "string" },
        workingDir: { type: "string" },
      },
      required: ["checkpointId"],
    },
    handler: async (args) => {
      return await checkpoints.rollback(
        args.checkpointId,
        args.workingDir || state.session?.workingDir || process.cwd()
      );
    },
  },

  // ─── Logs ───
  {
    name: "logs_get",
    description: "Get recent log entries",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "number", description: "Number of entries to return (default: 50)" },
        level: { type: "string", enum: ["info", "warn", "error"], description: "Filter by level" },
      },
    },
    handler: async (args) => {
      let logs = state.logs;
      if (args.level) {
        logs = logs.filter(l => l.level === args.level);
      }
      return { logs: logs.slice(-(args.limit || 50)) };
    },
  },
];

// Register tools
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: tools.map(t => ({
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema,
  })),
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  const tool = tools.find(t => t.name === name);

  if (!tool) {
    return {
      content: [{ type: "text", text: JSON.stringify({ error: `Unknown tool: ${name}` }) }],
    };
  }

  try {
    const result = await tool.handler(args || {});
    return {
      content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
    };
  } catch (err) {
    return {
      content: [{ type: "text", text: JSON.stringify({ error: err.message }) }],
    };
  }
});

// Start server
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  state.log("info", "Claude Workers MCP server started");
}

main().catch(console.error);
