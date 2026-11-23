export type Credentials = { username: string; password: string };
export type Keychain = {
  get(username: string): Promise<string | null>;
  save(username: string, password: string): Promise<void>;
  forget(username: string): Promise<void>;
};

async function entry(username: string) {
  const { Entry } = await import('@napi-rs/keyring');
  return new Entry('kai-cli', username);
}

export const keychain: Keychain = {
  async get(username) { return (await entry(username)).getPassword(); },
  async save(username, password) { (await entry(username)).setPassword(password); },
  async forget(username) { (await entry(username)).deletePassword(); },
};

export async function storedCredentials(
  username: string | null,
  store: Keychain,
  warn: (message: string) => void,
): Promise<Credentials | undefined> {
  const { KAI_USERNAME, KAI_PASSWORD } = process.env;
  if (KAI_USERNAME && KAI_PASSWORD) return { username: KAI_USERNAME, password: KAI_PASSWORD };
  if (!username) return;
  try {
    const password = await store.get(username);
    if (password) return { username, password };
  } catch {
    warn('The OS keychain is unavailable.');
  }
}

