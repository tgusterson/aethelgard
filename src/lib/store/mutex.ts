import { Mutex } from "async-mutex";

const mutexes = new Map<string, Mutex>();

function campaignMutex(campaignId: string): Mutex {
  let m = mutexes.get(campaignId);
  if (!m) {
    m = new Mutex();
    mutexes.set(campaignId, m);
  }
  return m;
}

/**
 * Serializes writes to a single campaign's files within this process. Not
 * reentrant — never call another `withCampaignLock` for the same campaign
 * from inside this callback, it will deadlock. Store modules only acquire
 * the lock in their outermost exported write function and call unlocked
 * internal helpers beneath it.
 */
export async function withCampaignLock<T>(campaignId: string, fn: () => Promise<T>): Promise<T> {
  return campaignMutex(campaignId).runExclusive(fn);
}
