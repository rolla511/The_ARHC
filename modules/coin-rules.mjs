import { AccountError } from "./account-security.mjs";

export const COIN_POLICY = Object.freeze({
  lionCrown: Object.freeze({id:"lion_crown",name:"Lion and Crown",purchaseSource:"platform"}),
  birdBee: Object.freeze({id:"bird_bee",name:"Bird and Bee",purchaseSource:"platform_artist_inventory",issuer:"artist",postTradeHolder:"fan",market:"closed",cashConvertible:false,refundable:false,spentCoinDestination:"platform_treasury",permittedUses:["artist_gift","artist_reward"]}),
  artistLiquidationShareBasisPoints:5000,
  birdBeeValueShareBasisPoints:5000
});

export function assertBirdBeeUse(purpose) {
  if (!COIN_POLICY.birdBee.permittedUses.includes(purpose)) {
    throw new AccountError(400,"BIRD_BEE_GIFT_ONLY","Bird and Bee may only purchase gifts or rewards for artists in the closed market. It cannot be converted to cash.");
  }
}

// A quote does not mint coins, grant a cash claim, or move a balance.
export function quoteArtistTrade(lionCrownMarketValueMinor) {
  if (!Number.isSafeInteger(lionCrownMarketValueMinor) || lionCrownMarketValueMinor <= 0 || lionCrownMarketValueMinor > 1000000000) {
    throw new AccountError(400,"INVALID_TRADE_VALUE","Enter a positive trade value in whole minor units.");
  }
  if (lionCrownMarketValueMinor % 2) {
    throw new AccountError(400,"INDIVISIBLE_TRADE_VALUE","The trade must divide into two equal amounts without rounding.");
  }
  const half = lionCrownMarketValueMinor / 2;
  return {
    lionCrownMarketValueMinor,
    artistLiquidationValueMinor:half,
    birdBeeMarketValueMinor:half,
    birdBeeCashConvertible:false,
    birdBeeRefundable:false,
    birdBeeHolder:"fan",
    birdBeePermittedUses:[...COIN_POLICY.birdBee.permittedUses],
    externalMarketRequired:false,
    executed:false
  };
}

export function simulateArtistTrade({lionQuantity=10,lionUnitPriceMinor=1000,birdQuantity=10,birdInventoryUnitPriceMinor=200,giftVenueValueMinor=5000}={}) {
  for(const value of [lionQuantity,lionUnitPriceMinor,birdQuantity,birdInventoryUnitPriceMinor,giftVenueValueMinor]) {
    if(!Number.isSafeInteger(value) || value<=0 || value>1000000)throw new AccountError(400,"INVALID_SIMULATION","Use positive whole quantities and minor-unit prices.");
  }
  const fanPurchaseMinor=lionQuantity*lionUnitPriceMinor;
  const artistInventoryPurchaseMinor=birdQuantity*birdInventoryUnitPriceMinor;
  const trade=quoteArtistTrade(fanPurchaseMinor);
  if(trade.birdBeeMarketValueMinor%birdQuantity)throw new AccountError(400,"INDIVISIBLE_TRADE_VALUE","This example needs an exact per-coin store-credit value.");
  const birdUnitCreditMinor=trade.birdBeeMarketValueMinor/birdQuantity;
  const giftAffordable=giftVenueValueMinor<=trade.birdBeeMarketValueMinor && giftVenueValueMinor%birdUnitCreditMinor===0;
  const spent=giftAffordable ? giftVenueValueMinor/birdUnitCreditMinor : 0;
  return {
    simulation:true,currency:"USD",fanPurchaseMinor,artistInventoryPurchaseMinor,
    artistLiquidationMinor:trade.artistLiquidationValueMinor,
    artistCashAfterInventoryCostMinor:trade.artistLiquidationValueMinor-artistInventoryPurchaseMinor,
    birdBeeCreditMinor:trade.birdBeeMarketValueMinor,birdUnitCreditMinor,
    giftVenueValueMinor,giftAffordable,birdBeeSpent:spent,birdBeeReturnedToPlatform:spent,
    fanBirdBeeRemaining:birdQuantity-spent,
    fanStoreCreditRemainingMinor:trade.birdBeeMarketValueMinor-(giftAffordable?giftVenueValueMinor:0),
    platformCashBeforeGiftCostsAndFeesMinor:fanPurchaseMinor+artistInventoryPurchaseMinor-trade.artistLiquidationValueMinor,
    note:"Example only. Artist services and gifts require fulfillment. Retained platform cash is not profit or a guarantee of coin growth."
  };
}

export function quoteGiftContribution(targetMinor,fundedMinor,contributionMinor) {
  if(![targetMinor,fundedMinor,contributionMinor].every(Number.isSafeInteger) || targetMinor<=0 || fundedMinor<0 || fundedMinor>targetMinor || contributionMinor<=0 || contributionMinor>1000000000)throw new AccountError(400,"INVALID_CONTRIBUTION","Enter a positive store-credit contribution in whole cents.");
  const remainingMinor=targetMinor-fundedMinor;
  if(contributionMinor>remainingMinor)throw new AccountError(409,"GIFT_CONTRIBUTION_TOO_LARGE",`Only ${(remainingMinor/100).toFixed(2)} of store-credit value remains for this gift. No coins were spent.`);
  return {targetMinor,fundedMinor:fundedMinor+contributionMinor,contributionMinor,remainingMinor:remainingMinor-contributionMinor,fullyFunded:contributionMinor===remainingMinor};
}
