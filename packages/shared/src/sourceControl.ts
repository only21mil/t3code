const SCP_SSH_REMOTE_PATTERN = /^[^-@/\\:\s][^/\\:\s]*@[^@:/]+:/;
// Git reads `host:path` as SSH too, leaving the user to ssh config. A single letter is a Windows
// drive and `::` names a remote helper.
const USERLESS_SCP_SSH_REMOTE_PATTERN =
  /^([^@:/\\\s-][^@:/\\\s]+):(?!:)\/?(?:[^/\s]| )+(?:\/+(?:[^/\s]| )+)*\/*$/u;

/** Null unless the remote is `host:path`, with no user. */
export function userlessScpRemoteHost(remoteUrl: string): string | null {
  return USERLESS_SCP_SSH_REMOTE_PATTERN.exec(remoteUrl.trim())?.[1] ?? null;
}

const SSH_URL_SCHEME_PATTERN = /^(?:ssh|git\+ssh|ssh\+git):\/\//iu;

export function hasSshUrlScheme(remoteUrl: string): boolean {
  return SSH_URL_SCHEME_PATTERN.test(remoteUrl);
}

export function isSshUrlProtocol(protocol: string): boolean {
  const normalized = protocol.toLowerCase().replace(/:$/u, "");
  return normalized === "ssh" || normalized === "git+ssh" || normalized === "ssh+git";
}

export function isSshRemoteUrl(remoteUrl: string): boolean {
  const trimmed = remoteUrl.trim();
  return (
    SCP_SSH_REMOTE_PATTERN.test(trimmed) ||
    hasSshUrlScheme(trimmed) ||
    userlessScpRemoteHost(trimmed) !== null
  );
}
