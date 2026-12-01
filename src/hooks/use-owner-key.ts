import { useEffect, useState } from "react";

const STORAGE_KEY = "email-shop-key";

/** No accounts: this browser's private key is what ties a visitor to their runs. */
export function useOwnerKey(): string | null {
  const [key, setKey] = useState<string | null>(null);
  useEffect(() => {
    let value = window.localStorage.getItem(STORAGE_KEY);
    if (!value || !/^[0-9a-f-]{36}$/i.test(value)) {
      value = crypto.randomUUID();
      window.localStorage.setItem(STORAGE_KEY, value);
    }
    setKey(value);
  }, []);
  return key;
}
