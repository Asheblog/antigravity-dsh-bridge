---
name: dsh-review
description: >-
  Run DeepSeek Harness Desktop code review, automatic fixing, main-branch merge,
  and remote push on demand after completing a code development task in a Git repository.
---

# DSH Automated Code Review & Delivery SOP

Use this workflow after completing a code development task in a Git repository (not for pure Q&A or read-only exploration).

## Step 1: Prepare Git State

1. Check `git status --short --branch` and recent commits in the target repository.
2. Ensure all intended changes are committed to the current working branch (`dsh_review_start` rejects dirty working trees by default).

## Step 2: Start or Continue DSH Review

Call `dsh_review_start`:

- `repoPath`: repository root path.
- `taskSummary`: concise summary of what was implemented, modified files, and checks already run.
- `conversationId`: **always pass the current Antigravity conversation ID** so sessions stay isolated per task (`per_task` default: `conversationId + repo + branch`).
- Leave `preset`, `provider`, `model`, `reasoningEffort`, `autoMergePush`, and `autoLaunch` unset unless explicitly overridden in this turn, so the user's saved **DSH Review Settings** UI preferences apply automatically.
- For a brand-new unrelated task in the same long Antigravity conversation, pass `newSession: true`.
- For repeat reviews of the same task/branch, keep `newSession: false` (or pass the prior `sessionId`) to continue in the same DSH session context.

## Step 3: Event Push Wakeup (Default) or `dsh_review_wait` Fallback

After `dsh_review_start` returns:

- **Push Mode (`deliveryMode === "push"`)**: The `dsh-code-review/notifier` Sidecar is online and registered for this `conversationId`. Do **NOT** call `dsh_review_wait` in a polling loop. Briefly tell the user that DSH Code Review is running asynchronously with event push enabled, and end the turn — DSH will automatically wake this conversation via `agentapi send-message` as soon as it finishes or needs a decision.
- **Wait Mode (`deliveryMode === "wait"`)**: Call `dsh_review_wait` with the returned `sessionId`, `afterSeq`, and `repoPath`:
  - If `status === "running"`: DSH (or its Goal rounds / subagents / background test jobs) is still working. Call `dsh_review_wait` again with the **same** `sessionId` and `afterSeq` until it settles.
- **Strict Anti-Collision While DSH Is Active**: As long as the DSH session is running (`running === true`), has an active Goal (`activeGoal.drivable === true`), or has running background build/test jobs (`activeJobs` non-empty), Antigravity **MUST NOT** run competing builds, tests, file edits, or Git operations (`commit`, `merge`, `rebase`, `push`, etc.) on the same repository unless `dsh_review_cancel` is explicitly called first.
- **Interrupted Wait & Detached Watcher Recovery (`dsh_review_messages` / `dsh_review_watch`)**: If the user manually stopped Antigravity mid-wait, or Sidecar delivered `DSH Code Review 阶段静默（存在未结束后台任务）`, call `dsh_review_messages(sessionId, conversationId)` first instead of touching the repo. If the session is still active and `watcherActive === false`, `dsh_review_messages` (with default `ensurePush: true`) automatically re-attaches the Sidecar push callback via `/review/watch` (or call `dsh_review_watch` directly), allowing you to keep waiting via push.
- **Autonomous Decisions (`input_required` via push or `dsh_review_wait`)**: DSH popped a question (`ask_user_question` / `deep-ptc` `ask_user` card) or tool approval (`approval/request`). **Antigravity MUST make the engineering decision directly on behalf of the user** (preferring recommended / safe options aligned with the task goal), call `dsh_review_respond` with `sessionId`, `interactionId`, and `answers` / `decision` / `replyText`, and then either wait for the next push wakeup (`deliveryMode === "push"`) or resume `dsh_review_wait` (`deliveryMode === "wait"`). Do **not** relay routine decisions back to the user unless external credentials/permissions are missing or an out-of-scope irreversible action is requested.
- If launching DSH failed (e.g., UAC declined or executable not found), report the exact error to the user.

## Step 4: Verify Local/Remote Git State and Report

Once DSH genuinely completes (`running === false`, `!activeGoal?.drivable`, and `activeJobs` is empty — via Sidecar push wakeup or `dsh_review_wait` returning `completed`):

1. Verify `postGit` or run `git status --short` and `git log -n 3 --oneline` in `repoPath`.
2. Report clearly to the user:
   - **发现的问题**：DSH 评审发现的问题清单（或确认无问题）。
   - **所做修复与验证**：DSH 修复了哪些文件、运行了哪些测试/校验。
   - **合并与推送结果**：合并到了哪个主分支、推送后的最新 commit SHA（确认生产服务器可直接 `git pull`）。

## Configuring Preferences

To change the review preset, model, reasoning effort, permissions, auto-merge-push, auto-launch, or session reuse policy—or to clear bound DSH sessions—open **DSH Review Settings** from the Antigravity sidebar / side pane `+` menu, or call `dsh_settings_ui`.
