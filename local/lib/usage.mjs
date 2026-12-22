// 各工具记 token 的口径不一样，这里统一成 Habblaud 的两个数：
//   tokensIn  提示词一共多少 token（含缓存命中和写缓存的）
//   tokensOut 模型回复多少 token
// 都是「这个会话到现在的累计值」——Habblaud 那边只增不减，所以每个事件带上当前的累计值就行。

function pair(input, output) {
  const a = Number(input) || 0;
  const b = Number(output) || 0;
  return a > 0 || b > 0 ? { tokensIn: Math.round(a), tokensOut: Math.round(b) } : undefined;
}

/** ZCode（cli 库的 model_usage）：input_tokens 已经包含缓存命中的部分（实测 total = input + output），不能再加。 */
export function zcodeTokens(u) {
  return pair(u?.input, u?.output);
}

/** dsh / Strata（会话记录里的 tokenUsage.totals）：uncachedInputTokens 不含缓存，把缓存读写加进去。 */
export function dshTokens(totals) {
  return pair(
    (Number(totals?.uncachedInputTokens) || 0) + (Number(totals?.cacheReadTokens) || 0) + (Number(totals?.cacheWriteTokens) || 0),
    totals?.outputTokens
  );
}
