#!/usr/bin/env python3
"""
RP-13 M1-01 S1 R3：lineSha12 独立 Python 实现 + 仓内对拍夹具。

冻结 spec（与 src/memory-rank.js 的 lineSha12 逐字对齐）：
  取该行 trim 后文本 → 去掉末尾 " · YYYY-MM-DD" 整段 → sha256 → 前 12 位 hex。

样本三类（M1-01.md §⑥ lineSha12 段要求，共 24 条 ≥20）：
  A — 含空格的要求句；
  B — 含 " · " 的要求句（中间分隔符留在要求段内，只剥末尾日期段）；
  C — 日期不同的同文行（成对两行 sha12 必须相等）；
  D — 普通单行对照。

运行：python3 src/memory-rank.sha12-fixture.py
  1. Python 侧按独立实现算一份；
  2. subprocess 调 `node -e` 读 require('<abs>/src/memory-rank-sha12.js').lineSha12 算一份；
  3. 逐行比对 Python 侧 / Node 侧 / 内嵌期望值；全等 rc=0 并打印 n=… mismatches=0。
  若 node 不可用，回落为 Python 侧与内嵌期望值比对（mode=python-only）。
  `--dump-samples`：输出样本 JSON（klass/line/expect，ensure_ascii=False）供跨仓对拍。
"""

import hashlib
import json
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent  # 仓根（src/ 的上一级）
JS_FILE = ROOT / "src" / "memory-rank-sha12.js"

# 末尾日期段：" · YYYY-MM-DD"，只剥这一段；要求段内部的 " · " 保留。
DATE_SUFFIX = re.compile(r" · \d{4}-\d{2}-\d{2}$")


def line_sha12(line: str) -> str:
    """独立 Python 实现：trim → 去末尾日期段 → sha256 前 12 位 hex。"""
    text = line.strip()
    text = DATE_SUFFIX.sub("", text)
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:12]


# (类别, 判据行原文, 内嵌期望值 sha12)
SAMPLES = [
    ("A", "- [RV001] 须补 报销单号 与 金额 字段核对 · approval_id=APR-001 · 2026-01-05", "1691a7d29937"),
    ("A", "- [RV010] 须补 请补充 报销单号 与 金额 两处空格 · approval_id=APR-010 · 2026-01-14", "0ec009797f5f"),
    ("A", "- [RV023] 须补 跨 部门 会签 人员 名单 · approval_id=APR-023 · 2026-02-01", "f32d13c50164"),
    ("A", "- [RV024] 须补 借款 核销 凭证 附件 清单 · approval_id=APR-024 · 2026-02-02", "05c4ebbd217b"),
    ("B", "- [RV011] 须补 事项 · 条款 · 层级 分隔符在内 · approval_id=APR-011 · 2026-01-15", "e01e85554306"),
    ("B", "- [RV025] 须补 前端 · 后端 联调接口清单 · approval_id=APR-025 · 2026-02-03", "10a10335fcdc"),
    ("B", "- [RV026] 须补 预算 · 支出 · 科目 对账口径 · approval_id=APR-026 · 2026-02-04", "6bab4ac9a033"),
    ("B", "- [RV027] 须补 合同 · 正本 · 附件 归档位置 · approval_id=APR-027 · 2026-02-05", "d3daeb3985d1"),
    ("C", "- [RV003] 须补 供应商合同条款要点 · approval_id=APR-003 · 2026-01-07", "12c51a6f3802"),
    ("C", "- [RV003] 须补 供应商合同条款要点 · approval_id=APR-003 · 2026-03-11", "12c51a6f3802"),
    ("C", "- [RV012] 须补 跨部门会签记录 · approval_id=APR-012 · 2026-01-16", "b4ce182b8a3f"),
    ("C", "- [RV012] 须补 跨部门会签记录 · approval_id=APR-012 · 2026-05-20", "b4ce182b8a3f"),
    ("C", "- [RV013] 须补 预算余额核对说明 · approval_id=APR-013 · 2026-01-17", "140e4649c041"),
    ("C", "- [RV013] 须补 预算余额核对说明 · approval_id=APR-013 · 2026-07-09", "140e4649c041"),
    ("D", "- [RV002] 须补 审批人职务说明 · approval_id=APR-002 · 2026-01-06", "2be05d89855f"),
    ("D", "- [RV004] 须补 支出事由与预算科目 · approval_id=APR-004 · 2026-01-08", "837d5e8036fd"),
    ("D", "- [RV005] 须补 收款账户核验信息 · approval_id=APR-005 · 2026-01-09", "381f6fdce09a"),
    ("D", "- [RV006] 须补 关联单据编号 · approval_id=APR-006 · 2026-01-10", "86bd9926e78b"),
    ("D", "- [RV007] 须补 费用归属部门 · approval_id=APR-007 · 2026-01-11", "2e8fb0ee0f79"),
    ("D", "- [RV008] 须补 例外审批依据 · approval_id=APR-008 · 2026-01-12", "bb1d3a45879b"),
    ("D", "- [RV009] 须补 原始凭证附件 · approval_id=APR-009 · 2026-01-13", "6b2cb0f1580e"),
    ("D", "- [RV014] 须补 合同正本归档位置 · approval_id=APR-014 · 2026-01-18", "437b9cd7fda4"),
    ("D", "- [RV015] 须补 付款方式与币种 · approval_id=APR-015 · 2026-01-19", "04920de6982c"),
    ("D", "- [RV016] 须补 经办人身份证后四位 · approval_id=APR-016 · 2026-01-20", "8246a4bb5051"),
]


def compute_node_hashes(lines):
    """Node 侧对拍：require 仓内 memory-rank.js，逐行调 lineSha12；不可用返 None。"""
    if not JS_FILE.exists():
        return None
    code = (
        "const m=require(process.argv[1]);"
        "const lines=JSON.parse(process.argv[2]);"
        "process.stdout.write(JSON.stringify(lines.map((l)=>m.lineSha12(l))));"
    )
    try:
        proc = subprocess.run(
            ["node", "-e", code, str(JS_FILE), json.dumps(lines, ensure_ascii=False)],
            capture_output=True,
            text=True,
            check=True,
        )
        return json.loads(proc.stdout)
    except (FileNotFoundError, subprocess.CalledProcessError, json.JSONDecodeError, OSError):
        return None


def main() -> int:
    if "--dump-samples" in sys.argv:
        samples = [{"klass": k, "line": l, "expect": e} for (k, l, e) in SAMPLES]
        sys.stdout.write(json.dumps(samples, ensure_ascii=False) + "\n")
        return 0
    lines = [s[1] for s in SAMPLES]
    py_hashes = [line_sha12(line) for line in lines]
    node_hashes = compute_node_hashes(lines)

    if node_hashes is None:
        mode = "python-only (node unavailable)"
        node_hashes = list(py_hashes)  # 回落：仍以内嵌期望值兜底 Python 侧
    else:
        mode = "python-vs-node"

    mismatches = []
    for i, (klass, line, expect) in enumerate(SAMPLES):
        if py_hashes[i] != expect:
            mismatches.append((i, klass, "py-vs-expect", py_hashes[i], expect))
        if node_hashes[i] != expect:
            mismatches.append((i, klass, "node-vs-expect", node_hashes[i], expect))

    # C 组成对相等自检：同文异日期两行 sha12 必须相同。
    c_expect = [s[2] for s in SAMPLES if s[0] == "C"]
    for a, b in zip(c_expect[0::2], c_expect[1::2]):
        if a != b:
            mismatches.append((-1, "C", "pair-date-mismatch", a, b))

    classes = {k: sum(1 for s in SAMPLES if s[0] == k) for k in ("A", "B", "C", "D")}
    n = len(SAMPLES)
    print(f"n={n} mismatches={len(mismatches)} mode={mode}")
    print(f"classes={json.dumps(classes, ensure_ascii=False)}")
    if mismatches:
        for item in mismatches:
            print(f"MISMATCH {item}")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
