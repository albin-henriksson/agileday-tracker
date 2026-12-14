import { load } from "@tauri-apps/plugin-store";
import { DEFAULT_ASSIST_SETTINGS, type ClaudeAssistSettings } from "../utils/claude-assist";

const STORE_FILE = "claude-assist.json";
const SETTINGS_KEY = "settings";

let storeInstance: Awaited<ReturnType<typeof load>> | null = null;

async function getStore() {
  if (!storeInstance) {
    storeInstance = await load(STORE_FILE, { autoSave: true, defaults: {} });
  }
  return storeInstance;
}

export async function loadAssistSettings(): Promise<ClaudeAssistSettings> {
  const store = await getStore();
  const saved = await store.get<Partial<ClaudeAssistSettings>>(SETTINGS_KEY);
  return { ...DEFAULT_ASSIST_SETTINGS, ...saved };
}

export async function saveAssistSettings(settings: ClaudeAssistSettings): Promise<void> {
  const store = await getStore();
  await store.set(SETTINGS_KEY, settings);
  await store.save();
}
