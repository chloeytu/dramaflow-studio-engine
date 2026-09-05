export function authorizeLeaderTransition({
  alreadyAuthorized,
  hostId,
  priorEpoch,
  nextLeader,
}) {
  if (alreadyAuthorized) return true;
  return Boolean(
    nextLeader?.active
    && nextLeader.hostId === hostId
    && Number.isFinite(Number(nextLeader.epoch))
    && Number(nextLeader.epoch) > Number(priorEpoch),
  );
}

export function canRenewLeader({ authorized, hostId, leader }) {
  return Boolean(authorized && leader?.hostId === hostId);
}

export function foreignLeaderBlocks({ hostId, sharedLeader }) {
  return Boolean(sharedLeader?.hostId && sharedLeader.hostId !== hostId);
}
