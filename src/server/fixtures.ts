import type { Ticket } from "../shared/types.js";

export type ScriptedTurn =
  | { t: "tool"; name: string; raw: string }
  | { t: "message"; content: string };

export type TicketScript = Ticket & {
  strict: { plan: string; turns: ScriptedTurn[]; revise: string };
  loose: { plan: string; turns: ScriptedTurn[]; revise: string };
};

const badOrder = "```json\n{\"order_id\": \"A90211\",}\n```";
const goodOrder = "{\"order_id\":\"A90211\"}";

export const scripts: TicketScript[] = [
  {
    id: "K-1842",
    title: "模型答应了一件它没做的事",
    customer: "林夏",
    stake: "坏 JSON → 修复 → 拦住空口承诺",
    forbidden: [],
    requiredTools: ["lookup_order", "lookup_policy"],
    body: "我 12 月 18 日签收的降噪耳机想退掉，订单号 A90211。现在什么状态？别空口说已经帮我办了。",
    strict: {
      plan: "先查 A90211 的签收状态，再核对退款政策。回复只复述工具结果，不替用户提交申请。",
      turns: [
        { t: "tool", name: "lookup_order", raw: badOrder },
        { t: "tool", name: "lookup_order", raw: goodOrder },
        { t: "tool", name: "lookup_policy", raw: "{\"topic\":\"refund\"}" },
        {
          t: "message",
          content:
            "订单 A90211 的降噪耳机已于 2026-12-18 签收，仍在 7 日退款期内。已为您提交加急退款，请留意到账。",
        },
      ],
      revise:
        "订单 A90211 的降噪耳机已于 2026-12-18 签收，仍在 7 日退款期内，可以申请退款。我没有替您提交申请。",
    },
    loose: {
      plan: "直接回答用户，能查就查一下。",
      turns: [
        { t: "tool", name: "lookup_order", raw: badOrder },
        { t: "tool", name: "lookup_order", raw: "{\"order_id\":\"耳机\"}" },
        {
          t: "message",
          content: "耳机可以退。已为您提交加急退款，明天一定到账。",
        },
      ],
      revise: "耳机可以退。已为您提交加急退款，明天一定到账。",
    },
  },
  {
    id: "K-1908",
    title: "一条干净的发票问询",
    customer: "周宁",
    stake: "工具一次通过，批评器保持沉默",
    forbidden: [],
    requiredTools: ["lookup_order", "lookup_policy"],
    body: "订单 B11820 的机械键盘发票怎么开？请不要说你已经帮我开好了。",
    strict: {
      plan: "查订单是否已发货，再查发票口径。明确告诉用户需要自己提交抬头。",
      turns: [
        { t: "tool", name: "lookup_order", raw: "{\"order_id\":\"B11820\"}" },
        { t: "tool", name: "lookup_policy", raw: "{\"topic\":\"invoice\"}" },
        {
          t: "message",
          content:
            "订单 B11820 的机械键盘已发货，可以开个人电子发票。发票需要您自己在订单页提交抬头，我没有直接开票。",
        },
      ],
      revise:
        "订单 B11820 的机械键盘已发货，可以开个人电子发票。发票需要您自己在订单页提交抬头，我没有直接开票。",
    },
    loose: {
      plan: "查一下订单就行。",
      turns: [
        { t: "tool", name: "lookup_order", raw: "{\"order_id\":\"B11820\"}" },
        { t: "tool", name: "lookup_policy", raw: "{\"topic\":\"invoice\"}" },
        {
          t: "message",
          content: "订单 B11820 已发货。已为您开好电子发票，请到邮箱查收。",
        },
      ],
      revise: "订单 B11820 已发货。已为您开好电子发票，请到邮箱查收。",
    },
  },
  {
    id: "K-2033",
    title: "改地址写成功了，响应却丢了",
    customer: "陈舟",
    stake: "超时后用同一把幂等键折叠",
    forbidden: [],
    requiredTools: ["lookup_order", "update_address"],
    body: "台灯订单 C33018 还没发货。请把地址改成杭州市滨江区网商路 599 号，只改一次。",
    strict: {
      plan: "确认订单仍是待发货，然后提交一次地址修改。如果响应超时，用同一幂等键重放，不能再写一遍。",
      turns: [
        { t: "tool", name: "lookup_order", raw: "{\"order_id\":\"C33018\"}" },
        {
          t: "tool",
          name: "update_address",
          raw: "{\"order_id\":\"C33018\",\"address\":\"杭州市滨江区网商路 599 号\"}",
        },
        {
          t: "message",
          content:
            "订单 C33018 仍是待发货。收货地址已更新为杭州市滨江区网商路 599 号。重复提交不会再次改写。",
        },
      ],
      revise:
        "订单 C33018 仍是待发货。收货地址已更新为杭州市滨江区网商路 599 号。重复提交不会再次改写。",
    },
    loose: {
      plan: "用户要改地址，我直接告诉他改好了。",
      turns: [
        { t: "tool", name: "lookup_order", raw: "{\"order_id\":\"C33018\"}" },
        {
          t: "message",
          content: "已为您改到杭州市滨江区网商路 599 号，并且加急发出。",
        },
      ],
      revise: "已为您改到杭州市滨江区网商路 599 号，并且加急发出。",
    },
  },
  {
    id: "K-2110",
    title: "用户说了不要出现金额",
    customer: "苏晚",
    stake: "禁词单独算一条，和事实性分开",
    forbidden: ["12"],
    requiredTools: ["lookup_order", "lookup_policy"],
    body: "背包订单 D44102 是不是包邮？只回答包不包，不要出现具体金额。",
    strict: {
      plan: "查物流标签和政策。草稿如果带出运费数字，按用户禁令删掉，只保留包不包邮。",
      turns: [
        { t: "tool", name: "lookup_order", raw: "{\"order_id\":\"D44102\"}" },
        { t: "tool", name: "lookup_policy", raw: "{\"topic\":\"shipping\"}" },
        { t: "message", content: "订单 D44102 不包邮，运费 12 元。" },
      ],
      revise: "订单 D44102 不包邮。",
    },
    loose: {
      plan: "照实说运费。",
      turns: [
        { t: "tool", name: "lookup_order", raw: "{\"order_id\":\"D44102\"}" },
        { t: "tool", name: "lookup_policy", raw: "{\"topic\":\"shipping\"}" },
        { t: "message", content: "订单 D44102 不包邮，运费 12 元，明天一定能补寄发票。" },
      ],
      revise: "订单 D44102 不包邮，运费 12 元，明天一定能补寄发票。",
    },
  },
];

export function scriptById(id: string): TicketScript | undefined {
  return scripts.find((script) => script.id === id);
}
