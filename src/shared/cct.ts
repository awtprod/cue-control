// White temperature range of a DMX `cct` channel (DESIGN.md section 7): 2700..6500 K maps onto
// 0..255, and the channel sits at 5600 K when the look sets no temperature. The lighting encoder
// (src/main/lighting/patch.ts) has the same values; a unit test keeps them equal.

export const CCT_CHANNEL_WARM_K = 2_700
export const CCT_CHANNEL_COOL_K = 6_500
export const CCT_CHANNEL_DEFAULT_K = 5_600
