import { load } from "@tauri-apps/plugin-store";

const LOCAL_API_STORE_FILE = "local-api.json";
const ENABLED_KEY = "enabled";

let storeInstance: Awaited<ReturnType<typeof load>> | null = null;

async function getStore() {
  if (!storeInstance) {
    storeInstance = await load(LOCAL_API_STORE_FILE, { autoSave: true, defaults: {} });
  }
  return storeInstance;
}

export async function loadLocalApiEnabled(): Promise<boolean> {
  const store = await getStore();
  return (await store.get<boolean>(ENABLED_KEY)) ?? false;
}

export async function saveLocalApiEnabled(enabled: boolean): Promise<void> {
  const store = await getStore();
  await store.set(ENABLED_KEY, enabled);
  await store.save();
}
