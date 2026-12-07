// One JSON object per line. Cloud Logging reads "severity" and "message".

type Severity = 'INFO' | 'WARNING' | 'ERROR';

function write(severity: Severity, message: string, fields: Record<string, unknown>): void {
  const line = JSON.stringify({ severity, message, ...fields }, (_key, value) =>
    typeof value === 'bigint' ? value.toString() : value,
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
