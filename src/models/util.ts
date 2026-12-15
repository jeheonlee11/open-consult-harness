// Wrappers that change how a model is called without changing which model it is.
import type { Model } from '../types.ts';

/**
 * A slow call is raced against an identical second call: if the first has not
 * answered after `afterMs`, a second one starts and the first to succeed wins.
 * It is the same model both times. There is no weaker backup model, because a
 * weaker model changing a clinical answer is worse than a slow one.
 */
export function hedged(model: Model, afterMs: number): Model {
  return {
    name: model.name,
    call(req) {
      return new Promise((resolve, reject) => {
        let running = 0;
        let settled = false;
        let firstError: unknown;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const start = () => {
          running++;
          model.call(req).then(
            (v) => { if (!settled) { settled = true; clearTimeout(timer); resolve(v); } },
            (e) => {
              firstError ??= e;
              if (--running === 0 && !settled) { settled = true; clearTimeout(timer); reject(firstError); }
            },
          );
        };
        timer = setTimeout(() => { if (!settled) start(); }, afterMs);
        start();
      });
    },
  };
}
