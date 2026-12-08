#!/usr/bin/env python3
"""
Official-spec Modal grader for SWE-bench Verified using swebench>=5.0.2
TestSpec.image, official eval_script_list, and official get_eval_report(),
running directly on Modal 1.7 Sandbox API (working around upstream swebench
modal_eval breakage in 4.1.0/5.0.2).
"""

import argparse
import json
import shlex
from pathlib import Path

import modal
from datasets import load_dataset
from swebench.harness.grading import get_eval_report
from swebench.harness.utils import make_test_spec

CANONICAL_DATASET = "princeton-nlp/SWE-bench_Verified"
WRITE_CHUNK_BYTES = 64 * 1024


def write_sandbox_file(sb: modal.Sandbox, remote_path: str, text: str) -> None:
    """Write UTF-8 text into the Modal sandbox via chunked sb.open()."""
    data = text.encode("utf-8")
    with sb.open(remote_path, "wb") as f:
        for offset in range(0, len(data), WRITE_CHUNK_BYTES):
            f.write(data[offset : offset + WRITE_CHUNK_BYTES])


def grade_one(
    *,
    app: modal.App,
    pred: dict,
    ts,
    log_dir: Path,
    timeout: int,
) -> dict:
    instance_id = pred["instance_id"]
    patch = pred.get("model_patch") or ""
    inst_log_dir = log_dir / instance_id
    inst_log_dir.mkdir(parents=True, exist_ok=True)
    log_file = inst_log_dir / "test_output.txt"

    if not patch.strip():
        log_file.write_text("EMPTY_PATCH\n", encoding="utf-8")
        return {
            "instance_id": instance_id,
            "resolved": False,
            "status": "empty_patch",
            "log_file": str(log_file),
        }

    patch_path = "/tmp/patch.diff"
    eval_path = "/tmp/eval.sh"
    q_patch = shlex.quote(patch_path)
    q_eval = shlex.quote(eval_path)

    image = modal.Image.from_registry(ts.image)
    sb = modal.Sandbox.create(image=image, app=app, timeout=timeout, cpu=2)
    try:
        write_sandbox_file(sb, patch_path, patch if patch.endswith("\n") else patch + "\n")
        write_sandbox_file(sb, eval_path, ts.eval_script)

        # Reset /testbed between failed apply strategies so partial hunks and .rej
        # files from `git apply --reject` are never double-applied by `patch`.
        apply_cmd = (
            "cd /testbed && ("
            f"git apply -v {q_patch} || "
            f"(git checkout -- . && git clean -fd && git apply -v --reject {q_patch}) || "
            f"(git checkout -- . && git clean -fd && patch --batch --fuzz=5 -p1 -i {q_patch})"
            ") 2>&1"
        )
        p_apply = sb.exec("bash", "-c", apply_cmd)
        apply_out = p_apply.stdout.read()
        apply_rc = p_apply.wait()

        if apply_rc != 0:
            log_file.write_text(
                f">>>>> Patch Apply Failed (exit {apply_rc})\n{apply_out}\n",
                encoding="utf-8",
            )
            return {
                "instance_id": instance_id,
                "resolved": False,
                "status": "patch_apply_failed",
                "log_file": str(log_file),
            }

        # Merge stderr into stdout so test runner output stays chronologically inside
        # `>>>>> Start Test Output` / `>>>>> End Test Output` markers and avoids
        # separate-pipe deadlocks.
        p_eval = sb.exec("bash", "-c", f"bash {q_eval} 2>&1")
        eval_out = p_eval.stdout.read()
        eval_rc = p_eval.wait()

        combined = (
            f">>>>> Applied Patch\n{apply_out}\n"
            f">>>>> Eval Output (exit {eval_rc})\n{eval_out}\n"
        )
        log_file.write_text(combined, encoding="utf-8")
    finally:
        try:
            sb.terminate()
        except Exception:
            pass

    report = get_eval_report(ts, pred, str(log_file), include_tests_status=True)
    entry = report.get(instance_id, {})
    resolved = entry.get("resolved") is True
    return {
        "instance_id": instance_id,
        "resolved": resolved,
        "status": "resolved" if resolved else "unresolved",
        "patch_successfully_applied": entry.get("patch_successfully_applied", False),
        "infra_failure": entry.get("infra_failure", False),
        "tests_status": entry.get("tests_status"),
        "log_file": str(log_file),
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Grade SWE-bench predictions on Modal Sandboxes.")
    parser.add_argument("--predictions", required=True, help="Path to predictions-*.jsonl")
    parser.add_argument("--run-id", required=True, help="Run identifier")
    parser.add_argument("--out", required=True, help="Output judge JSON path")
    parser.add_argument(
        "--dataset",
        default=CANONICAL_DATASET,
        help=f"HF dataset name (default: {CANONICAL_DATASET}; HF alias: SWE-bench/SWE-bench_Verified)",
    )
    parser.add_argument("--timeout", type=int, default=600, help="Sandbox timeout seconds")
    parser.add_argument("--log-dir", default=None, help="Directory to store per-instance logs")
    args = parser.parse_args()

    out_path = Path(args.out).resolve()
    out_path.parent.mkdir(parents=True, exist_ok=True)
    log_dir = Path(args.log_dir).resolve() if args.log_dir else out_path.parent / "judge-logs" / args.run_id
    log_dir.mkdir(parents=True, exist_ok=True)

    preds = []
    with open(args.predictions, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if line:
                preds.append(json.loads(line))

    if not preds:
        raise SystemExit(f"No predictions found in {args.predictions}")

    ds = load_dataset(args.dataset, split="test")
    by_id = {row["instance_id"]: row for row in ds}

    app = modal.App.lookup("dsh-swebench-grader", create_if_missing=True)

    resolved_ids = []
    unresolved_ids = []
    error_ids = []
    details = []

    for i, pred in enumerate(preds, 1):
        iid = pred["instance_id"]
        row = by_id.get(iid)
        if row is None:
            print(f"[{i}/{len(preds)}] {iid}: ERROR (not in {args.dataset})")
            error_ids.append(iid)
            details.append({"instance_id": iid, "resolved": False, "status": "missing_instance"})
            continue

        ts = make_test_spec(row)
        print(f"[{i}/{len(preds)}] {iid}: grading on Modal ({ts.image})...", flush=True)
        try:
            res = grade_one(app=app, pred=pred, ts=ts, log_dir=log_dir, timeout=args.timeout)
            details.append(res)
            if res["resolved"]:
                resolved_ids.append(iid)
            else:
                unresolved_ids.append(iid)
            print(f"[{i}/{len(preds)}] {iid}: {res['status'].upper()}", flush=True)
        except Exception as exc:
            error_ids.append(iid)
            details.append({"instance_id": iid, "resolved": False, "status": "error", "error": str(exc)})
            print(f"[{i}/{len(preds)}] {iid}: ERROR ({exc})", flush=True)

    summary = {
        "run_id": args.run_id,
        "dataset": args.dataset,
        "total_submitted": len(preds),
        "completed_instances": len(resolved_ids) + len(unresolved_ids),
        "resolved_instances": len(resolved_ids),
        "unresolved_instances": len(unresolved_ids),
        "error_instances": len(error_ids),
        "resolved_ids": resolved_ids,
        "unresolved_ids": unresolved_ids,
        "error_ids": error_ids,
        "details": details,
    }
    out_path.write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
    print(
        f"DONE run_id={args.run_id} submitted={len(preds)} resolved={len(resolved_ids)} "
        f"unresolved={len(unresolved_ids)} errors={len(error_ids)} -> {out_path}"
    )


if __name__ == "__main__":
    main()
