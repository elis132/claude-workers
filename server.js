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
import { pathToFileURL } from "url";

// ─── Constants ───────────────────────────────────────────────────────────────

const APP_VERSION = "1.1.1";
const STATE_FILE = path.join(os.homedir(), ".claude-workers", "state.json");
const MAX_OUTPUT_SIZE = 500000; // 500KB max output per worker
const MAX_STDERR_SIZE = 50000; // 50KB max stderr per worker
const MAX_WORKERS = 10; // Max concurrent workers
const DEFAULT_TIMEOUT = 600000; // 10 minutes
const DEFAULT_WAIT_TIMEOUT = 300000; // 5 minutes
const CHECKPOINT_HASH_RE = /^[0-9a-f]{7,40}$/i;

function sanitizeCheckpointMessage(message) {
  const text = (message || new Date().toISOString()).toString().trim();
  return text.replace(/[\r\n\t]+/g, " ").replace(/[^\x20-\x7E]/g, "").slice(0, 200).trim();
}

function isValidCheckpointHash(hash) {
  return CHECKPOINT_HASH_RE.test((hash || "").trim());
}

function runCommand(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(command, args, {
      cwd: options.cwd,
      env: { ...process.env, ...(options.env || {}) },
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";

    proc.stdout.on("data", (data) => {
      stdout += data.toString();
    });
    proc.stderr.on("data", (data) => {
      stderr += data.toString();
    });
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(stderr.trim() || `Command failed with exit code ${code}`));
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

// ─── State Management ────────────────────────────────────────────────────────

class StateManager {
  constructor() {
    this.session = null;
    this.features = new Map();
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
        logs: this.logs.slice(-500),
      };
      const tmpFile = `${STATE_FILE}.tmp`;
      fs.writeFileSync(tmpFile, JSON.stringify(data, null, 2));
      try {
        fs.renameSync(tmpFile, STATE_FILE);
      } catch {
        if (fs.existsSync(STATE_FILE)) fs.unlinkSync(STATE_FILE);
        fs.renameSync(tmpFile, STATE_FILE);
      }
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
    this.constraints = [];
    this.checkpoints = [];
    this.logs = [];
    this.save();
  }
}

// ─── Worker Manager ──────────────────────────────────────────────────────────

class WorkerManager extends EventEmitter {
  constructor(state) {
    super();
    this.state = state;
    this.workers = new Map();
    this.workerCounter = 0;
    this.completedWorkers = []; // Store completed worker summaries
  }

  generateId() {
    return `worker-${++this.workerCounter}-${Date.now().toString(36)}`;
  }

  getRunningCount() {
    let count = 0;
    for (const worker of this.workers.values()) {
      if (worker.status === "running") count++;
    }
    return count;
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
      timeout = DEFAULT_TIMEOUT,
      allowedTools = null,
      maxTurns = null,
    } = options;

    // Check concurrent worker limit
    if (this.getRunningCount() >= MAX_WORKERS) {
      throw new Error(`Max concurrent workers (${MAX_WORKERS}) reached. Stop some workers first.`);
    }

    const workerId = this.generateId();

    // Build claude command args
    const args = ["-p", task, "--dangerously-skip-permissions"];
    if (model) args.push("-m", model);
    if (allowedTools) args.push("--allowedTools", allowedTools.join(","));
    if (maxTurns) args.push("--max-turns", String(maxTurns));

    this.state.log("info", `Spawning worker ${workerId} for: ${task.substring(0, 50)}...`);

    // Spawn claude process
    const proc = spawn("claude", args, {
      cwd: workingDir,
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env },
    });

    const worker = {
      id: workerId,
      featureId,
      task,
      workingDir,
      model,
      status: "running",
      startTime: Date.now(),
      output: "",
      stderr: "",
      exitCode: null,
      process: proc,
      timeoutTimer: null,
      stopRequested: false,
      timedOut: false,
    };

    this.workers.set(workerId, worker);

    // Capture stdout with size limit
    proc.stdout.on("data", (data) => {
      const chunk = data.toString();
      if (worker.output.length < MAX_OUTPUT_SIZE) {
        worker.output += chunk.slice(0, MAX_OUTPUT_SIZE - worker.output.length);
      }
      this.emit("output", workerId, chunk);
    });

    // Capture stderr with size limit
    proc.stderr.on("data", (data) => {
      const chunk = data.toString();
      if (worker.stderr.length < MAX_STDERR_SIZE) {
        worker.stderr += chunk.slice(0, MAX_STDERR_SIZE - worker.stderr.length);
      }
    });

    // Handle exit
    proc.on("close", (code) => {
      // Clear timeout timer
      if (worker.timeoutTimer) {
        clearTimeout(worker.timeoutTimer);
        worker.timeoutTimer = null;
      }

      worker.exitCode = code;
      if (worker.timedOut) {
        worker.status = "timeout";
      } else if (worker.stopRequested) {
        worker.status = "stopped";
      } else {
        worker.status = code === 0 ? "completed" : "failed";
      }
      worker.endTime = Date.now();
      worker.duration = worker.endTime - worker.startTime;
      worker.process = null; // Clear process reference

      this.state.log("info", `Worker ${workerId} exited with code ${code}`);
      this.emit("exit", workerId, code);
      this.state.save();

      // Archive to completed workers (keep last 50)
      this.completedWorkers.push({
        id: worker.id,
        featureId: worker.featureId,
        task: worker.task.substring(0, 100),
        status: worker.status,
        exitCode: worker.exitCode,
        duration: worker.duration,
        outputLength: worker.output.length,
      });
      if (this.completedWorkers.length > 50) {
        this.completedWorkers.shift();
      }
    });

    proc.on("error", (err) => {
      if (worker.timeoutTimer) {
        clearTimeout(worker.timeoutTimer);
        worker.timeoutTimer = null;
      }
      worker.status = "error";
      worker.error = err.message;
      worker.process = null;
      this.state.log("error", `Worker ${workerId} error: ${err.message}`);
      this.emit("error", workerId, err);
    });

    // Set timeout
    if (timeout > 0) {
      worker.timeoutTimer = setTimeout(() => {
        if (worker.status === "running") {
          worker.timedOut = true;
          worker.status = "timeout";
          this.stop(workerId);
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
    const results = [];

    for (const taskItem of tasks) {
      const task = typeof taskItem === "string" ? taskItem : taskItem.task;
      const featureId = typeof taskItem === "string" ? null : taskItem.featureId;
      try {
        const workerId = await this.spawn({
          ...options,
          task,
          featureId,
        });
        results.push({ task, featureId, workerId });
      } catch (err) {
        results.push({ task, featureId, error: err.message });
      }
    }

    return results;
  }

  /**
   * Wait for a worker to complete
   */
  async waitFor(workerId, timeoutMs = DEFAULT_WAIT_TIMEOUT) {
    const worker = this.workers.get(workerId);
    if (!worker) return { error: `Worker ${workerId} not found` };
    if (worker.status !== "running") return this.getStatus(workerId);

    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timeoutTimer);
        this.off("exit", onExit);
        this.off("error", onError);
        resolve(this.getStatus(workerId));
      };

      const onExit = (id) => {
        if (id === workerId) finish();
      };
      const onError = (id) => {
        if (id === workerId) finish();
      };

      const timeoutTimer = setTimeout(() => {
        this.off("exit", onExit);
        this.off("error", onError);
        resolve({ error: "Wait timeout", workerId, status: worker.status });
      }, timeoutMs);

      this.on("exit", onExit);
      this.on("error", onError);
    });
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
      model: worker.model,
      workingDir: worker.workingDir,
      startTime: worker.startTime,
      endTime: worker.endTime,
      duration: worker.duration || (Date.now() - worker.startTime),
      exitCode: worker.exitCode,
      outputLength: worker.output.length,
      output: worker.output.slice(-10000),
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
      // Clear timeout timer
      if (worker.timeoutTimer) {
        clearTimeout(worker.timeoutTimer);
        worker.timeoutTimer = null;
      }
      worker.stopRequested = true;

      // On Windows, we need to kill the process tree
      if (process.platform === "win32") {
        spawn("taskkill", ["/pid", String(worker.process.pid), "/f", "/t"], {
          shell: false,
          windowsHide: true,
          stdio: "ignore",
        });
      } else {
        worker.process.kill("SIGTERM");
      }
      if (!worker.timedOut) worker.status = "stopped";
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
    let stopped = 0;
    for (const [id, worker] of this.workers) {
      if (worker.status === "running") {
        if (this.stop(id)) stopped++;
      }
    }
    return stopped;
  }

  /**
   * Clean up completed workers (free memory)
   */
  cleanup(keepLast = 10) {
    const toRemove = [];
    let kept = 0;

    // Sort by end time descending
    const sorted = Array.from(this.workers.entries())
      .filter(([_, w]) => w.status !== "running")
      .sort((a, b) => (b[1].endTime || 0) - (a[1].endTime || 0));

    for (const [id, worker] of sorted) {
      if (kept < keepLast) {
        kept++;
      } else {
        toRemove.push(id);
      }
    }

    for (const id of toRemove) {
      this.workers.delete(id);
    }

    return toRemove.length;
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
    // Check for duplicate
    if (this.state.features.has(id)) {
      return { error: `Feature ${id} already exists` };
    }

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

  remove(id) {
    if (!this.state.features.has(id)) return false;
    this.state.features.delete(id);
    this.state.log("info", `Feature removed: ${id}`);
    this.state.save();
    return true;
  }

  assignWorker(featureId, workerId) {
    const feature = this.state.features.get(featureId);
    if (!feature) return null;

    feature.workerId = workerId;
    feature.attempts++;
    feature.status = "in_progress";
    feature.updatedAt = Date.now();
    this.state.features.set(featureId, feature);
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
    // Validate dependencies exist and check for circular deps
    for (const dep of dependencies) {
      if (dep === id) {
        return { error: "Feature cannot depend on itself" };
      }
      if (!this.state.features.has(dep)) {
        return { error: `Dependency ${dep} does not exist` };
      }
    }

    // Check for circular dependencies
    const visited = new Set();
    const checkCircular = (fid) => {
      if (visited.has(fid)) return true;
      visited.add(fid);
      const f = this.state.features.get(fid);
      if (!f) return false;
      for (const d of f.dependencies) {
        if (d === id) return true; // Would create a cycle
        if (checkCircular(d)) return true;
      }
      return false;
    };

    for (const dep of dependencies) {
      if (checkCircular(dep)) {
        return { error: `Circular dependency detected involving ${dep}` };
      }
    }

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
      type: constraint.type,
      rule: constraint.rule,
      patterns: constraint.patterns || [],
      commands: constraint.commands || [],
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

  get(id) {
    return this.state.constraints.find(c => c.id === id);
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

  disable(id) {
    const c = this.state.constraints.find(c => c.id === id);
    if (c) {
      c.enabled = false;
      this.state.save();
      return true;
    }
    return false;
  }

  check(action) {
    const violations = [];
    for (const constraint of this.list()) {
      if (constraint.type === "file_deny" && constraint.patterns?.length) {
        if (constraint.patterns.some(p => action.includes(p))) {
          violations.push({
            constraintId: constraint.id,
            rule: constraint.rule,
            message: `Action violates file deny rule: ${constraint.rule}`,
          });
        }
      } else if (constraint.type === "command_deny" && constraint.commands?.length) {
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

  async runGit(args, workingDir) {
    return runCommand("git", args, { cwd: workingDir });
  }

  async create(workingDir, message) {
    try {
      if (!workingDir || !fs.existsSync(workingDir)) {
        return { error: `Working directory not found: ${workingDir}` };
      }
      await this.runGit(["add", "-A"], workingDir);

      const sanitizedMsg = sanitizeCheckpointMessage(message);
      const commitMsg = `[checkpoint] ${sanitizedMsg}`;

      await this.runGit(["commit", "-m", commitMsg, "--allow-empty"], workingDir);

      const { stdout } = await this.runGit(["rev-parse", "HEAD"], workingDir);
      const hash = stdout.trim();
      if (!isValidCheckpointHash(hash)) {
        return { error: "Invalid git hash returned for checkpoint" };
      }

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
    if (!isValidCheckpointHash(checkpoint.hash)) return { error: "Invalid checkpoint hash" };

    try {
      if (!workingDir || !fs.existsSync(workingDir)) {
        return { error: `Working directory not found: ${workingDir}` };
      }
      await this.runGit(["reset", "--hard", checkpoint.hash], workingDir);
      this.state.log("info", `Rolled back to checkpoint: ${checkpoint.hash.substring(0, 8)}`);
      return { success: true, hash: checkpoint.hash };
    } catch (err) {
      return { error: err.message };
    }
  }

  list() {
    return this.state.checkpoints;
  }

  remove(id) {
    const idx = this.state.checkpoints.findIndex(c => c.id === id);
    if (idx !== -1) {
      this.state.checkpoints.splice(idx, 1);
      this.state.save();
      return true;
    }
    return false;
  }
}

// ─── MCP Server ──────────────────────────────────────────────────────────────

const state = new StateManager();
const workers = new WorkerManager(state);
const features = new FeatureTracker(state);
const constraints = new ConstraintManager(state);
const checkpoints = new CheckpointManager(state);

const server = new Server(
  { name: "claude-workers", version: APP_VERSION },
  { capabilities: { tools: {} } }
);

// Define all tools
const tools = [
  // ─── Health Check ───
  {
    name: "ping",
    description: "Health check - verify the server is running",
    inputSchema: { type: "object", properties: {} },
    handler: async () => ({
      status: "ok",
      version: APP_VERSION,
      uptime: process.uptime(),
      workers: {
        running: workers.getRunningCount(),
        total: workers.workers.size,
      },
    }),
  },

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
        clearExisting: { type: "boolean", description: "Clear existing features (default: true)" },
      },
      required: ["goal"],
    },
    handler: async (args) => {
      // Clear existing features unless explicitly told not to
      if (args.clearExisting !== false) {
        state.features.clear();
      }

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
      const stopped = workers.stopAll();
      state.reset();
      return { message: "Session reset. All workers stopped, state cleared.", workersStopped: stopped };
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
        model: { type: "string", description: "Claude model to use (e.g., sonnet, opus)" },
        timeout: { type: "number", description: "Timeout in ms (default: 600000 = 10min)" },
        allowedTools: { type: "array", items: { type: "string" }, description: "Restrict tools available to worker" },
        maxTurns: { type: "number", description: "Max agentic turns for the worker" },
      },
      required: ["task"],
    },
    handler: async (args) => {
      // Check constraints
      const violations = constraints.check(args.task);
      if (violations.length > 0) {
        return { error: "Task violates constraints", violations };
      }

      try {
        const workerId = await workers.spawn({
          task: args.task,
          featureId: args.featureId,
          workingDir: args.workingDir || state.session?.workingDir || process.cwd(),
          model: args.model,
          timeout: args.timeout,
          allowedTools: args.allowedTools,
          maxTurns: args.maxTurns,
        });

        // Update feature with worker assignment
        if (args.featureId) {
          features.assignWorker(args.featureId, workerId);
        }

        return {
          workerId,
          message: `Worker started. Use worker_status to check progress.`,
          featureId: args.featureId,
        };
      } catch (err) {
        return { error: err.message };
      }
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
        model: { type: "string" },
        timeout: { type: "number" },
      },
      required: ["tasks"],
    },
    handler: async (args) => {
      const allowedTasks = [];
      const errors = [];

      for (const taskItem of args.tasks) {
        const violations = constraints.check(taskItem.task);
        if (violations.length > 0) {
          errors.push({
            task: taskItem.task,
            featureId: taskItem.featureId,
            error: "Task violates constraints",
            violations,
          });
          continue;
        }
        allowedTasks.push(taskItem);
      }

      const results = await workers.spawnParallel(allowedTasks, {
        workingDir: args.workingDir || state.session?.workingDir,
        model: args.model,
        timeout: args.timeout,
      });

      const workerIds = [];
      for (const result of results) {
        if (result.workerId) {
          workerIds.push(result.workerId);
          if (result.featureId) {
            features.assignWorker(result.featureId, result.workerId);
          }
        } else if (result.error) {
          errors.push({
            task: result.task,
            featureId: result.featureId,
            error: result.error,
          });
        }
      }

      return {
        workerIds,
        count: workerIds.length,
        errors: errors.length > 0 ? errors : undefined,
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
    handler: async () => ({
      workers: workers.getAllStatus().map(w => ({
        id: w.id,
        featureId: w.featureId,
        status: w.status,
        duration: w.duration,
        exitCode: w.exitCode,
        outputLength: w.outputLength,
      })),
      running: workers.getRunningCount(),
      completed: workers.completedWorkers.slice(-10),
    }),
  },

  {
    name: "worker_wait",
    description: "Wait for a worker to complete",
    inputSchema: {
      type: "object",
      properties: {
        workerId: { type: "string", description: "Worker ID to wait for" },
        timeout: { type: "number", description: "Max wait time in ms (default: 300000 = 5min)" },
      },
      required: ["workerId"],
    },
    handler: async (args) => workers.waitFor(args.workerId, args.timeout ?? DEFAULT_WAIT_TIMEOUT),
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
    name: "worker_stop_all",
    description: "Stop all running workers",
    inputSchema: { type: "object", properties: {} },
    handler: async () => {
      const stopped = workers.stopAll();
      return { stopped, message: `Stopped ${stopped} workers` };
    },
  },

  {
    name: "worker_cleanup",
    description: "Clean up completed workers to free memory",
    inputSchema: {
      type: "object",
      properties: {
        keepLast: { type: "number", description: "Number of completed workers to keep (default: 10)" },
      },
    },
    handler: async (args) => {
      const removed = workers.cleanup(args.keepLast || 10);
      return { removed, message: `Cleaned up ${removed} completed workers` };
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
      const result = features.add(args.id, args.description, {
        priority: args.priority,
        dependencies: args.dependencies,
      });
      if (result.error) return result;
      return { feature: result, message: "Feature added" };
    },
  },

  {
    name: "feature_get",
    description: "Get a specific feature by ID",
    inputSchema: {
      type: "object",
      properties: {
        featureId: { type: "string" },
      },
      required: ["featureId"],
    },
    handler: async (args) => {
      const feature = features.get(args.featureId);
      if (!feature) return { error: `Feature ${args.featureId} not found` };
      return { feature };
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
    name: "feature_remove",
    description: "Remove a feature",
    inputSchema: {
      type: "object",
      properties: {
        featureId: { type: "string" },
      },
      required: ["featureId"],
    },
    handler: async (args) => {
      const success = features.remove(args.featureId);
      return { success, message: success ? "Feature removed" : "Feature not found" };
    },
  },

  {
    name: "feature_list",
    description: "List all features and their status",
    inputSchema: { type: "object", properties: {} },
    handler: async () => ({
      features: features.list(),
      ready: features.getReady().map(f => f.id),
    }),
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
      const result = features.setDependencies(args.featureId, args.dependencies);
      if (!result) return { error: `Feature ${args.featureId} not found` };
      if (result.error) return result;
      return { feature: result };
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
    handler: async () => ({ constraints: constraints.list() }),
  },

  {
    name: "constraint_remove",
    description: "Remove a constraint by ID",
    inputSchema: {
      type: "object",
      properties: {
        constraintId: { type: "string" },
      },
      required: ["constraintId"],
    },
    handler: async (args) => {
      const success = constraints.remove(args.constraintId);
      return { success, message: success ? "Constraint removed" : "Constraint not found" };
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
    handler: async (args) => checkpoints.create(
      args.workingDir || state.session?.workingDir || process.cwd(),
      args.message
    ),
  },

  {
    name: "checkpoint_list",
    description: "List all checkpoints",
    inputSchema: { type: "object", properties: {} },
    handler: async () => ({ checkpoints: checkpoints.list() }),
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
    handler: async (args) => checkpoints.rollback(
      args.checkpointId,
      args.workingDir || state.session?.workingDir || process.cwd()
    ),
  },

  {
    name: "checkpoint_remove",
    description: "Remove a checkpoint (does not affect git history)",
    inputSchema: {
      type: "object",
      properties: {
        checkpointId: { type: "string" },
      },
      required: ["checkpointId"],
    },
    handler: async (args) => {
      const success = checkpoints.remove(args.checkpointId);
      return { success, message: success ? "Checkpoint removed" : "Checkpoint not found" };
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

// Graceful shutdown
const shutdown = () => {
  state.log("info", "Shutting down - stopping all workers");
  workers.stopAll();
  state.save();
  process.exit(0);
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

// Start server
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  state.log("info", `Claude Workers MCP server started (v${APP_VERSION})`);
}

const entryPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : "";
if (import.meta.url === entryPath) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

export {
  APP_VERSION,
  StateManager,
  WorkerManager,
  FeatureTracker,
  ConstraintManager,
  CheckpointManager,
  sanitizeCheckpointMessage,
  isValidCheckpointHash,
  runCommand,
};
