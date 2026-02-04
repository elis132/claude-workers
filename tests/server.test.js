import test from "node:test";
import assert from "node:assert/strict";

import {
  ConstraintManager,
  WorkerManager,
  isValidCheckpointHash,
  sanitizeCheckpointMessage,
} from "../server.js";

function createState() {
  return {
    logs: [],
    constraints: [],
    log(level, message) {
      this.logs.push({ level, message });
    },
    save() {},
  };
}

test("sanitizeCheckpointMessage strips multiline/control content", () => {
  const input = "line1\nline2\tline3 \u2713";
  const output = sanitizeCheckpointMessage(input);
  assert.equal(output, "line1 line2 line3");
});

test("isValidCheckpointHash validates short and long hashes", () => {
  assert.equal(isValidCheckpointHash("abc1234"), true);
  assert.equal(isValidCheckpointHash("f".repeat(40)), true);
  assert.equal(isValidCheckpointHash("xyz"), false);
  assert.equal(isValidCheckpointHash("12345g"), false);
});

test("constraint manager detects matching deny rules", () => {
  const state = createState();
  const manager = new ConstraintManager(state);
  manager.add({ type: "command_deny", rule: "no reset", commands: ["git reset --hard"] });
  const violations = manager.check("please run git reset --hard HEAD~1");
  assert.equal(violations.length, 1);
});

test("worker spawnParallel preserves task-to-result mapping", async () => {
  const manager = new WorkerManager(createState());
  manager.spawn = async ({ task }) => {
    if (task.includes("fail")) throw new Error("boom");
    return `id-${task}`;
  };

  const results = await manager.spawnParallel([
    { task: "task-a", featureId: "fa" },
    { task: "task-fail", featureId: "fb" },
    { task: "task-c", featureId: "fc" },
  ]);

  assert.deepEqual(results, [
    { task: "task-a", featureId: "fa", workerId: "id-task-a" },
    { task: "task-fail", featureId: "fb", error: "boom" },
    { task: "task-c", featureId: "fc", workerId: "id-task-c" },
  ]);
});

