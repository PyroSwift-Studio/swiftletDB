# React integration

A live query can feed a React component through `useSyncExternalStore`. The example uses the existing `@ee-/bananadb` import path.

```ts
// Define once (or memoize) so the subscription stays stable across renders
const top3Query = players.where({}).orderBy("score", "desc").limit(3);

function Leaderboard() {
  const top3 = useLiveQuery(top3Query);
  return top3.map((p) => `${p.id}: ${p.score}`).join(", ");
}
```

The hook is a thin `useSyncExternalStore` wrapper over `query.exec()` and `query.subscribe()`:

```ts
import { useMemo, useSyncExternalStore } from "react";
import type { Query } from "@ee-/bananadb";

function useLiveQuery<T>(query: Query<T>): T[] {
  const store = useMemo(() => {
    let snapshot = query.exec();
    return {
      getSnapshot: () => snapshot,
      subscribe: (onChange: () => void) => {
        let initial = true;
        return query.subscribe((rows) => {
          snapshot = rows;
          if (initial) {
            initial = false;
            return;
          }
          onChange();
        });
      },
    };
  }, [query]);

  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}
```

See the [query API](api.md) for subscription behavior.
