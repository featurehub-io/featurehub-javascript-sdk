import { type FeatureStateHolder } from "featurehub-javascript-client-sdk";
import { useEffect, useState } from "react";

import useFeatureHub from "./useFeatureHub";

/**
 * React hook to subscribe to FeatureHub feature key.
 * NOTE: The key must be defined in your FeatureHub Admin Console.
 *
 * @param {string} key - the feature key
 * @returns {FeatureValue} value - generic type of feature value (default boolean)
 */
function useFeature<T = boolean>(key: string): T | undefined {
  const featurehub = useFeatureHub();
  const { client } = featurehub;
  const [held, setHeld] = useState(() => ({ client, key, value: client.feature(key).value }));
  // never another client's, which is another user's with a server-evaluated key
  const value = held.client === client && held.key === key ? held.value : client.feature(key).value;

  useEffect(() => {
    const listener = (fsh: FeatureStateHolder) => setHeld({ client, key, value: fsh.value });
    const feature = client.feature(key);
    const listenerHandler = feature.addListener(listener);

    // if we already have a value when this request is made, trigger the listener otherwise we can use the
    // effect AFTER we have features and the client never uses them.
    if (feature.isSet()) {
      listener(feature);
    }

    return () => {
      client.feature(key).removeListener(listenerHandler);
    };
  }, [client, key]);

  return value as unknown as T | undefined;
}

export default useFeature;
