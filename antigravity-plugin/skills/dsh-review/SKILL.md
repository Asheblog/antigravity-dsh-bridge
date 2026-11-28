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

## Step 2: Start or Continue DSH Review (Auto-Discovers & Auto-Launches DSH)

Call `dsh_review_start`:

- `repoPath`: repository root path.
- `taskSummary`: concise summary of what was implemented, modified files, and checks already run.
- `conversationId`: current Antigravity conversation ID when available.
- Uses DSH Desktop's active default preset/model unless overridden via parameters or `DSH_REVIEW_PRESET` / `DSH_REVIEW_PROVIDER` / `DSH_REVIEW_MODEL` / `DSH_REVIEW_REASONING`.
  - If the user asked not to push to remote yet, set `autoMergePush: false`.
  - If DeepSeek Harness Desktop is offline, `dsh_review_start` automatically locates `DeepSeek Harness.exe` and launches it before starting the review.
- For repeat reviews on the same task/repo, **keep `newSession: false`** (or pass the prior `sessionId`) so DSH continues in the exact same conversation context.

## Step 3: Wait Through Subagents and Background Jobs

Call `dsh_review_wait` with the returned `sessionId`, `afterSeq`, and `repoPath`:

- If `status === "running"`: DSH (or its subagents / background test jobs) is still working. Call `dsh_review_wait` again with the **same** `sessionId` and `afterSeq` until it settles.
- If `status === "input_required"`: relay DSH's question (`pendingInput` + latest message) to the user.
- If launching DSH failed (e.g., UAC declined or executable not found), report the exact error to the user.

## Step 4: Verify Local/Remote Git State and Report

Once `dsh_review_wait` returns `completed`:

1. Verify `postGit` or run `git status --short` and `git log -n 3 --oneline` in `repoPath`.
2. Report clearly to the user:
   - **发现的问题**：DSH 评审发现的问题清单（或确认无问题）。
   - **所做修复与验证**：DSH 修复了哪些文件、运行了哪些测试/校验。
   - **合并与推送结果**：合并到了哪个主分支、推送后的最新 commit SHA（确认生产服务器可直接 `git pull`）。
