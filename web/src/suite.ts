import { useSyncExternalStore } from "react";

export type SuiteEntry = {
  key: string;
  label: string;
  /** 跑测在本仓库的页面里，还是由外部调用方推轨迹过来。 */
  inRepo?: boolean;
  profiles: string[];
  metrics: string[];
  issueTypes: string[];
  rubrics: number;
};

const KEY = "keel-suite";

let entries: SuiteEntry[] = [];
let picked = localStorage.getItem(KEY) || "keel";
const listeners = new Set<() => void>();

function emit() {
  for (const fn of listeners) fn();
}

export function setSuites(list: SuiteEntry[]) {
  entries = list;
  emit();
}

export function pickSuite(key: string) {
  picked = key;
  localStorage.setItem(KEY, key);
  emit();
}

function subscribe(onChange: () => void) {
  listeners.add(onChange);
  return () => {
    listeners.delete(onChange);
  };
}

/** 评测账本看的是哪个场景：本仓库的两个 Agent（工单、运维对话），还是外部接进来的 Agent。 */
export function useSuiteLedger() {
  const key = useSyncExternalStore(subscribe, () => picked);
  const list = useSyncExternalStore(subscribe, () => entries);
  const spec = list.find((item) => item.key === key) ?? null;
  return { key, spec, list, externals: list.filter((item) => item.key !== "keel" && !item.inRepo) };
}

/** 账本里这批结果是哪儿跑出来的：本仓库的页面，还是外部调用方。 */
export function runSourceOf(spec: SuiteEntry | null) {
  if (!spec || spec.key === "keel") return "运行页 / 评测页";
  return spec.inRepo ? "运维对话页" : "调用方那边";
}
