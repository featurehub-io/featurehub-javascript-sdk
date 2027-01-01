import type { FeatureState } from "./models";

/** Where a feature update came from, as far as the update rule is concerned */
export interface FeatureUpdateOrigin {
  /** every feature there is, so one that is not in it has been deleted */
  fullSet: boolean;
  /** it came from a store (isStoreSource), which may be out of date */
  fromStore?: boolean;
  /**
   * a full set applies whatever the versions: it came from the only source there is (a read-only config's store), or
   * what is held is for the previous context
   */
  replacesAll?: boolean;
  /** FeatureHub, or another source that is not a store, has sent a full set for the current context */
  sourceHasAnswered?: boolean;
}

/** feature-store.yaml raw_feature_updates.sources: every store's source ends in -store */
export function isStoreSource(source: string): boolean {
  return source.endsWith("-store");
}

/** a feature's id never changes, so the same key with another id is a feature deleted and made again */
function isAnother(a: FeatureState, b: FeatureState): boolean {
  return !!a.id && !!b.id && a.id !== b.id;
}

const versionOf = (f: FeatureState): number => f.version ?? -1;

/** whether anything that an application can see of a feature differs, its rollout strategies included */
export function isSameFeature(a: FeatureState, b: FeatureState): boolean {
  const content = (f: FeatureState) =>
    JSON.stringify([
      f.id,
      f.key,
      versionOf(f),
      f.type,
      f.value ?? null,
      f.l === true,
      f.v ?? null,
      f.strategies?.length ? f.strategies : null,
    ]);
  return a === b || content(a) === content(b);
}

/**
 * Two of the environments of several API keys can have features with the same key: the higher version is used, and
 * the last of those with the same one. A shared store has one environment's: two are a feature deleted and made
 * again, which comes last.
 */
function onePerKey(features: Iterable<FeatureState>, lastWins: boolean): Map<string, FeatureState> {
  const byKey = new Map<string, FeatureState>();
  for (const f of features) {
    const other = byKey.get(f.key);
    if (!other || lastWins || versionOf(f) >= versionOf(other)) byKey.set(f.key, f);
  }
  return byKey;
}

/**
 * The features held once an update is applied (featurehub-protocol.yaml repository: update_rule,
 * update_rule_other_feature, renamed_feature and out_of_date_store). A feature is its id, and its key can change.
 *
 * It changes nothing it is given, so that everything that follows the repository's features (the repository, the
 * updates it holds back, an OpenFeature provider, the snapshot store) uses the same rule on its own copy.
 *
 * @param held - the features held, by key
 * @param update - the features of a full set, or a single one
 * @param origin - where they came from
 */
export function updatedFeatures(
  held: ReadonlyMap<string, FeatureState>,
  update: Iterable<FeatureState>,
  origin: FeatureUpdateOrigin,
): Map<string, FeatureState> {
  if (origin.fullSet && (origin.replacesAll || !origin.fromStore)) {
    const incoming = onePerKey(update, origin.fromStore === true);
    // it says which features there are, and under which keys: only the same feature can be out of date
    const next = new Map<string, FeatureState>();
    for (const [key, f] of incoming) {
      const there = held.get(key);
      const outOfDate =
        !origin.replacesAll &&
        there !== undefined &&
        !isAnother(there, f) &&
        versionOf(f) < versionOf(there);
      next.set(key, outOfDate ? there : f);
    }
    return next;
  }

  const byId = new Map<string, FeatureState>();
  for (const f of held.values()) if (f.id) byId.set(f.id, f);

  // those to apply, by the key they are to have
  const applied = new Map<string, FeatureState>();
  // the features held that the update has, whether or not it changes them
  const present = new Set<FeatureState>();
  // those the store has under the key they had before FeatureHub renamed them
  const keepKey = new Set<FeatureState>();

  // A store's copy from before a rename is set aside first: another feature may have the key by now, and only one is
  // taken for each key
  const current: FeatureState[] = [];
  for (const f of update) {
    const same = origin.fromStore && f.id ? byId.get(f.id) : undefined;
    const behind = same && same.key !== f.key ? versionOf(same) - versionOf(f) : -1;
    if (same && (behind > 0 || (behind === 0 && origin.sourceHasAnswered))) {
      present.add(same);
      if (origin.sourceHasAnswered) keepKey.add(same);
    } else {
      current.push(f);
    }
  }

  // and so have any others the store has under such a key, all of which are ignored: they are in its set all the same
  const applicable = current.filter((f) => {
    const there = held.get(f.key);
    if (!there || !keepKey.has(there) || !isAnother(there, f)) return true;
    const other = byId.get(f.id);
    if (other) present.add(other);
    return false;
  });

  for (const [key, f] of onePerKey(applicable, origin.fromStore === true)) {
    const there = held.get(key);
    const same =
      (there && !isAnother(there, f) ? there : undefined) ?? (f.id ? byId.get(f.id) : undefined);

    if (same) {
      present.add(same);
      if (versionOf(f) < versionOf(same)) continue;

      if (
        origin.fromStore &&
        origin.sourceHasAnswered &&
        versionOf(f) === versionOf(same) &&
        same.type !== f.type
      ) {
        continue;
      }
    }
    applied.set(key, f);
  }

  // One feature can take the key another gives up, but not from a newer feature that stays. Rejecting one leaves
  // the key it had in use, so look again until nothing changes
  let leaving = new Set<FeatureState>();
  const findLeaving = () => {
    leaving = new Set(
      [...applied]
        .map(([key, f]) => (f.id && byId.get(f.id)?.key !== key ? byId.get(f.id) : undefined))
        .filter((f) => f !== undefined),
    );
  };
  for (let changed = true; changed; ) {
    changed = false;
    findLeaving();
    for (const [key, f] of applied) {
      const there = held.get(key);
      if (!there || !isAnother(there, f) || leaving.has(there)) continue;
      if (keepKey.has(there) || versionOf(f) < versionOf(there)) {
        applied.delete(key);
        present.add(there);
        changed = true;
      }
    }
  }

  const next = new Map<string, FeatureState>();
  for (const [key, f] of held) {
    if (!leaving.has(f) && (!origin.fullSet || present.has(f))) next.set(key, f);
  }
  for (const [key, f] of applied) next.set(key, f);
  return next;
}

/**
 * The feature that a delete removes, if it is held: the one with its id, whatever its key, as another may have been
 * made with the key since; with no id, the one with its key. One held at a newer version has been made again, as
 * updates can arrive out of order; a delete itself has a version of 0.
 */
export function deletedFeature(
  held: ReadonlyMap<string, FeatureState>,
  deleted: Pick<FeatureState, "key"> & Partial<FeatureState>,
): FeatureState | undefined {
  const found = [...held.values()].find((f) =>
    f.id && deleted.id ? f.id === deleted.id : f.key === deleted.key,
  );
  return found && (!deleted.version || deleted.version >= versionOf(found)) ? found : undefined;
}

/** a feature without a key, version or type, or whose version is not a number, is invalid: it is not applied, and in
 * a full set its key counts as not in the set */
export function isValidFeature(f: FeatureState | undefined | null): f is FeatureState {
  return (
    f !== undefined &&
    f !== null &&
    f.key !== undefined &&
    Number.isFinite(f.version) &&
    f.type !== undefined &&
    f.type !== null
  );
}

/**
 * The valid features of what a store holds, or undefined if it is unreadable: not a list, or one with entries but no
 * valid feature. That is damage, not an empty set, which would remove every feature (feature-store.yaml
 * repository_rules store-set-with-nothing-valid).
 */
export function readStoredFeatures(stored: unknown): FeatureState[] | undefined {
  if (!Array.isArray(stored)) return undefined;
  const valid = (stored as FeatureState[]).filter(isValidFeature);
  return valid.length === 0 && stored.length > 0 ? undefined : valid;
}
