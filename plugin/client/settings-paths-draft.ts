export interface PathsDraft {
  /** Server revision this draft was initialised or last synced against. */
  revision: string;
  /** Server path values at `revision` (baseline used to detect local edits). */
  baseHerdrCoreSocket: string;
  baseRexBin: string;
  /** Current text in the path inputs. */
  herdrCoreSocket: string;
  rexBin: string;
  /** Incremented whenever server values replace the draft so uncontrolled SettingsInput remounts. */
  syncKey: number;
  /**
   * When an immediate toggle/select save in this form started while the draft matched `revision`,
   * stores that revision so the resulting bump rebases `draft.revision` (if server paths didn't change).
   */
  rebaseFromRevision: string | null;
}

/**
 * Reconciles the local paths draft against the latest server settings revision:
 * - Clean drafts auto-sync to newer server values and revision (bumping `syncKey` when path values changed).
 * - Dirty drafts created right before this form's own non-path save rebase onto the new revision when server paths
 *   did not change.
 * - Dirty drafts facing an external revision change keep their original `revision`, flagging a stale conflict instead
 *   of silently overwriting newer server config.
 */
export function reconcilePathsDraft(
  draft: PathsDraft,
  settings: { revision: string; values: { herdrCoreSocketPath: string; rexBin: string } },
): PathsDraft {
  if (draft.revision === settings.revision) return draft;
  const serverPathsMatchBase =
    settings.values.herdrCoreSocketPath === draft.baseHerdrCoreSocket &&
    settings.values.rexBin === draft.baseRexBin;
  const isDraftEdited =
    draft.herdrCoreSocket !== draft.baseHerdrCoreSocket ||
    draft.rexBin !== draft.baseRexBin;
  if (!isDraftEdited) {
    return {
      revision: settings.revision,
      baseHerdrCoreSocket: settings.values.herdrCoreSocketPath,
      baseRexBin: settings.values.rexBin,
      herdrCoreSocket: settings.values.herdrCoreSocketPath,
      rexBin: settings.values.rexBin,
      syncKey: draft.syncKey + (serverPathsMatchBase ? 0 : 1),
      rebaseFromRevision: null,
    };
  }
  if (draft.rebaseFromRevision === draft.revision && serverPathsMatchBase) {
    return {
      ...draft,
      revision: settings.revision,
      rebaseFromRevision: null,
    };
  }
  return draft.rebaseFromRevision === null ? draft : { ...draft, rebaseFromRevision: null };
}
