// One JSON object per line. Cloud Logging reads "severity" and "message".

/** Settings that must never reach the logs. RPC_URL can hold an API key. */
const SECRET_SETTINGS = ['RPC_URL', 'SESSION_KEY', 'PRIVATE_KEY', 'PGPASSWORD'];

/**
 * Replaces the values of the secret settings in a text. An error of the RPC
 * client, for example, holds the full RPC address.
 */
export function redact(text: string): string {
  let out = text;
  for (const name of SECRET_SETTINGS) {
    const value = process.env[name];
    if (!value) continue;
    const forms = new Set([value, value.replace(/\/+$/, ''), JSON.stringify(value).slice(1, -1)]);
    if (URL.canParse(value)) {
      const url = new URL(value);
      forms.add(url.href);
      // The path and the query hold the key when a client logs them alone.
      if (url.pathname.length > 8) forms.add(url.pathname);
      if (url.search.length > 8) forms.add(url.search);
    }
    for (const form of [...forms].sort((a, b) => b.length - a.length)) {
      if (form.length > 0) out = out.replaceAll(form, `[${name}]`);
    }
  }
  return out;
}

type Severity = 'INFO' | 'WARNING' | 'ERROR';

function write(severity: Severity, message: string, fields: Record<string, unknown>): void {
  const line = redact(
    JSON.stringify({ severity, message, ...fields }, (_key, value) =>
      typeof value === 'bigint' ? value.toString() : value,
    ),
  );
  if (severity === 'ERROR') console.error(line);
  else console.log(line);
}

export const log = {
  info: (message: string, fields: Record<string, unknown> = {}) => write('INFO', message, fields),
  warn: (message: string, fields: Record<string, unknown> = {}) => write('WARNING', message, fields),
  error: (message: string, fields: Record<string, unknown> = {}) => write('ERROR', message, fields),
};

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
