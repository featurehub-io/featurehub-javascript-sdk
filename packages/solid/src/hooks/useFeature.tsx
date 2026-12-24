import { type Accessor, createEffect, createSignal, on, onCleanup } from "solid-js";

import { useFeatureHub } from "./useFeatureHub";

/**
 * Convenience hook to subscribe to FeatureHub feature key.
 * NOTE: The key must be defined in your FeatureHub Admin Console.
 *
 * @param {string} key - the feature key
 * @returns {T | undefined} value - generic type of feature value (default boolean)
 */
export function useFeature<T = boolean>(key: string): Accessor<T | undefined> {
  const { client, ready } = useFeatureHub();

  let listenerId: number;
  let from = client();
  const [value, setValue] = createSignal(from.feature(key).value);

  createEffect(
    on([ready, client], () => {
      if (client() !== from) {
        // another client, which is another user's with a server-evaluated key: the last one's value is not theirs
        from.feature(key).removeListener(listenerId);
        listenerId = 0;
        from = client();
        setValue(() => from.feature(key).value);
      }

      // Being proper, we only subscribe to features when FeatureHub is ready
      if (!ready()) return;

      if (listenerId) {
        from.feature(key).removeListener(listenerId);
      }

      listenerId = from.feature(key).addListener(() => {
        setValue(() => from.feature(key).value);
      });

      // check if the feature exists already, which means the repository already has a value and
      // solid is asking for the effect AFTER the data has already arrived
      if (from.feature(key).isSet()) {
        setValue(() => from.feature(key).value);
      }
    }),
  );

  onCleanup(() => {
    from.feature(key).removeListener(listenerId);
  });

  return value as unknown as Accessor<T | undefined>;
}
