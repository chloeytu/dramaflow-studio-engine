import type { ProjectAssetDefinition, ProjectAssetOccurrence } from "./types.js";

const narrativeKeyCollator = new Intl.Collator("zh-CN", {
  numeric: true,
  sensitivity: "base",
});

interface SceneNarrativeOrder {
  episodeNumber: number;
  sceneKey: string;
}

function validEpisodeNumber(value: number) {
  return Number.isFinite(value) && value > 0;
}

function sceneSequence(sceneKey: string) {
  const episodeScene = /(?:^|EP)\d+\D+(\d+)(?:\D|$)/i.exec(sceneKey)?.[1];
  if (episodeScene) return Number(episodeScene);
  const familyScene = /(?:^|\D)S(\d+)(?:\D|$)/i.exec(sceneKey)?.[1];
  return familyScene ? Number(familyScene) : Number.MAX_SAFE_INTEGER;
}

function compareNarrativeOrder(left: SceneNarrativeOrder, right: SceneNarrativeOrder) {
  return left.episodeNumber - right.episodeNumber
    || sceneSequence(left.sceneKey) - sceneSequence(right.sceneKey)
    || narrativeKeyCollator.compare(left.sceneKey, right.sceneKey);
}

export function sceneNarrativeOrder(
  definition: ProjectAssetDefinition,
  occurrences: ProjectAssetOccurrence[],
): SceneNarrativeOrder {
  const linked = occurrences.filter((item) =>
    item.assetId === definition.id && validEpisodeNumber(item.episodeNumber));
  const approved = linked.filter((item) => item.sourceAuthority === "approved_script");
  const candidates = approved.length ? approved : linked;
  const firstOccurrence = candidates
    .map((item) => ({ episodeNumber: item.episodeNumber, sceneKey: item.sceneKey }))
    .sort(compareNarrativeOrder)[0];
  if (firstOccurrence) return firstOccurrence;

  const firstAppearance = definition.sceneProfile?.firstAppearance;
  if (firstAppearance && validEpisodeNumber(firstAppearance.episodeNumber)) {
    return {
      episodeNumber: firstAppearance.episodeNumber,
      sceneKey: firstAppearance.sceneKey,
    };
  }
  return { episodeNumber: Number.MAX_SAFE_INTEGER, sceneKey: "" };
}

export function compareSceneDefinitionsByNarrativeOrder(
  left: ProjectAssetDefinition,
  right: ProjectAssetDefinition,
  occurrences: ProjectAssetOccurrence[],
) {
  const orderDifference = compareNarrativeOrder(
    sceneNarrativeOrder(left, occurrences),
    sceneNarrativeOrder(right, occurrences),
  );
  return orderDifference
    || narrativeKeyCollator.compare(left.canonicalName, right.canonicalName)
    || left.id.localeCompare(right.id);
}
