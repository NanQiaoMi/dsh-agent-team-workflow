# SWE-bench Verified 分层实测指南

本目录存放基于 `princeton-nlp/SWE-bench_Verified` 的自动化实测脚本与分层子集配置，严格遵守 ADR-008：
只记录真实 DSH 运行产物与 SWE-bench 官方裁判结果，不与结构性 bench 数字混用。

## 1. 固定分层子集（`subset-v1.json`）

- **Tier 1（10 题）**：多文件 / 中难题（`difficulty` 为 `15 min - 1 hour` 或 `1-4 hours`，且 gold patch 涉及 ≥ 2 个文件）。
- **Tier 2（5 题）**：单文件 / 常规题（`difficulty` 为 `<15 min fix`，单文件）。
- `subset-v1.json` 仅保存非泄题元信息（`instance_id`, `repo`, `base_commit`, `problem_statement` 等），**不含** `patch` 或 `test_patch`。

重新生成子集：

```bash
node evals/swebench/select-subset.mjs
```

## 2. 运行实测（支持交替轮换与断点续跑）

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

可选：在 Tier 2 简单题加测 Arm P（`fastPath: true`）：

```bash
node evals/swebench/run-eval.mjs \
  --subset evals/swebench/subset-v1.json \
  --arms p --tier 2 --timeout-min 20 --resume \
  --out-dir evals/swebench/results/run-v1
```

## 3. 官方裁判打分

### 方案 A：Modal 云端官方裁判（免装 Docker，推荐）

```bash
# 首次登录（Intel x86_64 Mac 需固定 --python 3.12 与 cbor2<6，有代理时加 api-proxy-support）
uvx --python 3.12 --with "modal[api-proxy-support]" --with "cbor2<6" modal setup

# 使用官方 SWE-bench 镜像 + eval_script + get_eval_report 在 Modal Sandbox 打分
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
  --dataset_name SWE-bench/SWE-bench_Verified \
  --predictions_path evals/swebench/results/run-v1/predictions-c.jsonl \
  --max_workers 2 --run_id dsh-swebench-c
```

## 4. 生成 ADR-008 对比报告

```bash
node evals/swebench/summarize.mjs \
  --results-dir evals/swebench/results/run-v1 \
  --judge-s evals/swebench/results/run-v1/judge-s.json \
  --judge-c evals/swebench/results/run-v1/judge-c.json \
  --out evals/swebench/results/run-v1/summary.md
```
