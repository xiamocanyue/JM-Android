import { readStorage, removeStorage, writeStorage } from "../utils/storage";
import { decodeUtf8Base64, encodeUtf8Base64 } from "../utils/utf8Base64";

type Vault = { seal?: (value: string) => string; unseal?: (value: string) => string };
function vault() { return (window as Window & { JMShell?: Vault }).JMShell; }
const PASSWORD = "jm_login_password_b64";
export function protect(value: string) {
  const bridge = vault();
  if (!bridge?.seal) return value;
  const encrypted = bridge.seal(value);
  if (!encrypted) throw Error("系统密钥不可用");
  return "vault:" + encrypted;
}
export function reveal(value: string) {
  return value.startsWith("vault:") ? vault()?.unseal?.(value.slice(6)) ?? "" : value;
}
export function savedPassword() {
  const value = readStorage(PASSWORD);
  if (!value) return "";
  if (value.startsWith("vault:")) return reveal(value);
  const password = decodeUtf8Base64(value);
  if (vault()?.seal) storePassword(password);
  return password;
}
export function storePassword(password: string) {
  if (!password) removeStorage(PASSWORD);
  else if (!writeStorage(PASSWORD, vault()?.seal ? protect(password) : encodeUtf8Base64(password))) {
    throw Error("无法保存密码");
  }
}
