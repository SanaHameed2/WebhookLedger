import type { Logger } from "pino";

export interface Loop {
  stop(): Promise<void>;
}

/**
 * Runs `tick` every `intervalMs`, never overlapping itself. If a tick reports it did a full batch
 * (`true`), the next tick starts immediately so a backlog drains quickly. Errors are logged, never thrown.
 */
export function startLoop(name: string, intervalMs: number, tick: () => Promise<boolean>, log: Logger): Loop {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let current: Promise<void> = Promise.resolve();

  const run = (): void => {
    if (stopped) return;
    current = (async () => {
      let more = false;
      try {
        more = await tick();
      } catch (err) {
        log.error({ loop: name, err: err instanceof Error ? err.message : "unknown" }, "background loop tick failed");
      }
      if (!stopped) timer = setTimeout(run, more ? 0 : intervalMs);
    })();
  };
  timer = setTimeout(run, 0);

  return {
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      await current;
    },
  };
}
