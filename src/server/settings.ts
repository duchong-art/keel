export type Env = "prod" | "pre";

export type Settings = {
  baseUrl: string;
  model: string;
  apiKey: string;
  preBaseUrl: string;
  preModel: string;
  preApiKey: string;
};

const settings: Settings = {
  baseUrl: "https://api.deepseek.com/v1",
  model: "deepseek-chat",
  apiKey: "",
  preBaseUrl: "",
  preModel: "",
  preApiKey: "",
};

export function getSettings(): Settings {
  return { ...settings };
}

export function settingsView() {
  return {
    baseUrl: settings.baseUrl,
    model: settings.model,
    hasKey: Boolean(settings.apiKey),
    preBaseUrl: settings.preBaseUrl,
    preModel: settings.preModel,
    hasPreKey: Boolean(settings.preApiKey),
  };
}

export function updateSettings(patch: Partial<Settings>) {
  if (patch.baseUrl !== undefined) settings.baseUrl = patch.baseUrl.trim() || settings.baseUrl;
  if (patch.model !== undefined) settings.model = patch.model.trim() || settings.model;
  if (patch.apiKey?.trim()) settings.apiKey = patch.apiKey.trim();
  if (patch.preBaseUrl !== undefined) settings.preBaseUrl = patch.preBaseUrl.trim();
  if (patch.preModel !== undefined) settings.preModel = patch.preModel.trim();
  if (patch.preApiKey?.trim()) settings.preApiKey = patch.preApiKey.trim();
  return settingsView();
}

export function resolveEndpoint(env: Env) {
  if (env === "pre") {
    if (!settings.preBaseUrl || !settings.preApiKey) {
      throw new Error("预发端点还没配置：需要预发 baseUrl 与密钥（设置抽屉里填）");
    }
    return {
      baseUrl: settings.preBaseUrl,
      model: settings.preModel || settings.model,
      apiKey: settings.preApiKey,
    };
  }
  if (!settings.apiKey) throw new Error("还没有填写模型密钥");
  return { baseUrl: settings.baseUrl, model: settings.model, apiKey: settings.apiKey };
}
