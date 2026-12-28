import { homedir } from "node:os";
import type { ProviderCommand } from "@getpaseo/plugin/server/provider";
import type { HarnessAdapter, HarnessCommand, HarnessHostContext } from "./harness/types.js";

export interface DiscoveredCommands {
  /** What the adapter returned, for slash classification. */
  listed: readonly HarnessCommand[];
  /** The same list as Paseo's composer takes it: no leading slash, no duplicates, no blank entries. */
  commands: ProviderCommand[];
}

function toProviderCommands(listed: readonly HarnessCommand[]): ProviderCommand[] {
  const seen = new Set<string>();
  const commands: ProviderCommand[] = [];
  for (const cmd of listed) {
    const name = cmd.name.trim().replace(/^\/+/, "");
    const description = cmd.description.trim();
    if (!name || !description || seen.has(name)) continue;
    seen.add(name);
    commands.push({
      name,
      description,
      ...(cmd.argumentHint?.trim() ? { argumentHint: cmd.argumentHint.trim() } : {}),
      ...(cmd.kind ? { kind: cmd.kind } : {}),
    });
  }
  return commands;
}

/**
 * Slash commands and skills for Paseo's composer `/` autocomplete, read from disk without a running agent.
 * Best-effort UX: never rejects, and `null` means the adapter lists none or the read failed.
 */
export async function discoverProviderCommands(
  adapter: Pick<HarnessAdapter, "listCommands">,
  cwd: string,
  host?: HarnessHostContext,
  conversation?: { session?: readonly HarnessCommand[]; remote?: boolean },
): Promise<DiscoveredCommands | null> {
  if (typeof adapter.listCommands !== "function") return null;
  try {
    const listed = await adapter.listCommands({ cwd, host: host ?? { home: homedir(), env: process.env }, ...conversation });
    return { listed: [...listed], commands: toProviderCommands(listed) };
  } catch {
    return null;
  }
}
