export function isApplicationUrl(value: string, baseUrl: string) {
  try {
    return new URL(value).origin === baseUrl;
  } catch {
    return false;
  }
}
