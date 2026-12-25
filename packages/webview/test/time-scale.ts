/** Multiplier for every time limit in these tests: 1 on a developer's machine, FI_TIME_SCALE on slow, shared CI runners. */
export const TIME_SCALE = Math.max(1, Number(process.env.FI_TIME_SCALE) || 1);
