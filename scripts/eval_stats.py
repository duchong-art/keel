#!/usr/bin/env python3
"""Keel 评测报表：拉取 /api/evals/export 的 CSV，聚合出可直接汇报的指标。

用法:
    python3 scripts/eval_stats.py                 # 从本地 API 拉最新批次
    python3 scripts/eval_stats.py keel-eval.csv   # 分析已导出的文件
"""
import csv
import sys
import urllib.request
from collections import Counter, defaultdict
from statistics import mean

BASE = "http://127.0.0.1:8787/api/evals/export"


def load_rows(source: str | None):
    if source:
        with open(source, newline="", encoding="utf-8") as fh:
            return list(csv.DictReader(fh))
    with urllib.request.urlopen(BASE, timeout=10) as resp:
        return list(csv.DictReader(line.decode("utf-8") for line in resp))


def score_keys(rows):
    return sorted({k for row in rows for k in row if k.startswith("machine_") and row[k] != ""})


def main():
    rows = load_rows(sys.argv[1] if len(sys.argv) > 1 else None)
    if not rows:
        print("批次为空")
        return
    keys = score_keys(rows)
    print(f"批次 {rows[0]['batch_id']}：{len(rows)} 条结果，维度 {', '.join(k.removeprefix('machine_') for k in keys)}\n")

    # 分维度均分（人工覆盖优先于机器分）
    eff = defaultdict(list)
    machine_only = defaultdict(list)
    for row in rows:
        for k in keys:
            dim = k.removeprefix("machine_")
            human = row.get(f"human_{dim}", "")
            value = int(human) if human != "" else int(row[k])
            eff[dim].append(value)
            machine_only[dim].append(int(row[k]))
    print("维度       机器均分  最终均分  复核改分条数")
    for dim in eff:
        changed = sum(1 for row in rows if row.get(f"human_{dim}", "") != "" and row[f"human_{dim}"] != row[f"machine_{dim}"])
        print(f"{dim:<10} {mean(machine_only[dim]):>7.2f} {mean(eff[dim]):>9.2f} {changed:>10}")

    # 严格 vs 松散的通过率（全维度 >=1 视为通过）
    profile_pass = defaultdict(lambda: [0, 0])
    for row in rows:
        passed = all(int(row.get(f"human_{k}", "") or row[k]) >= 1 for k in keys)
        profile_pass[row["profile"]][0] += int(passed)
        profile_pass[row["profile"]][1] += 1
    print("\n档位通过情况")
    for profile, (ok, total) in sorted(profile_pass.items()):
        print(f"  {profile:<8} {ok}/{total} = {ok / total * 100:.1f}%")

    # 失效标签 Top（归因分布）
    tags = Counter(tag for row in rows for tag in row["tags"].split("|") if tag and tag != "通过")
    print("\n失效标签 Top5")
    for tag, count in tags.most_common(5):
        print(f"  {tag}: {count}")

    votes = Counter(row["vote"] for row in rows if row.get("vote"))
    if votes:
        print(f"\nGSB 裁决: {dict(votes)}")


if __name__ == "__main__":
    main()
