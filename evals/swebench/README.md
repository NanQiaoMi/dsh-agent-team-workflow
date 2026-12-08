# SWE-bench Verified 分层实测指南

本目录存放基于 `princeton-nlp/SWE-bench_Verified`（HuggingFace 别名：`SWE-bench/SWE-bench_Verified`）的自动化实测脚本与分层子集配置，严格遵守 ADR-008：
只记录真实 DSH 运行产物与 SWE-bench 官方裁判结果，不与结构性 bench 数字混用。

## 1. 固定分层子集（`subset-v1.json`）

- **Tier 1（10 题）**：多文件 / 中难题（`difficulty` 为 `15 min - 1 hour` 或 `1-4 hours`，且 gold patch 涉及 ≥ 2 个文件）。
- **Tier 2（5 题）**：单文件 / 常规题（`difficulty` 为 `<15 min fix`，单文件）。
- `subset-v1.json` 仅保存非泄题元信息（`instance_id`, `repo`, `base_commit`, `problem_statement` 等），**不含** `patch` 或 `test_patch`。
- **工作区防泄题隔离**：`run-eval.mjs` 使用本地 bare mirror 缓存远端仓库，但每个任务的工作区通过 `git archive` 仅导出 `base_commit` 对应目录树，再初始化全新的单提交 `git init -b main` 仓库（无 `origin` remote、无任何 tag 或 `base_commit` 之后的提交对象）。
- **Patch 提取过滤**：`extractPatch()` 在分支 diff 与工作区 diff 两条路径均排除环境/构建/缓存产物（`.agentteam`, `.venv`, `venv`, `env`, `__pycache__`, `*.pyc`, `.pytest_cache`, `.mypy_cache`, `.tox`, `*.egg-info`, `build`, `dist`, `node_modules`），并在工作区回退路径跳过二进制文件与超限（>1 MiB）未跟踪文件。

重新生成子集：

```bash
node evals/swebench/select-subset.mjs
```

## 2. 实验组与 Overlay 配置说明

- **Arm S（`overlays/arm-s-solo.yml`）**：单 agent 对照组（遵循 ADR-051 配置对等原则），禁用 `agent-team` 与 `agent-team-workflow`，并锁定与 Arm C/P 相同的 `provider` / `model`。`run-eval.mjs` 会传入 `--patch overlays/arm-s-solo.yml` 并在 `meta.json` 记录 `provider`、`model`、`overlay`。
- **Arm C（`overlays/arm-c-default.yml`）**：当前 `main` 默认配置（ADR-048）。由于 SWE-bench Verified 跨多个异构 Python 仓库，默认 `gitVerifyCommands: []`。**注意**：当 `gitVerifyCommands: []` 时宿主验证不会执行，因此依赖 host verify 的开关（如 `autoApproveLowRisk`、`earlyDownstreamStart`、`reviewReuseHostVerify`、`verifyCache`、`hostVerifyOnReport`）在未配置仓库级测试命令时处于惰性状态，不会触发自动放行或下游提前开工。
- **Arm P（`overlays/arm-p-fastpath.yml`）**：`fastPath: true` 以宿主验证替代同行评审，`team_flow_plan` 强制要求 `hostVerifyOnReport: true` 且 `gitVerifyCommands` **非空**（按仓库/任务配置可执行测试命令）。在未填写 `gitVerifyCommands` 时，`run-eval.mjs` 会在启动前直接快速失败并给出明确提示。

## 3. 运行实测（支持交替轮换与断点续跑）

1 题冒烟测试（Arm S vs Arm C）：

```bash
node evals/swebench/run-eval.mjs \
  --subset evals/swebench/subset-v1.json \
  --arms s,c --tier 2 --limit 1 --timeout-min 10 \
  --out-dir evals/swebench/results/smoke-1
```

完整 15 题 × 2 组（每题 S/C 交替，单题 20 分钟硬超时，支持 `--resume` 断点续跑）：

```bash
node evals/swebench/run-eval.mjs \
  --subset evals/swebench/subset-v1.json \
  --arms s,c --interleave --timeout-min 20 --resume \
  --out-dir evals/swebench/results/run-v1
```

可选：在为目标仓库/任务配置非空 `gitVerifyCommands` 后，于 Tier 2 简单题加测 Arm P（`fastPath: true`）：

```bash
# 需先在 overlays/arm-p-fastpath.yml 中配置适用于目标仓库的 gitVerifyCommands
node evals/swebench/run-eval.mjs \
  --subset evals/swebench/subset-v1.json \
  --arms p --tier 2 --timeout-min 20 --resume \
  --out-dir evals/swebench/results/run-v1
```

## 4. 官方裁判打分

### 方案 A：Modal 云端官方裁判（免装 Docker，推荐）

```bash
# 首次登录（Intel x86_64 Mac 需固定 --python 3.12 与 cbor2<6，有代理时加 api-proxy-support）
uvx --python 3.12 --with "modal[api-proxy-support]" --with "cbor2<6" modal setup

# 使用官方 SWE-bench 镜像 + eval_script + get_eval_report 在 Modal Sandbox 打分
# 默认数据集为 princeton-nlp/SWE-bench_Verified（可用 --dataset 覆盖）
uvx --python 3.12 --from swebench --with "modal[api-proxy-support]" --with "cbor2<6" \
  python evals/swebench/grade-modal.py \
  --predictions evals/swebench/results/run-v1/predictions-s.jsonl \
  --run-id dsh-swebench-s \
  --out evals/swebench/results/run-v1/judge-s.json

uvx --python 3.12 --from swebench --with "modal[api-proxy-support]" --with "cbor2<6" \
  python evals/swebench/grade-modal.py \
  --predictions evals/swebench/results/run-v1/predictions-c.jsonl \
  --run-id dsh-swebench-c \
  --out evals/swebench/results/run-v1/judge-c.json
```

### 方案 B：本地 Docker

```bash
uvx --python 3.12 --from swebench --with "cbor2<6" python -m swebench.harness.run_evaluation \
  --dataset_name princeton-nlp/SWE-bench_Verified \
  --predictions_path evals/swebench/results/run-v1/predictions-c.jsonl \
  --max_workers 2 --run_id dsh-swebench-c
```

## 5. 生成 ADR-008 对比报告

```bash
node evals/swebench/summarize.mjs \
  --results-dir evals/swebench/results/run-v1 \
  --judge-s evals/swebench/results/run-v1/judge-s.json \
  --judge-c evals/swebench/results/run-v1/judge-c.json \
  --out evals/swebench/results/run-v1/summary.md
```

## 6. 单元测试

```bash
node --test evals/swebench/test/*.test.mjs
```
