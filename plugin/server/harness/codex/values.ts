export function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

export function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function bounded(value: unknown, limit = 8192): string | undefined {
  const text = nonEmptyString(value);
  return text && text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

export function extractCodexErrorMessage(error: unknown, limit = 2000): string | undefined {
  const direct = nonEmptyString(error);
  if (direct && direct.trim().length > 0) return bounded(direct, limit);
  const obj = record(error);
  if (!obj) return undefined;
  const msg = nonEmptyString(obj.message);
  return msg && msg.trim().length > 0 ? bounded(msg, limit) : undefined;
}
