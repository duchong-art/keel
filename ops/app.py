#!/usr/bin/env python3
"""Keel 演示用的云运维后端 mock（CloudDoctor Ops API）.

契约 openapi.json 原样挂在 GET /openapi.json；data.json 载入后只改内存副本，永不落盘。
仅标准库：`python3 ops/app.py [--port 8799]`，绑定 127.0.0.1。
校验顺序固定为 auth(401) -> RAM(403) -> 限流(429) -> 上游模拟(503) -> 参数，
保证 BFF 的重复跑测拿到完全确定的结果。
X-Keel-Simulate 支持 throttle / upstream / timeout 三种注入，与 src/server/opslocal.ts 的
进程内镜像逐条对齐；timeout 只在写操作真正落库之后才丢响应，用于演示悬挂写与幂等重放。
POST /admin/reset 是带外的演示复位开关，清掉写操作落过的状态与限流计数，不在契约里；
Keel 的「重置演示」两边都会打一次，保证换传输前后同一套问句给出同样的数字。
"""
from __future__ import annotations

import argparse
import copy
import hashlib
import json
import math
import re
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

SERVICE = "clouddoctor-ops-mock"
BASE = Path(__file__).resolve().parent
FULL_TOKEN = "keel-sso-token"
RO_TOKEN = "keel-readonly-token"
MONTH_RE = re.compile(r"^\d{4}-\d{2}$")
GROUP_KEYS = {"instance": "instanceId", "product": "product", "region": "regionId"}
CORS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": ("Authorization, Content-Type, Idempotency-Key, "
                                     "X-Request-Id, X-Keel-Delay-Ms, X-Keel-Simulate"),
    "Access-Control-Expose-Headers": "X-Request-Id",
}

DATA: dict = {}          # data.json 原文，只读（bills / cleanupCatalog / throttle）
STATE: dict = {}         # 可被写操作改动的内存副本
SPEC_RAW: bytes = b""    # openapi.json 原始字节，逐字返回
SPEC_VERSION = "0"
CLEAN_CACHE: dict = {}   # Idempotency-Key -> 首次执行的回执（不含 deduped 差异）
CALLS: dict = {}         # token -> 已受理的 /api/* 请求数
LOCK = threading.Lock()


class RawBytes:
    """payload 已是成品字节（openapi.json），跳过 JSON 序列化。"""
    def __init__(self, blob: bytes):
        self.blob = blob


class ApiError(Exception):
    def __init__(self, code: str, status: int, message: str, retry_after: int | None = None):
        super().__init__(message)
        self.code, self.status, self.message = code, status, message
        self.headers = {"Retry-After": str(retry_after)} if retry_after is not None else {}
        self.retry_after = retry_after


def bootstrap() -> None:
    global DATA, STATE, SPEC_RAW, SPEC_VERSION
    DATA = json.loads((BASE / "data.json").read_text(encoding="utf-8"))
    SPEC_RAW = (BASE / "openapi.json").read_bytes()
    SPEC_VERSION = json.loads(SPEC_RAW)["info"]["version"]
    STATE = {k: copy.deepcopy(DATA[k]) for k in ("instances", "disks", "trends")}
    STATE["snapshotAt"] = DATA["snapshotAt"]


def reset_state() -> None:
    """把内存态倒回 data.json：写操作落过的磁盘水位、幂等缓存、限流计数一起清零。"""
    with LOCK:
        bootstrap()
        CLEAN_CACHE.clear()
        CALLS.clear()


# ---------- 参数与数据小工具 ----------

def qp(query: dict, name: str) -> str | None:
    vals = query.get(name)
    if not vals:
        return None
    v = vals[0].strip()
    return v or None


def qnum(query: dict, name: str, default, kind=float):
    raw = qp(query, name)
    if raw is None:
        return default
    try:
        return kind(raw)
    except ValueError:
        raise ApiError("INVALID_PARAMETER", 400, f"参数 {name} 需为合法数值，收到 {raw!r}")


def find_instance(instance_id: str):
    return next((i for i in STATE["instances"] if i["instanceId"] == instance_id), None)


def require_instance(instance_id: str | None):
    inst = find_instance(instance_id) if instance_id else None
    if inst is None:
        raise ApiError("INSTANCE_NOT_FOUND", 404,
                       f"实例 {instance_id or '(空)'} 不存在或已释放，请先调用 listInstances 取真实 ID")
    return inst


def find_mount(instance_id: str, mount: str | None):
    if not mount:
        return None
    return next((m for m in STATE["disks"].get(instance_id, []) if m["mount"] == mount), None)


def uniq(vals):
    return list(dict.fromkeys(vals))


def unambiguous(rows, field):
    vals = uniq([r[field] for r in rows if r.get(field) is not None])
    return vals[0] if len(vals) == 1 else None


def prev_month(month: str) -> str:
    y, m = int(month[:4]), int(month[5:7]) - 1
    if m == 0:
        y, m = y - 1, 12
    return f"{y:04d}-{m:02d}"


# ---------- 六个操作 ----------

def list_instances(query: dict):
    region, status, tag = qp(query, "regionId"), qp(query, "status"), qp(query, "tag")
    out = [copy.deepcopy(i) for i in STATE["instances"]
           if (region is None or i["regionId"] == region)
           and (status is None or i["status"] == status)
           and (tag is None or tag in i.get("tags", []))]
    return 200, out


def water_level(query: dict):
    iid = qp(query, "instanceId")
    require_instance(iid)
    mounts = STATE["disks"].get(iid, [])
    mount = qp(query, "mount")
    if mount is not None:
        m = find_mount(iid, mount)
        if m is None:
            raise ApiError("INVALID_PARAMETER", 400, f"实例 {iid} 没有挂载点 {mount}")
        mounts = [m]
    return 200, {"instanceId": iid, "snapshotAt": STATE["snapshotAt"],
                 "mounts": copy.deepcopy(mounts)}


def synth_trend(m: dict, hours: int):
    # data.json 没有预置序列时的确定性斜坡：从 08:00 起每 2h 一个点、共 12 点
    g = m.get("growthPctPerDay", 0)
    written = round(m["sizeGiB"] * g / 100 * (2 / 24), 1)  # 2 小时窗口写入量
    mm, dd = (int(x) for x in STATE["snapshotAt"][5:10].split("-"))
    pts = [{"hour": f"{mm:02d}-{dd + t // 24:02d} {t % 24:02d}:00",
            "usedPct": round(m["usedPct"] - g + g * i / 12, 1),
            "writtenGiB": written}
           for i, t in enumerate(range(8, 8 + 24, 2))]
    return pts[-hours:]


def trend(query: dict):
    iid = qp(query, "instanceId")
    require_instance(iid)
    mount = qp(query, "mount")
    m = find_mount(iid, mount)
    if m is None:
        raise ApiError("INVALID_PARAMETER", 400, f"实例 {iid} 没有挂载点 {mount or '(空)'}")
    hours = qnum(query, "hours", 24, int)
    if not 1 <= hours <= 168:
        raise ApiError("INVALID_PARAMETER", 400, "hours 需在 1-168 之间")
    series = STATE["trends"].get(f"{iid}:{mount}")
    return 200, copy.deepcopy(series[-hours:]) if series else synth_trend(m, hours)


def group_bill(rows, group_by: str, region: str | None):
    """聚合账单为 BillItem 列表（amount 取整）；_total 保留未取整总额供环比。"""
    if region:
        rows = [r for r in rows if r.get("regionId") == region]
    groups: dict = {}
    for r in rows:
        groups.setdefault(r[GROUP_KEYS[group_by]], []).append(r)
    inst_index = {i["instanceId"]: i for i in STATE["instances"]}
    out = []
    for key, g in groups.items():
        total = sum(r["amount"] for r in g)
        item = {"key": key, "amount": round(total), "_total": total}
        inst = inst_index.get(key) if group_by == "instance" else None
        if group_by == "product":
            item["product"] = key
        else:
            # product 是 BillItem 必填字段：组内多产品时用 "/" 拼接而不是丢弃
            item["product"] = "/".join(uniq([r["product"] for r in g]))
        if group_by == "region":
            item["regionId"] = key
        elif inst:
            item["regionId"] = inst["regionId"]
        else:
            v = unambiguous(g, "regionId")
            if v:
                item["regionId"] = v
        paid = (inst.get("paidType") if inst else None) or unambiguous(g, "paidType")
        if paid:
            item["paidType"] = paid
        out.append(item)
    return out


def bill(query: dict):
    month = qp(query, "month")
    if not month or not MONTH_RE.match(month):
        raise ApiError("INVALID_PARAMETER", 400, f"month 需为 YYYY-MM 格式，收到 {month!r}")
    group_by = qp(query, "groupBy") or "instance"
    if group_by not in GROUP_KEYS:
        raise ApiError("INVALID_PARAMETER", 400, "groupBy 仅支持 product / instance / region")
    region = qp(query, "regionId")
    prev = {e["key"]: e["_total"] for e in group_bill(DATA["bills"].get(prev_month(month), []), group_by, region)}
    items = group_bill(DATA["bills"].get(month, []), group_by, region)
    for e in items:
        total = e.pop("_total")
        base = prev.get(e["key"])
        e["momPct"] = round((total - base) / base * 100, 1) if base else None
    items.sort(key=lambda e: (-e["amount"], e["key"]))
    return 200, items


def idle(query: dict):
    region = qp(query, "regionId")
    max_cpu = qnum(query, "maxCpuAvg", 15.0)
    min_cost = qnum(query, "minMonthlyCost", 100.0)
    out = []
    for i in STATE["instances"]:
        if "idleAction" not in i or i["cpuAvg"] > max_cpu or i["monthlyCost"] < min_cost:
            continue
        if region and i["regionId"] != region:
            continue
        out.append({"instanceId": i["instanceId"], "name": i["name"], "cpuAvg": i["cpuAvg"],
                    "memAvg": i["memAvg"], "idleDays": i.get("idleDays", 0),
                    "monthlyCost": i["monthlyCost"], "action": i["idleAction"],
                    "saveCost": i.get("saveCost", 0), "owner": i.get("owner", "")})
    out.sort(key=lambda e: (-e["saveCost"], e["instanceId"]))
    return 200, out


def cleanup(headers, body: bytes):
    key = (headers.get("Idempotency-Key") or "").strip()
    simulate = (headers.get("X-Keel-Simulate") or "").strip()
    if len(key) < 8:
        raise ApiError("INVALID_PARAMETER", 400,
                       "缺少 Idempotency-Key：写操作必须携带 ≥8 字符的幂等键，"
                       "由 BFF 按会话+操作+参数派生后注入，模型不参与编造")
    try:
        payload = json.loads(body.decode("utf-8")) if body else {}
    except (UnicodeDecodeError, json.JSONDecodeError):
        raise ApiError("INVALID_PARAMETER", 400, "请求体需为合法 JSON")
    if not isinstance(payload, dict):
        raise ApiError("INVALID_PARAMETER", 400, "请求体需为 JSON 对象")
    iid = str(payload.get("instanceId") or "").strip()
    mount = str(payload.get("mount") or "").strip()
    target = str(payload.get("target") or "").strip()
    if not (iid and mount and target):
        raise ApiError("INVALID_PARAMETER", 400, "instanceId / mount / target 均为必填")
    keep_days = payload.get("keepDays", 7)
    if not isinstance(keep_days, int) or isinstance(keep_days, bool) or not 1 <= keep_days <= 90:
        raise ApiError("INVALID_PARAMETER", 400, "keepDays 需为 1-90 的整数")

    with LOCK:
        hit = CLEAN_CACHE.get(key)
        fresh = hit is None
        if hit is not None:
            receipt = dict(hit, deduped=True)  # 命中幂等：原样返回，不再动状态
        else:
            require_instance(iid)
            m = find_mount(iid, mount)
            if m is None:
                raise ApiError("INVALID_PARAMETER", 400, f"实例 {iid} 没有挂载点 {mount}")
            cat = DATA["cleanupCatalog"].get(f"{iid}:{mount}:{target}")
            if cat is None:
                raise ApiError("INVALID_PARAMETER", 400, f"该挂载点没有可清理的 {target} 类目")
            receipt = {"cleanupId": "cln_" + hashlib.md5(key.encode("utf-8")).hexdigest()[:8],
                       "instanceId": iid, "mount": mount, "target": target, "keepDays": keep_days,
                       "freedGiB": cat["freedGiB"], "usedPctBefore": m["usedPct"],
                       "usedPctAfter": cat["usedPctAfter"], "deduped": False}
            m["usedGiB"] = round(m["usedGiB"] - cat["freedGiB"], 1)
            m["usedPct"] = cat["usedPctAfter"]
            g = m.get("growthPctPerDay", 0)
            # 腾出空间后剩余天数要重算，否则水位卡还会显示清理前的"3 天打满"。
            m["daysToFull"] = max(1, math.ceil((100 - m["usedPct"]) / g)) if g > 0 else None
            m["stale"] = False  # 写路径刷新过，这条水位不再是陈旧快照
            CLEAN_CACHE[key] = receipt

    delay = (headers.get("X-Keel-Delay-Ms") or "").strip()
    if delay.isdigit():
        time.sleep(min(int(delay), 10000) / 1000)  # 模拟「已落库但响应丢失」的窗口，写不丢

    if fresh and simulate == "timeout":
        # 状态已经改了才丢响应，这才是真实的悬挂写：重放必须命中幂等键，而不是再清一次。
        raise ApiError("CLIENT_TIMEOUT", 504,
                       "写操作已提交但响应丢失；请用同一把 Idempotency-Key 重放，换键会造成重复释放")
    return 200, receipt


GET_ROUTES = {
    "/api/instances": list_instances,
    "/api/disk/water-level": water_level,
    "/api/disk/trend": trend,
    "/api/cost/bill": bill,
    "/api/cost/idle": idle,
}


def handle(method: str, path: str, query: dict, headers, body: bytes, rid: str):
    """分发入口：返回 (status, payload, extra_headers)，业务失败抛 ApiError。"""
    if path == "/healthz":
        return 200, {"ok": True, "service": SERVICE, "version": SPEC_VERSION,
                     "instances": len(STATE["instances"]), "snapshotAt": STATE["snapshotAt"]}, {}
    if path == "/admin/reset":
        # 带外的演示复位开关，故意不写进 openapi.json：它不是 Agent 能调用的工具，
        # 重置权限出现在契约里，模型就可能把它当成一次「修复动作」。
        reset_state()
        return 200, {"ok": True, "snapshotAt": STATE["snapshotAt"], "instances": len(STATE["instances"])}, {}
    if path == "/openapi.json":
        return 200, RawBytes(SPEC_RAW), {}
    if not path.startswith("/api/"):
        raise ApiError("INVALID_PARAMETER", 404, f"未知接口：{method} {path}")

    auth = headers.get("Authorization") or ""
    token = auth[7:].strip() if auth.startswith("Bearer ") else ""
    if token not in (FULL_TOKEN, RO_TOKEN):
        raise ApiError("AUTH_EXPIRED", 401,
                       "缺少或无效的 Authorization: Bearer 票，请回主平台重新换取 SSO token，勿重试坏票")
    if path == "/api/disk/cleanup" and method == "POST" and token == RO_TOKEN:
        raise ApiError("RAM_DENIED", 403,
                       "当前子账号缺少 ecs:CleanupDisk 权限，无法执行磁盘清理，请在回复中明确说明无权限")

    every = int(DATA["throttle"]["burstEvery"])
    with LOCK:
        CALLS[token] = CALLS.get(token, 0) + 1
        seq = CALLS[token]
    if seq % every == 0:
        raise ApiError("THROTTLED", 429, "命中用户级限流，请按 retryAfter 秒数退避后重试", retry_after=2)
    simulate = (headers.get("X-Keel-Simulate") or "").strip()
    if simulate == "throttle":
        raise ApiError("THROTTLED", 429, "命中用户级限流，请按 retryAfter 秒数退避后重试", retry_after=2)
    if simulate == "upstream":
        raise ApiError("UPSTREAM_UNAVAILABLE", 503,
                       "上游监控源超时，请降级读取 BFF 缓存快照，并标注数据截止时间")

    if method == "POST":
        if path != "/api/disk/cleanup":
            raise ApiError("INVALID_PARAMETER", 404, f"未知接口：{method} {path}")
        return cleanup(headers, body) + ({},)
    fn = GET_ROUTES.get(path)
    if fn is None:
        raise ApiError("INVALID_PARAMETER", 404, f"未知接口：{method} {path}")
    return fn(query) + ({},)


class Handler(BaseHTTPRequestHandler):
    server_version = SERVICE

    def do_GET(self):
        self._run("GET")

    def do_POST(self):
        self._run("POST")

    def do_OPTIONS(self):
        self._respond(204, None, new_request_id(), {})

    def _run(self, method: str):
        rid = new_request_id()
        parsed = urlparse(self.path)
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else b""
        try:
            status, payload, extra = handle(method, parsed.path, parse_qs(parsed.query), self.headers, body, rid)
        except ApiError as e:
            err = {"code": e.code, "message": e.message, "requestId": rid}
            if e.retry_after is not None:
                err["retryAfter"] = e.retry_after
            status, payload, extra = e.status, err, e.headers
        except Exception as e:  # 契约没有通用 500 码，兜底按上游不可用暴露
            status = 503
            payload = {"code": "UPSTREAM_UNAVAILABLE", "message": f"mock 内部异常: {e}", "requestId": rid}
            extra = {}
        self._respond(status, payload, rid, extra)

    def _respond(self, status: int, payload, rid: str, extra: dict):
        body = (payload.blob if isinstance(payload, RawBytes)
                else b"" if payload is None
                else json.dumps(payload, ensure_ascii=False).encode("utf-8"))
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Request-Id", rid)
        for k, v in CORS.items():
            self.send_header(k, v)
        for k, v in extra.items():
            self.send_header(k, v)
        self.end_headers()
        if body:
            self.wfile.write(body)

    def log_message(self, fmt, *args):
        pass  # 演示时保持终端安静


def new_request_id() -> str:
    return str(uuid.uuid4())


def main():
    ap = argparse.ArgumentParser(description=SERVICE)
    ap.add_argument("--port", type=int, default=8799)
    args = ap.parse_args()
    bootstrap()
    srv = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    print(f"[{SERVICE}] http://127.0.0.1:{args.port} snapshotAt={STATE['snapshotAt']} "
          f"instances={len(STATE['instances'])}", flush=True)
    srv.serve_forever()  # handle_interrupt 默认处理 Ctrl+C


if __name__ == "__main__":
    main()
