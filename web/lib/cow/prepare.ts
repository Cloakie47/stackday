/**
 * Everything one new CoW recurring buy needs, in CoW Swap's order (useCreateTwapOrder):
 *   salt -> schedule id (does not depend on app data) -> app data with pollFunds(id) -> TWAP static input with that
 *   app data hash -> order params and hash -> the shed's setup calls.
 * Pure, tested in prepare.test.ts and used by the acceptance simulation.
 */
import { buildAppData, type AppDataInfo } from "./appData.ts";
import { COW, type Address, type Hex } from "./constants.ts";
import { conditionalOrderId, scheduleId, setupShedCalls, twapParams, type ConditionalOrderParams, type ShedCall } from "./encode.ts";
import type { Plan, TwapData } from "./plan.ts";

export type Prepared = {
  salt: Hex;
  scheduleId: Hex;
  appData: AppDataInfo;
  twap: TwapData;
  params: ConditionalOrderParams;
  /** ComposableCoW order hash (what `remove` takes). */
  orderHash: Hex;
  shedCalls: ShedCall[];
};

export function prepareTwap(i: { account: Address; shed: Address; plan: Plan; salt: Hex; shedNeedsRelayerApproval: boolean }): Prepared {
  const id = scheduleId({ funder: i.account, handler: COW.twapHandler, owner: i.shed, salt: i.salt });
  const appData = buildAppData({ scheduleId: id, slippageBips: i.plan.headroomBps });
  const twap: TwapData = {
    sellToken: i.plan.sellToken,
    buyToken: i.plan.buyToken,
    receiver: i.plan.receiver,
    partSellAmount: i.plan.partSellAmount,
    minPartLimit: i.plan.minPartLimit,
    t0: i.plan.t0,
    n: i.plan.n,
    t: i.plan.t,
    span: i.plan.span,
    appData: appData.hash,
  };
  const params = twapParams(twap, i.salt);
  return {
    salt: i.salt,
    scheduleId: id,
    appData,
    twap,
    params,
    orderHash: conditionalOrderId(params),
    shedCalls: setupShedCalls({ account: i.account, shed: i.shed, params, sellToken: i.plan.sellToken, shedNeedsRelayerApproval: i.shedNeedsRelayerApproval }),
  };
}
