import { useSyncExternalStore } from "react";

export type SuiteEntry = {
  key: string;
  label: string;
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

/** 评测账本看的是哪个场景：keel 自己，还是外部接进来的 Agent。 */
export function useSuiteLedger() {
  const key = useSyncExternalStore(subscribe, () => picked);
  const list = useSyncExternalStore(subscribe, () => entries);
  const spec = list.find((item) => item.key === key) ?? null;
  return { key, spec, list, externals: list.filter((item) => item.key !== "keel") };
}
