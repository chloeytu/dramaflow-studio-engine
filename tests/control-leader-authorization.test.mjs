import assert from "node:assert/strict";
import test from "node:test";

import {
  authorizeLeaderTransition,
  canRenewLeader,
  foreignLeaderBlocks,
} from "../scripts/lib/control-leader-authorization.mjs";

test("an expired shared lease naming this host cannot authorize renewal", () => {
  const expiredSelf = { hostId: "office", epoch: 7, active: false };
  assert.equal(canRenewLeader({ authorized: false, hostId: "office", leader: expiredSelf }), false);
  assert.equal(authorizeLeaderTransition({
    alreadyAuthorized: false,
    hostId: "office",
    priorEpoch: 7,
    nextLeader: expiredSelf,
  }), false);
  assert.equal(foreignLeaderBlocks({ hostId: "office", sharedLeader: expiredSelf }), false);
  assert.equal(foreignLeaderBlocks({
    hostId: "office",
    sharedLeader: { hostId: "home", epoch: 8, active: false },
  }), true);
});

test("only a higher-epoch active local takeover transition grants renewal", () => {
  assert.equal(authorizeLeaderTransition({
    alreadyAuthorized: false,
    hostId: "office",
    priorEpoch: 7,
    nextLeader: { hostId: "office", epoch: 8, active: true },
  }), true);
  for (const nextLeader of [
    { hostId: "home", epoch: 8, active: true },
    { hostId: "office", epoch: 7, active: true },
    { hostId: "office", epoch: 8, active: false },
  ]) {
    assert.equal(authorizeLeaderTransition({
      alreadyAuthorized: false,
      hostId: "office",
      priorEpoch: 7,
      nextLeader,
    }), false);
  }
  assert.equal(canRenewLeader({
    authorized: true,
    hostId: "office",
    leader: { hostId: "office", epoch: 8, active: true },
  }), true);
});
