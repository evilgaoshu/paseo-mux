import type { ProviderToolCallDetail } from "@getpaseo/plugin/server/provider";
import { bounded, nonEmptyString, record } from "./values.js";

type Json = Extract<ProviderToolCallDetail, { type: "unknown" }>["input"];

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function genericInput(input: unknown): Json {
  if (typeof input === "string") return bounded(input, 512) ?? null;
  const args = record(input);
  if (!args) return null;
  const preview: Record<string, Json> = Object.create(null);
  let inspected = 0;
  for (const key in args) {
    if (++inspected > 16) break;
    if (/signature|deferred|base64|image|data|attachment|opaque/i.test(key)) continue;
    const value = args[key];
    if (typeof value === "string") preview[key.slice(0, 80)] = bounded(value, 256) ?? "";
    else if (typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) preview[key.slice(0, 80)] = value;
    else if (Array.isArray(value) && value.every((entry) => typeof entry === "string")) {
      preview[key.slice(0, 80)] = bounded(value.join(" "), 256) ?? "";
    }
  }
  return preview;
}

export function parseJsonObject(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return raw;
  }
}

function extractPatchFilePath(patch: string): string | undefined {
  const match = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+)$/m.exec(patch);
  return match?.[1]?.trim();
}

function extractCommandString(args: Record<string, unknown> | undefined): string | undefined {
  if (!args) return undefined;
  const raw = args.command ?? args.cmd;
  if (typeof raw === "string") return bounded(raw);
  if (Array.isArray(raw) && raw.every((part) => typeof part === "string")) {
    return bounded(raw.join(" "));
  }
  return undefined;
}

function parseOutputText(raw: unknown): { text?: string; exitCode?: number | null; failed: boolean } {
  if (typeof raw !== "string") {
    const obj = record(raw);
    if (!obj) return { failed: false };
    const meta = record(obj.metadata);
    const rawCode = obj.exit_code ?? meta?.exit_code;
    const text = bounded(obj.output ?? obj.text ?? obj.stdout);
    const exitCode = typeof rawCode === "number" && Number.isSafeInteger(rawCode) ? rawCode : null;
    return { text, exitCode, failed: (exitCode !== null && exitCode !== 0) || obj.success === false };
  }
  const trimmed = raw.trim();
  if (!trimmed) return { failed: false };

  // Codex tool outputs may be JSON `{ output, metadata: { exit_code } }` or plain text with `Exit code: N`.
  if (trimmed.startsWith("{")) {
    try {
      const parsed = record(JSON.parse(trimmed));
      if (parsed && ("output" in parsed || "metadata" in parsed || "exit_code" in parsed || "success" in parsed)) {
        const meta = record(parsed.metadata);
        const rawCode = parsed.exit_code ?? meta?.exit_code;
        const exitCode = typeof rawCode === "number" && Number.isSafeInteger(rawCode) ? rawCode : null;
        const text = bounded(typeof parsed.output === "string" ? parsed.output : raw);
        return { text, exitCode, failed: (exitCode !== null && exitCode !== 0) || parsed.success === false };
      }
    } catch {
      // Fall through to plain text parsing.
    }
  }

  const exitMatch = /(?:^|\n)(?:Process exited with code|Exit code:?)\s+(-?\d+)/i.exec(raw);
  const exitCode = exitMatch ? Number(exitMatch[1]) : null;
  const validExit = exitCode !== null && Number.isSafeInteger(exitCode) ? exitCode : null;
  return {
    text: bounded(raw),
    exitCode: validExit,
    failed: validExit !== null && validExit !== 0,
  };
}

export function mapCodexToolDetail(name: string, input: unknown, rawOutput?: unknown): { detail: ProviderToolCallDetail; failed: boolean; errorText?: string } {
  const parsedOutput = parseOutputText(rawOutput);
  const output = parsedOutput.text;
  const args = record(input);
  const normalized = name.toLowerCase();

  if (normalized === "shell" || normalized === "shell_command" || normalized === "exec_command" || normalized === "container.exec" || normalized === "bash") {
    const command = extractCommandString(args);
    if (command !== undefined) {
      return {
        detail: {
          type: "shell",
          command,
          output,
          ...(parsedOutput.exitCode !== undefined ? { exitCode: parsedOutput.exitCode } : {}),
        },
        failed: parsedOutput.failed,
        errorText: parsedOutput.failed
          ? typeof parsedOutput.exitCode === "number" && parsedOutput.exitCode !== 0
            ? `Command exited with code ${parsedOutput.exitCode}.`
            : "Command failed."
          : undefined,
      };
    }
  }

  if (normalized === "apply_patch") {
    const patch = typeof input === "string" ? input : nonEmptyString(args?.patch) ?? nonEmptyString(args?.input);
    if (patch) {
      return {
        detail: {
          type: "edit",
          filePath: extractPatchFilePath(patch) ?? "patch",
          unifiedDiff: bounded(patch),
        },
        failed: parsedOutput.failed,
        errorText: parsedOutput.failed ? output ?? "Patch failed." : undefined,
      };
    }
  }

  const filePath = bounded(args?.file_path ?? args?.path ?? args?.target_file, 2048);
  if ((normalized === "read_file" || normalized === "read" || normalized === "view_file" || normalized === "cat") && filePath) {
    return {
      detail: {
        type: "read",
        filePath,
        content: output,
        offset: count(args?.offset ?? args?.start_line),
        limit: count(args?.limit),
      },
      failed: parsedOutput.failed,
      errorText: parsedOutput.failed ? output ?? "Read failed." : undefined,
    };
  }

  if ((normalized === "write_file" || normalized === "write" || normalized === "create_file") && filePath) {
    return {
      detail: {
        type: "write",
        filePath,
        content: bounded(args?.content),
      },
      failed: parsedOutput.failed,
      errorText: parsedOutput.failed ? output ?? "Write failed." : undefined,
    };
  }

  if ((normalized === "edit_file" || normalized === "edit" || normalized === "replace_file_content") && filePath) {
    return {
      detail: {
        type: "edit",
        filePath,
        oldString: bounded(args?.old_string ?? args?.oldText ?? args?.target),
        newString: bounded(args?.new_string ?? args?.newText ?? args?.replacement),
        unifiedDiff: bounded(args?.diff),
      },
      failed: parsedOutput.failed,
      errorText: parsedOutput.failed ? output ?? "Edit failed." : undefined,
    };
  }

  return {
    detail: { type: "unknown", input: genericInput(input), output: output ?? null },
    failed: parsedOutput.failed,
    errorText: parsedOutput.failed ? output ?? "Tool failed." : undefined,
  };
}
