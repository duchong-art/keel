export type Settings = {
  baseUrl: string;
  model: string;
  apiKey: string;
};

const settings: Settings = {
  baseUrl: "https://api.deepseek.com/v1",
  model: "deepseek-chat",
  apiKey: "",
};

export function getSettings(): Settings {
  return { ...settings };
}

export function updateSettings(patch: Partial<Settings>) {
  if (patch.baseUrl !== undefined) settings.baseUrl = patch.baseUrl.trim() || settings.baseUrl;
  if (patch.model !== undefined) settings.model = patch.model.trim() || settings.model;
  if (patch.apiKey?.trim()) settings.apiKey = patch.apiKey.trim();
  return { baseUrl: settings.baseUrl, model: settings.model, hasKey: Boolean(settings.apiKey) };
}
