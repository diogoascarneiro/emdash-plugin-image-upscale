/**
 * A promise pool: `concurrency` workers take items from a shared cursor until the list
 * is empty or `shouldStop` returns true. Workers catch their own errors; a throw stops the pool.
 */
export async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
  shouldStop: () => boolean = () => false,
): Promise<void> {
  let next = 0;
  const runner = async () => {
    while (next < items.length && !shouldStop()) await worker(items[next++] as T);
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, runner));
}
