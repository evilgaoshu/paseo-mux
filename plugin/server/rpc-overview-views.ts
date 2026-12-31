/**
 * Who sees which chats in the pushed overview. Since Paseo 0.23.0 a subscription's `context.paseo` carries the
 * caller's own rights, so every viewer's chats are read with its own handle.
 */
import { keepNewest, muxChats, type MuxChat } from "./rpc-chats.js";
import type { ManagementContext, PaseoApi } from "./rpc-context.js";
import { canonicalJson, errorMessage } from "./rpc-support.js";

export type ChatListingResult = PromiseSettledResult<MuxChat[]>;

/** One read of the chats with one viewer's handle. */
export interface ChatListing {
  readonly startedAt: number;
  /** `ctx.archiveSeq()` from before the read. */
  readonly archiveSeq: number;
  result: ChatListingResult | null;
  tookMs: number;
  /** The overview was marked dirty after the read began. */
  superseded: boolean;
  /** Settles (never rejects) once `result` is set. */
  readonly done: Promise<void>;
}

export function startChatListing(ctx: ManagementContext, paseo: PaseoApi): ChatListing {
  const startedAt = ctx.now();
  const settle = (result: ChatListingResult) => {
    listing.result = result;
    listing.tookMs = ctx.now() - startedAt;
  };
  const listing: ChatListing = {
    startedAt,
    archiveSeq: ctx.archiveSeq(),
    result: null,
    tookMs: 0,
    superseded: false,
    done: muxChats(paseo, ctx.deps.harnesses).then(
      (value) => settle({ status: "fulfilled", value }),
      (reason: unknown) => settle({ status: "rejected", reason }),
    ),
  };
  return listing;
}

/** `result` without the chats Paseo reported archived after the read began. */
export function withoutArchived(ctx: ManagementContext, result: ChatListingResult, sinceSeq: number): ChatListingResult {
  if (result.status === "rejected") return result;
  return { status: "fulfilled", value: result.value.filter((chat) => !ctx.wasArchivedSince(chat.agentId, sinceSeq)) };
}

export interface ViewerGroup<Viewer> {
  viewers: Viewer[];
  result: ChatListingResult;
}

/** Viewers whose own lists are the same see the same chats (or the same error), so one build serves them all. */
export function groupByListing<Viewer>(listed: ReadonlyArray<{ viewer: Viewer; result: ChatListingResult }>): ViewerGroup<Viewer>[] {
  const groups = new Map<string, ViewerGroup<Viewer>>();
  for (const { viewer, result } of listed) {
    const key = canonicalJson(
      result.status === "rejected"
        ? { error: errorMessage(result.reason) }
        : { chats: [...result.value].sort((a, b) => a.agentId.localeCompare(b.agentId)) },
    );
    const group = groups.get(key);
    if (group) group.viewers.push(viewer);
    else groups.set(key, { viewers: [viewer], result });
  }
  return [...groups.values()];
}

/** Every chat any list has, for the server-wide state only: it is never sent to anybody. Failed when all lists failed. */
export function unionOfListings(results: readonly ChatListingResult[]): ChatListingResult {
  const chats = new Map<string, MuxChat>();
  let failure: PromiseRejectedResult | null = null;
  let succeeded = false;
  for (const result of results) {
    if (result.status === "rejected") {
      failure = result;
      continue;
    }
    succeeded = true;
    for (const chat of result.value) keepNewest(chats, chat);
  }
  return !succeeded && failure ? failure : { status: "fulfilled", value: [...chats.values()] };
}
